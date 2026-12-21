import { and, count, desc, eq, inArray, isNotNull, isNull, lt, sql } from "drizzle-orm";
import type { DbClient } from "../db/client.js";
import {
  alertTriggers,
  alerts,
  delegationRules,
  delegations,
  type AlertRow,
  type AlertTriggerRow,
  type DelegationRow,
} from "../db/schema.js";
import type { AgentDelegationOutcome, DelegationOutcome, DelegationOutcomeStats } from "@hermano/shared";
import { resolveAgent } from "../agents/queries.js";
import { matchRule } from "../rules/matcher.js";

export class AlertNotFoundError extends Error {
  constructor() {
    super("alert not found");
    this.name = "AlertNotFoundError";
  }
}

export class DelegationInFlightError extends Error {
  constructor() {
    super("delegation already in flight");
    this.name = "DelegationInFlightError";
  }
}

/** Why an agent's outcome report was refused; the message goes straight back to the agent as the tool error. */
export class ReportRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReportRejectedError";
  }
}

export class NoCancellableDelegationError extends Error {
  constructor() {
    super("no dispatched delegation to cancel");
    this.name = "NoCancellableDelegationError";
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

export function getLatestDelegation(db: DbClient, alertId: number): DelegationRow | null {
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

function hasInFlightDelegation(db: DbClient, alertId: number): boolean {
  const row = db
    .select({ value: count() })
    .from(delegations)
    .where(and(eq(delegations.alertId, alertId), inArray(delegations.state, ["pending", "running", "awaiting_input"])))
    .get();
  return (row?.value ?? 0) > 0;
}

/**
 * Creates a new pending Delegation for an operator-triggered dispatch (the
 * dashboard's "delegate now"/"retry" action). Unlike an automatic
 * rule-match delegation, this isn't caused by any particular trigger, so
 * triggerId/ruleId stay null (ruleSnapshot is stamped {name: "manual"}).
 * A retry after a failure/timeout creates a fresh row rather than touching
 * the previous one, so history survives. The caller is responsible for
 * actually dispatching the returned alert.
 *
 * It's not *caused* by a rule, but it is still *routed* by them: the agent
 * comes from whichever enabled rule currently matches the alert, else the
 * default agent. That keeps a retry of, say, an alert pinned to a specialist
 * agent from quietly landing on the default bot, and makes a retry after
 * fixing a rule's agent follow the fix.
 */
export function markManualDelegation(db: DbClient, alertId: number): AlertRow {
  const alert = db
    .select()
    .from(alerts)
    .where(and(eq(alerts.id, alertId), isNull(alerts.resolvedAt)))
    .get();
  if (!alert) throw new AlertNotFoundError();
  if (hasInFlightDelegation(db, alertId)) throw new DelegationInFlightError();

  const rule = matchRule(alert.labels, db.select().from(delegationRules).where(eq(delegationRules.enabled, true)).all());
  const agent = resolveAgent(db, rule?.agentId);

  const now = new Date();
  db.insert(delegations)
    .values({
      alertId,
      agentId: agent?.id ?? null,
      ruleSnapshot: { name: "manual", ...(agent && { agent: agent.name }) },
      state: "pending",
      delegatedAt: now,
      createdAt: now,
    })
    .run();

  return alert;
}

export function markDispatched(db: DbClient, alertId: number, taskId: string | null): void {
  db.update(delegations)
    .set({ state: "running", runId: taskId, dispatchedAt: new Date() })
    .where(and(eq(delegations.alertId, alertId), eq(delegations.state, "pending")))
    .run();
}

/** Records that sending the message to the agent failed — a terminal outcome reached immediately, no dispatch ever happening. */
export function markDispatchFailed(db: DbClient, alertId: number, reason: string): void {
  db.update(delegations)
    .set({ state: "finished", outcome: "dispatch_failed", summary: reason, completedAt: new Date() })
    .where(and(eq(delegations.alertId, alertId), eq(delegations.state, "pending")))
    .run();
}

/**
 * Finishes a running delegation with an outcome once the dispatch worker's
 * poll loop for it finishes. Returns false if no row was still "running"
 * without an outcome for this alert — most likely because the
 * stale-delegation sweeper already resolved it first (a benign race), or
 * because the agent already reported one (see finishReportedDelegation).
 */
export function recordDelegationOutcome(
  db: DbClient,
  alertId: number,
  outcome: DelegationOutcome,
  summary: string,
): boolean {
  const rows = db
    .update(delegations)
    .set({ state: "finished", outcome, summary, completedAt: new Date() })
    .where(and(eq(delegations.alertId, alertId), eq(delegations.state, "running"), isNull(delegations.outcome)))
    .returning()
    .all();
  return rows.length > 0;
}

/**
 * Finishes a running delegation whose agent already reported an outcome
 * over MCP, once its task has ended. The reported outcome and summary stand:
 * Hermano only closes the delegation. Returns false if no such row was running.
 */
export function finishReportedDelegation(db: DbClient, alertId: number): boolean {
  const rows = db
    .update(delegations)
    .set({ state: "finished", completedAt: new Date() })
    .where(and(eq(delegations.alertId, alertId), eq(delegations.state, "running"), isNotNull(delegations.outcome)))
    .returning()
    .all();
  return rows.length > 0;
}

/** Hermano's own outcome and summary for a delegation ending, unless the agent already reported one: a report stands whatever happens to the task afterwards. */
function unlessReported(outcome: DelegationOutcome, summary: string | null) {
  return {
    outcome: sql<DelegationOutcome>`coalesce(${delegations.outcome}, ${outcome})`,
    summary: sql<string | null>`case when ${delegations.outcome} is null then ${summary} else ${delegations.summary} end`,
  };
}

export interface OutcomeReport {
  outcome: AgentDelegationOutcome;
  summary: string;
  rootCause?: string | undefined;
  actionsTaken?: string[] | undefined;
  followUp?: string | undefined;
}

/**
 * Records the outcome an agent reported for the delegation holding
 * `token`, straight away — the delegation stays in its state (the task may
 * still be running; the dispatch worker keeps tracking it). The first
 * report wins: a second one, one for a delegation that has finished, and an
 * unknown token are all refused with a ReportRejectedError.
 */
export function recordAgentReport(db: DbClient, token: string, report: OutcomeReport): DelegationRow {
  const row = db
    .update(delegations)
    .set({
      outcome: report.outcome,
      summary: report.summary,
      rootCause: report.rootCause ?? null,
      actionsTaken: report.actionsTaken?.length ? report.actionsTaken : null,
      followUp: report.followUp ?? null,
    })
    .where(
      and(
        eq(delegations.delegationToken, token),
        inArray(delegations.state, ["pending", "running", "awaiting_input"]),
        isNull(delegations.outcome),
      ),
    )
    .returning()
    .get();
  if (row) return row;

  const existing = db.select().from(delegations).where(eq(delegations.delegationToken, token)).get();
  if (!existing) throw new ReportRejectedError("unknown delegation_token");
  if (existing.outcome != null && existing.state !== "finished") {
    throw new ReportRejectedError("an outcome was already reported for this delegation; the first report wins");
  }
  throw new ReportRejectedError(
    `this delegation has already finished (${existing.outcome ?? "no outcome"}); reports are only accepted while it is running`,
  );
}

/**
 * Atomically finishes the alert's running delegation with outcome "cancelled" —
 * mirrors recordDelegationOutcome's WHERE-guarded update so a race with the
 * dispatch worker's own poll-loop resolving the task first (e.g. it finishes
 * right as the operator clicks Cancel) is handled safely: zero rows matched
 * means there's nothing left to cancel, surfaced as NoCancellableDelegationError
 * rather than silently succeeding or crashing.
 */
export function cancelRunningDelegation(db: DbClient, alertId: number, summary: string): DelegationRow {
  const rows = db
    .update(delegations)
    .set({ state: "finished", ...unlessReported("cancelled", summary), completedAt: new Date() })
    .where(and(eq(delegations.alertId, alertId), eq(delegations.state, "running")))
    .returning()
    .all();
  const row = rows[0];
  if (!row) throw new NoCancellableDelegationError();
  return row;
}

export const DELEGATIONS_PAGE_SIZE = 25;

export interface DelegationLogRow {
  delegation: DelegationRow;
  alertName: string;
  fingerprint: string;
  alertActive: boolean;
}

/** Every delegation ever created — possibly several per alert, since a retry creates a new row rather than replacing the old one — most recent first, paginated, joined against its parent alert. */
export function listDelegations(db: DbClient, page: number): { data: DelegationLogRow[]; total: number } {
  const total = db.select({ value: count() }).from(delegations).get()!.value;
  const rows = db
    .select({ delegation: delegations, alert: alerts })
    .from(delegations)
    .innerJoin(alerts, eq(delegations.alertId, alerts.id))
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

/**
 * Marks delegations stuck "pending" for longer than pendingGraceMs as
 * dispatch_failed (the process likely crashed between deciding to delegate
 * and ever sending the message), and delegations stuck "running" for longer
 * than dispatchTimeoutMs as timed_out — a restart-recovery net: in normal
 * operation the dispatch worker resolves its own row directly once its
 * task finishes.
 */
export function sweepStaleDelegations(
  db: DbClient,
  pendingGraceMs: number,
  dispatchTimeoutMs: number,
): { failed: number; timedOut: number } {
  const now = new Date();

  const failedRows = db
    .update(delegations)
    .set({
      state: "finished",
      outcome: "dispatch_failed",
      summary: "dispatch never completed (server restart?)",
      completedAt: now,
    })
    .where(and(eq(delegations.state, "pending"), lt(delegations.delegatedAt, new Date(now.getTime() - pendingGraceMs))))
    .returning()
    .all();

  const timedOutRows = db
    .update(delegations)
    .set({ state: "finished", ...unlessReported("timed_out", null), completedAt: now })
    .where(
      and(
        eq(delegations.state, "running"),
        lt(delegations.dispatchedAt, new Date(now.getTime() - dispatchTimeoutMs)),
      ),
    )
    .returning()
    .all();

  return { failed: failedRows.length, timedOut: timedOutRows.length };
}

/** Outcomes that count towards the success rate: the alert got dealt with, or turned out not to need dealing with. */
const SUCCESSFUL_OUTCOMES: DelegationOutcome[] = ["resolved", "mitigated", "no_action_needed"];

const NO_OUTCOMES: Record<DelegationOutcome, number> = {
  resolved: 0,
  mitigated: 0,
  no_action_needed: 0,
  needs_human: 0,
  failed: 0,
  timed_out: 0,
  cancelled: 0,
  dispatch_failed: 0,
  unreported: 0,
};

/**
 * Per-outcome counts, the success rate and the awaiting-input count. Only
 * `finished` delegations count towards outcomes: a delegation that's still
 * running or awaiting input may already carry a reported outcome, but it
 * isn't final until the task ends. The success rate is null until something
 * has finished.
 */
export function getDelegationStats(db: DbClient): DelegationOutcomeStats {
  const outcomeCounts = { ...NO_OUTCOMES };
  let finished = 0;
  const rows = db
    .select({ outcome: delegations.outcome, value: count() })
    .from(delegations)
    .where(eq(delegations.state, "finished"))
    .groupBy(delegations.outcome)
    .all();
  for (const { outcome, value } of rows) {
    finished += value;
    if (outcome) outcomeCounts[outcome] = value;
  }

  const successful = SUCCESSFUL_OUTCOMES.reduce((sum, outcome) => sum + outcomeCounts[outcome], 0);
  const awaitingInput = db.select({ value: count() }).from(delegations).where(eq(delegations.state, "awaiting_input")).get()!.value;

  return { outcomeCounts, successRate: finished > 0 ? successful / finished : null, awaitingInput };
}
