import { PassThrough } from "node:stream";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { DelegationConversation, DelegationLogEntry, Paginated } from "@hermano/shared";
import { toDelegation } from "../../alerts/queries.js";
import type { DbClient } from "../../db/client.js";
import type { UserRow } from "../../db/schema.js";
import { getDelegationConversation } from "../../delegate/conversation.js";
import { approveAllRemainingCalls, submitRunDecision } from "../../delegate/builtin.js";
import { DELEGATIONS_PAGE_SIZE, DelegationNotFoundError, DelegationNotRunningError, getDelegation, isDelegationStatus, listDelegations, NoPendingRequestError, NotAwaitingInputError } from "../../delegate/queries.js";
import { streamDelegation } from "../../delegate/stream.js";
import { InvalidDecisionError } from "../../run/decisions.js";
import { parsePage, parseTextFilter } from "../list-query.js";

const decisionBodySchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("tool_approval"),
    decisions: z.array(z.object({ id: z.string().min(1), approved: z.boolean(), reason: z.string().trim().optional() })),
  }),
  z.object({ type: z.literal("ask_user"), id: z.string().min(1), answers: z.array(z.array(z.string())) }),
]);

/**
 * Who to record a decision or answer as: the logged-in user's name (else email),
 * or the local owner in single-user mode. The auth guard always sets one of them;
 * should it ever not, nothing may be done in nobody's name.
 */
function decisionAuthor(user: UserRow | undefined): string {
  if (!user) throw Object.assign(new Error("authentication required"), { statusCode: 401 });
  return user.name || user.email || (user.isLocalOwner ? "Local Owner" : `user ${user.id}`);
}

export function registerDelegationRoutes(app: FastifyInstance, db: DbClient): void {
  app.get<{ Querystring: { page?: string; status?: string; search?: string } }>("/api/delegations", async (request): Promise<Paginated<DelegationLogEntry>> => {
    const page = parsePage(request.query.page, DELEGATIONS_PAGE_SIZE);
    const { data, total } = listDelegations(db, page, {
      // Like a page that isn't a number, a status that doesn't exist is ignored.
      status: isDelegationStatus(request.query.status) ? request.query.status : undefined,
      search: parseTextFilter(request.query.search),
    });

    return {
      data: data.map((row) => ({
        ...toDelegation(db, row.delegation),
        alertName: row.alertName,
        fingerprint: row.fingerprint,
        alertActive: row.alertActive,
      })),
      total,
      page,
      pageSize: DELEGATIONS_PAGE_SIZE,
    };
  });

  app.get<{ Params: { id: string } }>("/api/delegations/:id/conversation", async (request, reply) => {
    const conversation = getDelegationConversation(db, Number.parseInt(request.params.id, 10));
    if (!conversation) {
      reply.code(404).send({ error: "delegation not found" });
      return;
    }
    return conversation satisfies DelegationConversation;
  });

  const streams = new Set<PassThrough>();
  // They would otherwise keep the server open.
  app.addHook("preClose", async () => streams.forEach((stream) => stream.end()));

  // The conversation as server-sent events: a DelegationStreamUpdate whenever something changes, until the delegation has finished.
  app.get<{ Params: { id: string } }>("/api/delegations/:id/events", async (request, reply) => {
    const id = Number.parseInt(request.params.id, 10);
    if (!getDelegation(db, id)) return reply.code(404).send({ error: "delegation not found" });
    const stream = new PassThrough();
    streams.add(stream);
    stream.once("close", () => streams.delete(stream));
    streamDelegation(db, id, stream);
    return reply
      .header("content-type", "text/event-stream")
      .header("cache-control", "no-cache, no-transform")
      // nginx would otherwise hold the events back.
      .header("x-accel-buffering", "no")
      .send(stream);
  });

  app.post<{ Params: { id: string } }>("/api/delegations/:id/decision", async (request, reply) => {
    const parsed = decisionBodySchema.safeParse(request.body);
    if (!parsed.success) {
      reply.code(400).send({ error: "invalid decision" });
      return;
    }

    const id = Number.parseInt(request.params.id, 10);
    try {
      submitRunDecision(db, id, parsed.data, decisionAuthor(request.user));
    } catch (err) {
      if (err instanceof DelegationNotFoundError) return reply.code(404).send({ error: err.message });
      if (err instanceof NotAwaitingInputError || err instanceof NoPendingRequestError) return reply.code(409).send({ error: err.message });
      if (err instanceof InvalidDecisionError) return reply.code(400).send({ error: err.message });
      throw err;
    }

    return getDelegationConversation(db, id)! satisfies DelegationConversation;
  });

  app.post<{ Params: { id: string } }>("/api/delegations/:id/approve-all", async (request, reply) => {
    const id = Number.parseInt(request.params.id, 10);
    try {
      approveAllRemainingCalls(db, id, decisionAuthor(request.user));
    } catch (err) {
      if (err instanceof DelegationNotFoundError) return reply.code(404).send({ error: err.message });
      if (err instanceof DelegationNotRunningError) return reply.code(409).send({ error: err.message });
      throw err;
    }

    return getDelegationConversation(db, id)! satisfies DelegationConversation;
  });
}
