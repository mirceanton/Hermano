import type { RuleSnapshot } from "@hermano/shared";
import { resolveAgent } from "../agents/queries.js";
import type { DelegationRow, DelegationRuleRow } from "../db/schema.js";

/** Who handles a delegation, in the shape it's stored in: a profile (the built-in agent loop) or an A2A agent. Both empty when nobody can. */
export interface DelegationTarget {
  agentId: number | null;
  snapshot: Pick<RuleSnapshot, "agent" | "profile">;
}

/**
 * Resolves who handles a delegation when it is created: what its rule picked,
 * else the default profile, else the default agent. A profile the rule names is
 * kept even if it doesn't exist, so the dispatch fails with that reason.
 */
export function resolveTarget(
  db: Parameters<typeof resolveAgent>[0],
  rule: Pick<DelegationRuleRow, "agentId" | "profile"> | null | undefined,
  defaultProfile: string | null,
): DelegationTarget {
  const profile = rule?.profile ?? (rule?.agentId == null ? defaultProfile : null);
  if (profile != null) return { agentId: null, snapshot: { profile } };
  const agent = resolveAgent(db, rule?.agentId);
  return { agentId: agent?.id ?? null, snapshot: agent ? { agent: agent.name } : {} };
}

/** Whether a delegation is handled by the built-in agent loop rather than an A2A agent. (Legacy history also names a profile, but is all finished.) */
export function usesProfile(delegation: DelegationRow): boolean {
  return delegation.ruleSnapshot.profile != null;
}
