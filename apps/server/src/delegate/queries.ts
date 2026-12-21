import { and, count, desc, eq, inArray, isNull, lt } from "drizzle-orm";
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
import type { DelegationOutcome } from "@hermano/shared";
import { getProfile } from "../profiles/queries.js";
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
 * It's not *caused* by a rule, but it is still *routed* by them: the Hermes
 * profile comes from whichever enabled rule currently matches the alert,
 * else the default endpoint. That keeps a retry of, say, an alert pinned to
 * a specialist profile from quietly landing on the default bot, and makes
 * a retry after fixing a rule's profile follow the fix.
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
  const profile = rule?.profileId == null ? null : getProfile(db, rule.profileId);

  const now = new Date();
  db.insert(delegations)
    .values({
      alertId,
      profileId: profile?.id ?? null,
      ruleSnapshot: { name: "manual", ...(profile && { profile: profile.name }) },
      state: "pending",
      delegatedAt: now,
      createdAt: now,
    })
    .run();

  return alert;
}

export function markDispatched(db: DbClient, alertId: number, runId: string): void {
  db.update(delegations)
    .set({ state: "running", runId, dispatchedAt: new Date() })
    .where(and(eq(delegations.alertId, alertId), eq(delegations.state, "pending")))
    .run();
}

/** Records that creating the Hermes run itself failed — a terminal outcome reached immediately, no dispatch ever happening. */
export function markDispatchFailed(db: DbClient, alertId: number, reason: string): void {
  db.update(delegations)
    .set({ state: "finished", outcome: "dispatch_failed", summary: reason, completedAt: new Date() })
    .where(and(eq(delegations.alertId, alertId), eq(delegations.state, "pending")))
    .run();
}

export interface DelegationUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

/** The outcomes the Hermes path can record once a run it started ends. */
export type HermesRunOutcome = Extract<DelegationOutcome, "resolved" | "failed" | "timed_out">;

/**
 * Finishes a running delegation with an outcome once the dispatch worker's
 * poll loop for it finishes. Returns false if no row was still "running"
 * for this alert — most likely because the stale-delegation
 * sweeper already resolved it first (a benign race).
 */
export function recordDelegationOutcome(
  db: DbClient,
  alertId: number,
  outcome: HermesRunOutcome,
  summary: string,
  usage: DelegationUsage | null,
): boolean {
  const rows = db
    .update(delegations)
    .set({
      state: "finished",
      outcome,
      summary,
      completedAt: new Date(),
      ...(usage
        ? { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, totalTokens: usage.totalTokens }
        : {}),
    })
    .where(and(eq(delegations.alertId, alertId), eq(delegations.state, "running")))
    .returning()
    .all();
  return rows.length > 0;
}

/**
 * Atomically finishes the alert's running delegation with outcome "cancelled" —
 * mirrors recordDelegationOutcome's WHERE-guarded update so a race with the
 * dispatch worker's own poll-loop resolving the run first (e.g. it finishes
 * right as the operator clicks Cancel) is handled safely: zero rows matched
 * means there's nothing left to cancel, surfaced as NoCancellableDelegationError
 * rather than silently succeeding or crashing.
 */
export function cancelRunningDelegation(db: DbClient, alertId: number, summary: string): DelegationRow {
  const rows = db
    .update(delegations)
    .set({ state: "finished", outcome: "cancelled", summary, completedAt: new Date() })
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
 * and ever creating a run), and delegations stuck "running" for longer
 * than dispatchTimeoutMs as timed_out — a restart-recovery net: in normal
 * operation the dispatch worker resolves its own row directly once its
 * run finishes.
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
    .set({ state: "finished", outcome: "timed_out", completedAt: now })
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
