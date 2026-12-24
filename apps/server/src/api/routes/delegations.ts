import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { DelegationConversation, DelegationLogEntry, Paginated } from "@hermano/shared";
import { toDelegation } from "../../alerts/queries.js";
import type { DbClient } from "../../db/client.js";
import type { UserRow } from "../../db/schema.js";
import { getDelegationConversation } from "../../delegate/conversation.js";
import { InvalidDecisionError } from "../../a2a/hitl.js";
import { approveAllRemainingWithEffectiveConfig, replyToDelegationWithEffectiveConfig, submitDecisionWithEffectiveConfig } from "../../delegate/delegate.js";
import { DELEGATIONS_PAGE_SIZE, DelegationNotFoundError, DelegationNotRunningError, listDelegations, NoPendingRequestError, NotAwaitingInputError, ReplyDeliveryError } from "../../delegate/queries.js";

const replyBodySchema = z.object({ text: z.string().trim().min(1, "a reply can't be empty") });

const decisionBodySchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("tool_approval"),
    decisions: z.array(z.object({ id: z.string().min(1), approved: z.boolean(), reason: z.string().trim().optional() })),
  }),
  z.object({ type: z.literal("ask_user"), id: z.string().min(1).optional(), answers: z.array(z.array(z.string())) }),
  z.object({ type: z.literal("sign_in"), action: z.enum(["continue", "decline"]) }),
]);

/**
 * Who to record a reply as: the logged-in user's name (else email), or the
 * local owner in single-user mode. The auth guard always sets one of them;
 * should it ever not, nothing may be done in nobody's name.
 */
function replyAuthor(user: UserRow | undefined): string {
  if (!user) throw Object.assign(new Error("authentication required"), { statusCode: 401 });
  return user.name || user.email || (user.isLocalOwner ? "Local Owner" : `user ${user.id}`);
}

export function registerDelegationRoutes(app: FastifyInstance, db: DbClient): void {
  app.get<{ Querystring: { page?: string } }>("/api/delegations", async (request): Promise<Paginated<DelegationLogEntry>> => {
    const page = Math.max(1, Number.parseInt(request.query.page ?? "1", 10) || 1);
    const { data, total } = listDelegations(db, page);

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

  app.post<{ Params: { id: string } }>("/api/delegations/:id/reply", async (request, reply) => {
    const parsed = replyBodySchema.safeParse(request.body);
    if (!parsed.success) {
      reply.code(400).send({ error: parsed.error.issues[0]?.message ?? "invalid reply" });
      return;
    }

    const id = Number.parseInt(request.params.id, 10);
    try {
      await replyToDelegationWithEffectiveConfig(db, id, parsed.data.text, replyAuthor(request.user));
    } catch (err) {
      if (err instanceof DelegationNotFoundError) return reply.code(404).send({ error: err.message });
      if (err instanceof NotAwaitingInputError) return reply.code(409).send({ error: err.message });
      if (err instanceof ReplyDeliveryError) return reply.code(502).send({ error: `couldn't deliver the reply to the agent: ${err.message}` });
      throw err;
    }

    return getDelegationConversation(db, id)! satisfies DelegationConversation;
  });

  app.post<{ Params: { id: string } }>("/api/delegations/:id/decision", async (request, reply) => {
    const parsed = decisionBodySchema.safeParse(request.body);
    if (!parsed.success) {
      reply.code(400).send({ error: "invalid decision" });
      return;
    }

    const id = Number.parseInt(request.params.id, 10);
    try {
      await submitDecisionWithEffectiveConfig(db, id, parsed.data, replyAuthor(request.user));
    } catch (err) {
      if (err instanceof DelegationNotFoundError) return reply.code(404).send({ error: err.message });
      if (err instanceof NotAwaitingInputError || err instanceof NoPendingRequestError) return reply.code(409).send({ error: err.message });
      if (err instanceof InvalidDecisionError) return reply.code(400).send({ error: err.message });
      if (err instanceof ReplyDeliveryError) return reply.code(502).send({ error: `the agent didn't accept the decision: ${err.message}` });
      throw err;
    }

    return getDelegationConversation(db, id)! satisfies DelegationConversation;
  });

  app.post<{ Params: { id: string } }>("/api/delegations/:id/approve-all", async (request, reply) => {
    const id = Number.parseInt(request.params.id, 10);
    try {
      await approveAllRemainingWithEffectiveConfig(db, id, replyAuthor(request.user));
    } catch (err) {
      if (err instanceof DelegationNotFoundError) return reply.code(404).send({ error: err.message });
      if (err instanceof DelegationNotRunningError) return reply.code(409).send({ error: err.message });
      if (err instanceof ReplyDeliveryError) return reply.code(502).send({ error: `the agent didn't accept the approval: ${err.message}` });
      throw err;
    }

    return getDelegationConversation(db, id)! satisfies DelegationConversation;
  });
}
