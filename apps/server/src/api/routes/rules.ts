import type { FastifyInstance } from "fastify";
import type { DelegationRule, LabelMap } from "@hermano/shared";
import type { Config } from "../../config.js";
import type { DbClient } from "../../db/client.js";
import type { DelegationRuleRow } from "../../db/schema.js";
import { createRule, deleteRule, getRule, listRules, ruleMatchersExist, updateRule } from "../../rules/queries.js";

function toApiRule(row: DelegationRuleRow): DelegationRule {
  return {
    id: row.id,
    name: row.name,
    matchers: row.matchers,
    enabled: row.enabled,
    profile: row.profile,
    messageTemplate: row.messageTemplate,
    yolo: row.yolo,
    dispatchTimeoutMs: row.dispatchTimeoutMs,
    awaitingInputTimeoutMs: row.awaitingInputTimeoutMs,
    maxTurns: row.maxTurns,
    maxTokens: row.maxTokens,
    createdAt: row.createdAt.getTime(),
    updatedAt: row.updatedAt.getTime(),
  };
}

/** An override of a timeout (ms) or limit must be a positive integer; null (or omitted) means "use the global value". */
function invalidOverride(value: number | null | undefined): boolean {
  return value != null && (!Number.isSafeInteger(value) || value <= 0);
}

/** A blank template override means "use the default", stored as null. */
function normalizeTemplate(template: string | null | undefined): string | null {
  return template?.trim() ? template : null;
}

export function registerRuleRoutes(app: FastifyInstance, db: DbClient, { profiles }: Pick<Config, "profiles">): void {
  app.get("/api/rules", async (): Promise<DelegationRule[]> => listRules(db).map(toApiRule));

  app.post<{ Body: { name?: string; matchers?: LabelMap; enabled?: boolean; profile?: string | null; messageTemplate?: string | null; yolo?: boolean; dispatchTimeoutMs?: number | null; awaitingInputTimeoutMs?: number | null; maxTurns?: number | null; maxTokens?: number | null } }>(
    "/api/rules",
    async (request, reply) => {
      const { name, matchers, enabled, profile, messageTemplate, yolo, dispatchTimeoutMs, awaitingInputTimeoutMs, maxTurns, maxTokens } = request.body ?? {};
      if (!name?.trim()) {
        reply.code(400).send({ error: "name is required" });
        return;
      }
      if (!matchers || Object.keys(matchers).length === 0) {
        reply.code(400).send({ error: "at least one matcher is required" });
        return;
      }
      if (profile != null && !profiles?.profiles.has(profile)) {
        reply.code(400).send({ error: "profile not found" });
        return;
      }
      if (invalidOverride(dispatchTimeoutMs) || invalidOverride(awaitingInputTimeoutMs)) {
        reply.code(400).send({ error: "timeouts must be positive whole numbers of milliseconds" });
        return;
      }
      if (invalidOverride(maxTurns) || invalidOverride(maxTokens)) {
        reply.code(400).send({ error: "limits must be positive whole numbers" });
        return;
      }
      if (ruleMatchersExist(db, matchers)) {
        reply.code(409).send({ error: "a rule with these exact matchers already exists" });
        return;
      }

      const rule = createRule(db, {
        name: name.trim(),
        matchers,
        enabled: enabled ?? true,
        profile: profile ?? null,
        messageTemplate: normalizeTemplate(messageTemplate),
        yolo: yolo ?? false,
        dispatchTimeoutMs: dispatchTimeoutMs ?? null,
        awaitingInputTimeoutMs: awaitingInputTimeoutMs ?? null,
        maxTurns: maxTurns ?? null,
        maxTokens: maxTokens ?? null,
      });
      reply.code(201);
      return toApiRule(rule) satisfies DelegationRule;
    },
  );

  app.patch<{
    Params: { id: string };
    Body: { name?: string; matchers?: LabelMap; enabled?: boolean; profile?: string | null; messageTemplate?: string | null; yolo?: boolean; dispatchTimeoutMs?: number | null; awaitingInputTimeoutMs?: number | null; maxTurns?: number | null; maxTokens?: number | null };
  }>("/api/rules/:id", async (request, reply) => {
    const id = Number.parseInt(request.params.id, 10);
    const { name, matchers, enabled, profile, messageTemplate, yolo, dispatchTimeoutMs, awaitingInputTimeoutMs, maxTurns, maxTokens } = request.body ?? {};

    if (matchers && Object.keys(matchers).length > 0 && ruleMatchersExist(db, matchers, id)) {
      reply.code(409).send({ error: "a rule with these exact matchers already exists" });
      return;
    }
    // A profile that has disappeared from the config file may stay, so the rest of the rule can still be edited.
    if (profile != null && profile !== getRule(db, id)?.profile && !profiles?.profiles.has(profile)) {
      reply.code(400).send({ error: "profile not found" });
      return;
    }
    if (invalidOverride(dispatchTimeoutMs) || invalidOverride(awaitingInputTimeoutMs)) {
      reply.code(400).send({ error: "timeouts must be positive whole numbers of milliseconds" });
      return;
    }
    if (invalidOverride(maxTurns) || invalidOverride(maxTokens)) {
      reply.code(400).send({ error: "limits must be positive whole numbers" });
      return;
    }

    // Undefined (omitted) leaves a field alone; a null profile moves the rule back to the default one.
    const updated = updateRule(db, id, {
      name: name?.trim(),
      matchers,
      enabled,
      profile,
      yolo,
      dispatchTimeoutMs,
      awaitingInputTimeoutMs,
      maxTurns,
      maxTokens,
      messageTemplate: messageTemplate === undefined ? undefined : normalizeTemplate(messageTemplate),
    });
    if (!updated) {
      reply.code(404).send({ error: "rule not found" });
      return;
    }
    return toApiRule(updated) satisfies DelegationRule;
  });

  app.delete<{ Params: { id: string } }>("/api/rules/:id", async (request, reply) => {
    const id = Number.parseInt(request.params.id, 10);
    deleteRule(db, id);
    reply.code(204).send();
  });
}
