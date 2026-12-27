import { and, count, desc, eq, or, sql, type SQL } from "drizzle-orm";
import type { RunLimits } from "../config.js";
import type { DbClient } from "../db/client.js";
import { containsText } from "../db/search.js";
import {
  agentRunMessages,
  agentRunToolCalls,
  alertTriggers,
  alerts,
  delegationRules,
  delegations,
  type AlertTriggerRow,
  type DelegationRow,
  type DelegationRuleRow,
} from "../db/schema.js";
import { DELEGATION_OUTCOMES, matchRule, outcomeIs, type AgentDelegationOutcome, type DelegationOutcome, type DelegationOutcomeStats, type DelegationState, type LabelMap } from "@hermano/shared";

export class DelegationNotFoundError extends Error {
  constructor() {
    super("delegation not found");
    this.name = "DelegationNotFoundError";
  }
}

export class DelegationNotRunningError extends Error {
  constructor() {
    super("the delegation isn't running");
    this.name = "DelegationNotRunningError";
  }
}

export class NotAwaitingInputError extends Error {
  constructor() {
    super("the delegation isn't waiting for a reply");
    this.name = "NotAwaitingInputError";
  }
}

export class NoPendingRequestError extends Error {
  constructor() {
    super("the agent isn't waiting on a request to decide");
    this.name = "NoPendingRequestError";
  }
}

export function countAlertTriggers(db: DbClient, alertId: number): number {
  const row = db.select({ value: count() }).from(alertTriggers).where(eq(alertTriggers.alertId, alertId)).get();
  return row?.value ?? 0;
}

export function getAlertTriggers(db: DbClient, alertId: number): AlertTriggerRow[] {
  return db.select().from(alertTriggers).where(eq(alertTriggers.alertId, alertId)).orderBy(alertTriggers.firedAt).all();
}

export function getDelegationsForAlert(db: DbClient, alertId: number): DelegationRow[] {
  return db.select().from(delegations).where(eq(delegations.alertId, alertId)).orderBy(delegations.delegatedAt, delegations.id).all();
}

export function getLatestDelegation(db: Pick<DbClient, "select">, alertId: number): DelegationRow | null {
  return (
    db
      .select()
      .from(delegations)
      .where(eq(delegations.alertId, alertId))
      .orderBy(desc(delegations.delegatedAt), desc(delegations.id))
      .limit(1)
      .get() ?? null
  );
}

/** For a query over alerts: the ID of the delegation that getLatestDelegation() returns, null if there is none. */
export function latestDelegationId(): SQL<number | null> {
  return sql`(select latest.id from ${delegations} latest where latest.alert_id = ${alerts.id} order by latest.delegated_at desc, latest.id desc limit 1)`;
}

/** The tool a run called last, whether or not the call has been made yet; null if it hasn't called any. */
export function getLastToolName(db: DbClient, delegationId: number): string | null {
  // Calls are stored with their turn, so the last one is of the last turn that has any. In this order it is the first row the indexes lead to.
  const last = db
    .select({ name: agentRunToolCalls.name })
    .from(agentRunMessages)
    .innerJoin(agentRunToolCalls, eq(agentRunToolCalls.messageId, agentRunMessages.id))
    .where(eq(agentRunMessages.delegationId, delegationId))
    .orderBy(desc(agentRunMessages.id), desc(agentRunToolCalls.id))
    .limit(1)
    .get();
  return last?.name ?? null;
}

/**
 * The rule and profile that delegating an alert by hand uses. The rule is the one that would
 * delegate it automatically, else the best match among the disabled ones: disabling a
 * rule means not to delegate by itself, but it still tells who knows about such alerts. As with
 * automatic delegations, a profile that the rule names is kept even if it doesn't exist.
 */
export function manualRoute(db: DbClient, labels: LabelMap, defaultProfile: string | null): { rule: DelegationRuleRow | null; profile: string | null } {
  const rules = db.select().from(delegationRules).all();
  const rule = matchRule(labels, rules.filter((candidate) => candidate.enabled)) ?? matchRule(labels, rules);
  return { rule, profile: rule?.profile ?? defaultProfile };
}

/** Who is recorded as deciding a tool approval that yolo mode approved on its own: what turned yolo on. Null when yolo is off. */
export function yoloAuthor(delegation: DelegationRow | null): string | null {
  if (!delegation) return null;
  if (delegation.yoloBy != null) return `auto-approve (turned on by ${delegation.yoloBy})`;
  if (delegation.ruleSnapshot.yolo !== true) return null;
  return delegation.ruleSnapshot.name === "manual" ? "auto-approve (manual delegation)" : `auto-approve (rule "${delegation.ruleSnapshot.name}")`;
}

export function getDelegation(db: DbClient, delegationId: number): DelegationRow | null {
  return db.select().from(delegations).where(eq(delegations.id, delegationId)).get() ?? null;
}

/** The limits a delegation's run is under: its rule's overrides, frozen in the snapshot at match time, else the given defaults. */
export function delegationLimits(delegation: DelegationRow, defaults: RunLimits): RunLimits {
  return {
    maxTurns: delegation.ruleSnapshot.maxTurns ?? defaults.maxTurns,
    maxTokens: delegation.ruleSnapshot.maxTokens ?? defaults.maxTokens,
  };
}

/** The outcome an agent reports for its run. */
export interface OutcomeReport {
  outcome: AgentDelegationOutcome;
  summary: string;
  rootCause?: string | undefined;
  actionsTaken?: string[] | undefined;
  followUp?: string | undefined;
}

export const DELEGATIONS_PAGE_SIZE = 25;

export interface DelegationLogRow {
  delegation: DelegationRow;
  alertName: string;
  fingerprint: string;
  alertActive: boolean;
}

/** Where a delegation stands: its state or, once it has finished, its outcome. */
export type DelegationStatus = DelegationState | DelegationOutcome;

export function isDelegationStatus(value: unknown): value is DelegationStatus {
  const statuses: unknown[] = [...delegations.state.enumValues, ...delegations.outcome.enumValues];
  return statuses.includes(value);
}

export interface DelegationLogFilter {
  status?: DelegationStatus | undefined;
  /** Part of "<alert name> <rule name>", whatever the case. */
  search?: string | undefined;
}

/**
 * Every delegation ever created — possibly several per alert, since a retry creates a new row rather than replacing the old one —
 * that passes the filter, most recent first, paginated, joined against its parent alert. `total` counts all that pass it.
 */
export function listDelegations(db: DbClient, page: number, { status, search }: DelegationLogFilter = {}): { data: DelegationLogRow[]; total: number } {
  const matches = and(
    status && or(eq(delegations.state, status as DelegationState), eq(delegations.outcome, status as DelegationOutcome)),
    search ? containsText(sql`${alerts.alertName} || ' ' || json_extract(${delegations.ruleSnapshot}, '$.name')`, search) : undefined,
  );
  const total = db.select({ value: count() }).from(delegations).innerJoin(alerts, eq(delegations.alertId, alerts.id)).where(matches).get()!.value;
  const rows = db
    .select({ delegation: delegations, alert: alerts })
    .from(delegations)
    .innerJoin(alerts, eq(delegations.alertId, alerts.id))
    .where(matches)
    .orderBy(desc(delegations.delegatedAt), desc(delegations.id))
    .limit(DELEGATIONS_PAGE_SIZE)
    .offset((page - 1) * DELEGATIONS_PAGE_SIZE)
    .all();

  return {
    data: rows.map((row) => ({
      delegation: row.delegation,
      alertName: row.alert.alertName,
      fingerprint: row.alert.fingerprint,
      alertActive: row.alert.resolvedAt == null,
    })),
    total,
  };
}

/** Per-outcome counts, the success rate (null until something has finished) and the awaiting-input count. */
export function getDelegationStats(db: DbClient): DelegationOutcomeStats {
  const outcomeCounts = Object.fromEntries(DELEGATION_OUTCOMES.map((outcome) => [outcome, 0])) as Record<DelegationOutcome, number>;
  let finished = 0;
  let successful = 0;
  const rows = db
    .select({ outcome: delegations.outcome, value: count() })
    .from(delegations)
    .where(eq(delegations.state, "finished"))
    .groupBy(delegations.outcome)
    .all();
  for (const { outcome, value } of rows) {
    finished += value;
    if (outcome) outcomeCounts[outcome] = value;
    if (outcomeIs("successful", outcome)) successful += value;
  }

  const awaitingInput = db.select({ value: count() }).from(delegations).where(eq(delegations.state, "awaiting_input")).get()!.value;

  return { outcomeCounts, successRate: finished > 0 ? successful / finished : null, awaitingInput };
}
