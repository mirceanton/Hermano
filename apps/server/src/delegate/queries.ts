import { and, count, desc, eq, inArray, isNotNull, isNull, lt, sql } from "drizzle-orm";
import type { RunLimits } from "../config.js";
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
import type { AgentDelegationOutcome, DelegationOutcome, DelegationOutcomeStats, DelegationState } from "@hermano/shared";
import { matchRule } from "../rules/matcher.js";
import type { TokenUsage } from "../run/llm.js";
import { resolveTarget } from "./target.js";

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

/** The agent couldn't be given a reply (unreachable, task unknown, message refused). */
export class ReplyDeliveryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReplyDeliveryError";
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
 * It's not *caused* by a rule, but it is still *routed* by them: the profile
 * or agent comes from whichever enabled rule currently matches the alert, else the
 * default profile or agent. That keeps a retry of, say, an alert pinned to a specialist
 * agent from quietly landing on the default bot, and makes a retry after
 * fixing a rule's agent follow the fix. `yolo` turns on auto-approval of tool approvals. `defaultProfile` names the config file's default profile, if any.
 */
export function markManualDelegation(db: DbClient, alertId: number, opts: { yolo?: boolean; defaultProfile?: string | null } = {}): AlertRow {
  const alert = db
    .select()
    .from(alerts)
    .where(and(eq(alerts.id, alertId), isNull(alerts.resolvedAt)))
    .get();
  if (!alert) throw new AlertNotFoundError();
  if (hasInFlightDelegation(db, alertId)) throw new DelegationInFlightError();

  const rule = matchRule(alert.labels, db.select().from(delegationRules).where(eq(delegationRules.enabled, true)).all());
  const target = resolveTarget(db, rule, opts.defaultProfile ?? null);

  const now = new Date();
  db.insert(delegations)
    .values({
      alertId,
      agentId: target.agentId,
      ruleSnapshot: { name: "manual", ...target.snapshot, ...(opts.yolo && { yolo: true }) },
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

/** Moves a pending delegation to `running` as its run with the built-in agent starts. Returns false if it isn't pending anymore. */
export function markRunStarted(db: DbClient, delegationId: number): boolean {
  const rows = db
    .update(delegations)
    .set({ state: "running", dispatchedAt: new Date() })
    .where(and(eq(delegations.id, delegationId), eq(delegations.state, "pending")))
    .returning()
    .all();
  return rows.length > 0;
}

/** Records that sending the message to the agent failed — a terminal outcome reached immediately, no dispatch ever happening. */
export function markDispatchFailed(db: DbClient, alertId: number, reason: string, delegationId?: number): boolean {
  const rows = db
    .update(delegations)
    .set({ state: "finished", outcome: "dispatch_failed", summary: reason, completedAt: new Date() })
    .where(and(eq(delegations.alertId, alertId), eq(delegations.state, "pending"), ...(delegationId != null ? [eq(delegations.id, delegationId)] : [])))
    .returning()
    .all();
  return rows.length > 0;
}

/** The states in which a delegation's task is live: it can still end, be cancelled or time out. */
const LIVE_STATES = ["running", "awaiting_input"] as const;

/**
 * Moves a running delegation to `awaiting_input`: the agent asked a question.
 * From now on the dispatch timeout stops counting (see markResumed) and the
 * awaiting-input timeout applies instead. Returns false if the delegation
 * wasn't running (already waiting, or finished).
 */
export function markAwaitingInput(db: DbClient, delegationId: number): boolean {
  const rows = db
    .update(delegations)
    .set({ state: "awaiting_input", awaitingSince: new Date() })
    .where(and(eq(delegations.id, delegationId), eq(delegations.state, "running")))
    .returning()
    .all();
  return rows.length > 0;
}

/**
 * Moves a delegation back from `awaiting_input` to `running` — the question
 * was answered. The time spent waiting is added to dispatchPausedMs so the
 * dispatch timeout doesn't count it. One that `needsSlot` to continue waits for it from
 * now on (see markSlotAcquired). Returns false if it wasn't waiting for an answer.
 */
export function markResumed(db: DbClient, delegationId: number, { needsSlot = false } = {}): boolean {
  const now = Date.now();
  const rows = db
    .update(delegations)
    .set({
      state: "running",
      awaitingSince: null,
      ...(needsSlot && { queuedSince: new Date(now) }),
      dispatchPausedMs: sql`${delegations.dispatchPausedMs} + ${now} - coalesce(${delegations.awaitingSince}, ${now})`,
    })
    .where(and(eq(delegations.id, delegationId), eq(delegations.state, "awaiting_input")))
    .returning()
    .all();
  return rows.length > 0;
}

/** Records that a delegation waits for a slot from now on, unless it does already: across a restart, it is still the same wait. */
export function markQueued(db: DbClient, delegationId: number): void {
  db.update(delegations)
    .set({ queuedSince: new Date() })
    .where(and(eq(delegations.id, delegationId), inArray(delegations.state, ["pending", "running"]), isNull(delegations.queuedSince)))
    .run();
}

/** Records that a delegation has the slot it was waiting for, if it was. For a run that had started already, the wait is added to dispatchPausedMs: the dispatch timeout doesn't count it. */
export function markSlotAcquired(db: DbClient, delegationId: number): void {
  db.update(delegations)
    .set({
      queuedSince: null,
      dispatchPausedMs: sql`${delegations.dispatchPausedMs} + case when ${delegations.dispatchedAt} is null then 0 else ${Date.now()} - ${delegations.queuedSince} end`,
    })
    .where(and(eq(delegations.id, delegationId), isNotNull(delegations.queuedSince)))
    .run();
}

/**
 * Turns yolo mode on for the rest of a delegation's run, recording who did.
 * Returns false if the delegation isn't running or waiting for input (or doesn't exist).
 */
export function enableYolo(db: DbClient, delegationId: number, by: string): boolean {
  const rows = db
    .update(delegations)
    .set({ yoloBy: by })
    .where(and(eq(delegations.id, delegationId), inArray(delegations.state, ["running", "awaiting_input"])))
    .returning()
    .all();
  return rows.length > 0;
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

export interface DelegationTimeouts {
  dispatchTimeoutMs: number;
  awaitingInputTimeoutMs: number;
}

/** The timeouts a delegation runs under: its rule's overrides, frozen in the snapshot at match time, else the given global ones. */
export function delegationTimeouts(delegation: DelegationRow, globals: DelegationTimeouts): DelegationTimeouts {
  return {
    dispatchTimeoutMs: delegation.ruleSnapshot.dispatchTimeoutMs ?? globals.dispatchTimeoutMs,
    awaitingInputTimeoutMs: delegation.ruleSnapshot.awaitingInputTimeoutMs ?? globals.awaitingInputTimeoutMs,
  };
}

/** The limits a run of the built-in agent is under: its rule's overrides, frozen in the snapshot at match time, else the given defaults. */
export function delegationLimits(delegation: DelegationRow, defaults: RunLimits): RunLimits {
  return {
    maxTurns: delegation.ruleSnapshot.maxTurns ?? defaults.maxTurns,
    maxTokens: delegation.ruleSnapshot.maxTokens ?? defaults.maxTokens,
  };
}

/** Adds the usage of one turn to a delegation's token counts. Returns whether they became incomplete with it: this is the first turn whose usage is (partly) unknown. */
export function addTokenUsage(db: DbClient, delegationId: number, { input, output }: TokenUsage): boolean {
  const delegation = getDelegation(db, delegationId);
  if (!delegation) return false;
  const add = (sum: number | null, tokens: number | null) => (tokens == null ? sum : (sum ?? 0) + tokens);
  const inputTokens = add(delegation.inputTokens, input);
  const outputTokens = add(delegation.outputTokens, output);
  const incomplete = input == null || output == null;
  db.update(delegations)
    .set({ inputTokens, outputTokens, totalTokens: add(inputTokens, outputTokens), tokensIncomplete: delegation.tokensIncomplete || incomplete })
    .where(eq(delegations.id, delegationId))
    .run();
  return incomplete && !delegation.tokensIncomplete;
}

/** When a live delegation's task must be given up on: while running, dispatch time + dispatch timeout + time already spent waiting; while awaiting input, when it started waiting + the awaiting-input timeout; never while it waits for a slot. A rule's overrides take precedence over the global timeouts. */
export function delegationDeadline(delegation: DelegationRow, globals: DelegationTimeouts): number {
  if (delegation.queuedSince) return Infinity;
  const timeouts = delegationTimeouts(delegation, globals);
  if (delegation.state === "awaiting_input" && delegation.awaitingSince) {
    return delegation.awaitingSince.getTime() + timeouts.awaitingInputTimeoutMs;
  }
  return (delegation.dispatchedAt ?? delegation.delegatedAt).getTime() + timeouts.dispatchTimeoutMs + delegation.dispatchPausedMs;
}

/**
 * Finishes a live (running or awaiting input) delegation with an outcome once
 * the dispatch worker's poll loop for it finishes. Returns false if no row
 * was still live without an outcome for this alert — most likely because the
 * stale-delegation sweeper already resolved it first (a benign race), or
 * because the agent already reported one (see finishReportedDelegation).
 * A tracker passes its own `delegationId` so that, outliving its delegation
 * (cancelled, then retried), it can never close the alert's newer one.
 */
export function recordDelegationOutcome(
  db: DbClient,
  alertId: number,
  outcome: DelegationOutcome,
  summary: string,
  delegationId?: number,
): boolean {
  const rows = db
    .update(delegations)
    .set({ state: "finished", outcome, summary, completedAt: new Date() })
    .where(
      and(
        eq(delegations.alertId, alertId),
        inArray(delegations.state, LIVE_STATES),
        isNull(delegations.outcome),
        ...(delegationId != null ? [eq(delegations.id, delegationId)] : []),
      ),
    )
    .returning()
    .all();
  return rows.length > 0;
}

/**
 * Finishes a running delegation whose agent already reported an outcome
 * over MCP, once its task has ended. The reported outcome and summary stand:
 * Hermano only closes the delegation. Returns false if no such row was running.
 */
export function finishReportedDelegation(db: DbClient, alertId: number, delegationId?: number): boolean {
  const rows = db
    .update(delegations)
    .set({ state: "finished", completedAt: new Date() })
    .where(
      and(
        eq(delegations.alertId, alertId),
        inArray(delegations.state, LIVE_STATES),
        isNotNull(delegations.outcome),
        ...(delegationId != null ? [eq(delegations.id, delegationId)] : []),
      ),
    )
    .returning()
    .all();
  return rows.length > 0;
}

/** Finishes a live delegation with the outcome the built-in agent reported, which ends its run. Returns false if it had ended already. */
export function finishWithReport(db: DbClient, delegationId: number, report: OutcomeReport): boolean {
  const rows = db
    .update(delegations)
    .set({ state: "finished", ...reportColumns(report), completedAt: new Date() })
    .where(and(eq(delegations.id, delegationId), inArray(delegations.state, LIVE_STATES)))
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

function reportColumns(report: OutcomeReport) {
  return {
    outcome: report.outcome,
    summary: report.summary,
    rootCause: report.rootCause ?? null,
    actionsTaken: report.actionsTaken?.length ? report.actionsTaken : null,
    followUp: report.followUp ?? null,
  };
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
    .set(reportColumns(report))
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
 * Atomically finishes the alert's live (running or awaiting input) delegation with outcome "cancelled" —
 * mirrors recordDelegationOutcome's WHERE-guarded update so a race with the
 * dispatch worker's own poll-loop resolving the task first (e.g. it finishes
 * right as the operator clicks Cancel) is handled safely: zero rows matched
 * means there's nothing left to cancel, surfaced as NoCancellableDelegationError
 * rather than silently succeeding or crashing. `states` is given for a
 * delegation that can also be cancelled before it runs.
 */
export function cancelRunningDelegation(db: DbClient, alertId: number, summary: string, states: DelegationState[] = [...LIVE_STATES]): DelegationRow {
  const rows = db
    .update(delegations)
    .set({ state: "finished", ...unlessReported("cancelled", summary), completedAt: new Date() })
    .where(and(eq(delegations.alertId, alertId), inArray(delegations.state, states)))
    .returning()
    .all();
  const row = rows[0];
  if (!row) throw new NoCancellableDelegationError();
  return row;
}

/** Cancels the alert's delegation if it's waiting for input — what happens when the alert resolves first. A running delegation is left alone. Returns the cancelled row, or null if none was waiting. */
export function cancelAwaitingDelegation(db: DbClient, alertId: number, summary: string, delegationId?: number): DelegationRow | null {
  return (
    db
      .update(delegations)
      .set({ state: "finished", ...unlessReported("cancelled", summary), completedAt: new Date() })
      .where(and(eq(delegations.alertId, alertId), eq(delegations.state, "awaiting_input"), ...(delegationId != null ? [eq(delegations.id, delegationId)] : [])))
      .returning()
      .get() ?? null
  );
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

/** SQL for a delegation's timeout: its rule snapshot's override, else the global value. */
function snapshotTimeout(key: "dispatchTimeoutMs" | "awaitingInputTimeoutMs", globalMs: number) {
  return sql`coalesce(json_extract(${delegations.ruleSnapshot}, ${`$.${key}`}), ${globalMs})`;
}

/**
 * Marks delegations stuck "pending" for longer than pendingGraceMs as
 * dispatch_failed (the process likely crashed between deciding to delegate
 * and ever sending the message), except those of the built-in agent: they may be waiting for a slot, and
 * their runs keep to the deadline themselves. Delegations stuck "running" for longer
 * than the dispatch timeout (not counting time awaiting input or a slot), or "awaiting_input"
 * for longer than the awaiting-input timeout, are marked as timed_out — a restart-recovery net: in normal
 * operation the dispatch worker resolves its own row directly once its
 * task finishes. A delegation's own timeouts (from its rule snapshot) win over
 * the global ones given here.
 */
export function sweepStaleDelegations(
  db: DbClient,
  pendingGraceMs: number,
  timeouts: DelegationTimeouts,
  /** Called for every delegation the sweep finished, so the caller can notify and cancel the task. */
  onSwept?: (row: DelegationRow) => void,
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
    .where(and(eq(delegations.state, "pending"), sql`json_extract(${delegations.ruleSnapshot}, '$.profile') is null`, lt(delegations.delegatedAt, new Date(now.getTime() - pendingGraceMs))))
    .returning()
    .all();

  // Time spent awaiting input or a slot doesn't count towards the dispatch timeout.
  const timedOutRows = db
    .update(delegations)
    .set({ state: "finished", ...unlessReported("timed_out", "gave up waiting for the agent's task to finish"), completedAt: now })
    .where(
      and(
        eq(delegations.state, "running"),
        isNull(delegations.queuedSince),
        sql`${delegations.dispatchedAt} + ${delegations.dispatchPausedMs} + ${snapshotTimeout("dispatchTimeoutMs", timeouts.dispatchTimeoutMs)} < ${now.getTime()}`,
      ),
    )
    .returning()
    .all();

  const awaitingTimedOutRows = db
    .update(delegations)
    .set({ state: "finished", ...unlessReported("timed_out", "gave up waiting for input"), completedAt: now })
    .where(
      and(
        eq(delegations.state, "awaiting_input"),
        sql`${delegations.awaitingSince} + ${snapshotTimeout("awaitingInputTimeoutMs", timeouts.awaitingInputTimeoutMs)} < ${now.getTime()}`,
      ),
    )
    .returning()
    .all();

  for (const row of [...failedRows, ...timedOutRows, ...awaitingTimedOutRows]) onSwept?.(row);

  return { failed: failedRows.length, timedOut: timedOutRows.length + awaitingTimedOutRows.length };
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
  limit_exceeded: 0,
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
