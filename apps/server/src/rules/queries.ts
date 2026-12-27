import { desc, eq, ne, sql } from "drizzle-orm";
import { labelMapsEqual, type LabelMap, type RuleSnapshot } from "@hermano/shared";
import type { DbClient } from "../db/client.js";
import { delegationRules, delegations, type DelegationRuleRow } from "../db/schema.js";
import { defaultProfileName, type ProfilesConfig } from "../profiles/config.js";

export function listRules(db: DbClient): DelegationRuleRow[] {
  return db.select().from(delegationRules).orderBy(desc(delegationRules.createdAt)).all();
}

export function getRule(db: DbClient, id: number): DelegationRuleRow | null {
  return db.select().from(delegationRules).where(eq(delegationRules.id, id)).get() ?? null;
}

export function createRule(
  db: DbClient,
  input: { name: string; matchers: LabelMap; enabled: boolean; profile?: string | null; messageTemplate?: string | null; yolo?: boolean; dispatchTimeoutMs?: number | null; awaitingInputTimeoutMs?: number | null; maxTurns?: number | null; maxTokens?: number | null },
): DelegationRuleRow {
  const now = new Date();
  return db
    .insert(delegationRules)
    .values({ ...input, createdAt: now, updatedAt: now })
    .returning()
    .get();
}

export function updateRule(
  db: DbClient,
  id: number,
  input: Partial<{ name: string; matchers: LabelMap; enabled: boolean; profile: string | null; messageTemplate: string | null; yolo: boolean; dispatchTimeoutMs: number | null; awaitingInputTimeoutMs: number | null; maxTurns: number | null; maxTokens: number | null }>,
): DelegationRuleRow | null {
  const rows = db
    .update(delegationRules)
    .set({ ...input, updatedAt: new Date() })
    .where(eq(delegationRules.id, id))
    .returning()
    .all();
  return rows[0] ?? null;
}

export function deleteRule(db: DbClient, id: number): boolean {
  return db.transaction((tx) => {
    // Old delegations know their rule only by rule_id, which the deletion clears: keep it, to tell the rule's history apart.
    tx.update(delegations)
      .set({ ruleSnapshot: sql`json_set(${delegations.ruleSnapshot}, '$.id', ${delegations.ruleId})` })
      .where(eq(delegations.ruleId, id))
      .run();
    return tx.delete(delegationRules).where(eq(delegationRules.id, id)).returning().all().length > 0;
  });
}

/** What a rule sets for its runs besides the profile and yolo mode, as frozen onto a delegation. What it leaves empty is absent. */
export function ruleRunSettings(rule: DelegationRuleRow): Pick<RuleSnapshot, "dispatchTimeoutMs" | "awaitingInputTimeoutMs" | "maxTurns" | "maxTokens" | "messageTemplate"> {
  return {
    ...(rule.dispatchTimeoutMs != null && { dispatchTimeoutMs: rule.dispatchTimeoutMs }),
    ...(rule.awaitingInputTimeoutMs != null && { awaitingInputTimeoutMs: rule.awaitingInputTimeoutMs }),
    ...(rule.maxTurns != null && { maxTurns: rule.maxTurns }),
    ...(rule.maxTokens != null && { maxTokens: rule.maxTokens }),
    ...(rule.messageTemplate != null && { messageTemplate: rule.messageTemplate }),
  };
}

/**
 * Reports whether any existing rule (other than excludeId, used when
 * editing a rule against itself) already has exactly matchers as its
 * matcher set, regardless of name or enabled state.
 */
export function ruleMatchersExist(db: DbClient, matchers: LabelMap, excludeId?: number): boolean {
  const rows =
    excludeId == null
      ? db.select().from(delegationRules).all()
      : db.select().from(delegationRules).where(ne(delegationRules.id, excludeId)).all();
  return rows.some((rule) => labelMapsEqual(rule.matchers, matchers));
}

/**
 * A startup warning naming every rule whose alerts will fail to dispatch: its profile isn't
 * in the config file, or it needs the default one and there is none. Null when there are none.
 */
export function rulesWithMissingProfileWarning(db: DbClient, config: ProfilesConfig | null): string | null {
  const defaultProfile = defaultProfileName(config);
  const missing = db
    .select({ name: delegationRules.name, profile: delegationRules.profile })
    .from(delegationRules)
    .all()
    .filter(({ profile }) => !config?.profiles.has(profile ?? defaultProfile ?? ""));
  if (missing.length === 0) return null;
  const names = missing.map((rule) => `"${rule.name}" (${rule.profile != null ? `profile "${rule.profile}"` : "the default profile"})`).join(", ");
  return `${missing.length} delegation rule(s) use a profile that doesn't exist in the config file, so matching alerts will fail to dispatch: ${names}`;
}
