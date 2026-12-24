import type { FastifyInstance } from "fastify";
import type { DelegationRule, LabelMap } from "@hermano/shared";
import type { Config } from "../../config.js";
import type { DbClient } from "../../db/client.js";
import type { DelegationRuleRow } from "../../db/schema.js";
import { getAgent } from "../../agents/queries.js";
import { createRule, deleteRule, getRule, listRules, ruleMatchersExist, updateRule } from "../../rules/queries.js";

function toApiRule(row: DelegationRuleRow): DelegationRule {
  return {
    id: row.id,
    name: row.name,
    matchers: row.matchers,
    enabled: row.enabled,
    agentId: row.agentId,
    profile: row.profile,
    messageTemplate: row.messageTemplate,
    yolo: row.yolo,
    dispatchTimeoutMs: row.dispatchTimeoutMs,
    awaitingInputTimeoutMs: row.awaitingInputTimeoutMs,
    createdAt: row.createdAt.getTime(),
    updatedAt: row.updatedAt.getTime(),
  };
}

const PROFILE_AND_AGENT = "a rule can use a profile or an agent, not both";

/** agentId is optional; null (or omitted on create) means none is picked. A number must name an existing agent. */
function invalidAgentId(db: DbClient, agentId: number | null | undefined): boolean {
  if (agentId == null) return false;
  return !Number.isInteger(agentId) || getAgent(db, agentId) == null;
}

/** A timeout override must be a positive integer number of milliseconds; null (or omitted) means "use the global timeout". */
function invalidTimeout(ms: number | null | undefined): boolean {
  return ms != null && (!Number.isInteger(ms) || ms <= 0);
}

/** A blank template override means "use the default", stored as null. */
function normalizeTemplate(template: string | null | undefined): string | null {
  return template?.trim() ? template : null;
}

export function registerRuleRoutes(app: FastifyInstance, db: DbClient, { profiles }: Pick<Config, "profiles">): void {
  app.get("/api/rules", async (): Promise<DelegationRule[]> => listRules(db).map(toApiRule));

  app.post<{ Body: { name?: string; matchers?: LabelMap; enabled?: boolean; agentId?: number | null; profile?: string | null; messageTemplate?: string | null; yolo?: boolean; dispatchTimeoutMs?: number | null; awaitingInputTimeoutMs?: number | null } }>(
    "/api/rules",
    async (request, reply) => {
      const { name, matchers, enabled, agentId, profile, messageTemplate, yolo, dispatchTimeoutMs, awaitingInputTimeoutMs } = request.body ?? {};
      if (!name?.trim()) {
        reply.code(400).send({ error: "name is required" });
        return;
      }
      if (!matchers || Object.keys(matchers).length === 0) {
        reply.code(400).send({ error: "at least one matcher is required" });
        return;
      }
      if (invalidAgentId(db, agentId)) {
        reply.code(400).send({ error: "agent not found" });
        return;
      }
      if (profile != null && !profiles?.profiles.has(profile)) {
        reply.code(400).send({ error: "profile not found" });
        return;
      }
      if (agentId != null && profile != null) {
        reply.code(400).send({ error: PROFILE_AND_AGENT });
        return;
      }
      if (invalidTimeout(dispatchTimeoutMs) || invalidTimeout(awaitingInputTimeoutMs)) {
        reply.code(400).send({ error: "timeouts must be positive whole numbers of milliseconds" });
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
        agentId: agentId ?? null,
        profile: profile ?? null,
        messageTemplate: normalizeTemplate(messageTemplate),
        yolo: yolo ?? false,
        dispatchTimeoutMs: dispatchTimeoutMs ?? null,
        awaitingInputTimeoutMs: awaitingInputTimeoutMs ?? null,
      });
      reply.code(201);
      return toApiRule(rule) satisfies DelegationRule;
    },
  );

  app.patch<{
    Params: { id: string };
    Body: { name?: string; matchers?: LabelMap; enabled?: boolean; agentId?: number | null; profile?: string | null; messageTemplate?: string | null; yolo?: boolean; dispatchTimeoutMs?: number | null; awaitingInputTimeoutMs?: number | null };
  }>("/api/rules/:id", async (request, reply) => {
    const id = Number.parseInt(request.params.id, 10);
    const { name, matchers, enabled, agentId, profile, messageTemplate, yolo, dispatchTimeoutMs, awaitingInputTimeoutMs } = request.body ?? {};

    if (matchers && Object.keys(matchers).length > 0 && ruleMatchersExist(db, matchers, id)) {
      reply.code(409).send({ error: "a rule with these exact matchers already exists" });
      return;
    }
    if (invalidAgentId(db, agentId)) {
      reply.code(400).send({ error: "agent not found" });
      return;
    }
    const current = getRule(db, id);
    // A profile that has disappeared from the config file may stay, so the rest of the rule can still be edited.
    if (profile != null && profile !== current?.profile && !profiles?.profiles.has(profile)) {
      reply.code(400).send({ error: "profile not found" });
      return;
    }
    if ((agentId === undefined ? current?.agentId : agentId) != null && (profile === undefined ? current?.profile : profile) != null) {
      reply.code(400).send({ error: PROFILE_AND_AGENT });
      return;
    }
    if (invalidTimeout(dispatchTimeoutMs) || invalidTimeout(awaitingInputTimeoutMs)) {
      reply.code(400).send({ error: "timeouts must be positive whole numbers of milliseconds" });
      return;
    }

    // agentId and profile: undefined (omitted) leaves them alone; both null moves the rule back to the default.
    const updated = updateRule(db, id, {
      name: name?.trim(),
      matchers,
      enabled,
      agentId,
      profile,
      yolo,
      dispatchTimeoutMs,
      awaitingInputTimeoutMs,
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
