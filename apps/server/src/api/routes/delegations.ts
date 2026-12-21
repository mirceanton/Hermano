import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { DelegationConversation, DelegationLogEntry, Paginated } from "@hermano/shared";
import { toDelegation } from "../../alerts/queries.js";
import type { DbClient } from "../../db/client.js";
import type { UserRow } from "../../db/schema.js";
import { getDelegationConversation } from "../../delegate/conversation.js";
import { replyToDelegationWithEffectiveConfig } from "../../delegate/delegate.js";
import { DELEGATIONS_PAGE_SIZE, DelegationNotFoundError, listDelegations, NotAwaitingInputError, ReplyDeliveryError } from "../../delegate/queries.js";

const replyBodySchema = z.object({ text: z.string().trim().min(1, "a reply can't be empty") });

/** Who to record a reply as: the logged-in user's name (else email), or the local owner in single-user mode. */
function replyAuthor(user: UserRow | undefined): string {
  if (!user) return "unknown user";
  return user.name || user.email || (user.isLocalOwner ? "Local Owner" : `user ${user.id}`);
}

export function registerDelegationRoutes(app: FastifyInstance, db: DbClient): void {
  app.get<{ Querystring: { page?: string } }>("/api/delegations", async (request): Promise<Paginated<DelegationLogEntry>> => {
    const page = Math.max(1, Number.parseInt(request.query.page ?? "1", 10) || 1);
    const { data, total } = listDelegations(db, page);

    return {
      data: data.map((row) => ({
        ...toDelegation(row.delegation),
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
}
