import type { FastifyInstance, FastifyReply } from "fastify";
import type { DelegationRule } from "@hermano/shared";
import type { Config } from "../../config.js";
import type { DbClient } from "../../db/client.js";
import type { DelegationRuleRow } from "../../db/schema.js";
import { deleteRule, listRules } from "../../rules/queries.js";
import { addRule, editRule, type SaveRuleResult } from "../../rules/save.js";

function toApiRule(row: DelegationRuleRow): DelegationRule {
  return { ...row, createdAt: row.createdAt.getTime(), updatedAt: row.updatedAt.getTime() };
}

const REFUSAL_STATUS = { invalid: 400, duplicate: 409, not_found: 404 } as const;

function sendResult(reply: FastifyReply, result: SaveRuleResult, savedStatus: number): void {
  if ("refused" in result) {
    reply.code(REFUSAL_STATUS[result.refused]).send({ error: result.error });
    return;
  }
  reply.code(savedStatus).send(toApiRule(result.rule) satisfies DelegationRule);
}

export function registerRuleRoutes(app: FastifyInstance, db: DbClient, { profiles }: Pick<Config, "profiles">): void {
  app.get("/api/rules", async (): Promise<DelegationRule[]> => listRules(db).map(toApiRule));

  app.post("/api/rules", async (request, reply) => {
    sendResult(reply, addRule(db, profiles, request.body), 201);
  });

  app.patch<{ Params: { id: string } }>("/api/rules/:id", async (request, reply) => {
    const id = Number.parseInt(request.params.id, 10);
    sendResult(reply, editRule(db, profiles, id, request.body), 200);
  });

  app.delete<{ Params: { id: string } }>("/api/rules/:id", async (request, reply) => {
    const id = Number.parseInt(request.params.id, 10);
    deleteRule(db, id);
    reply.code(204).send();
  });
}
