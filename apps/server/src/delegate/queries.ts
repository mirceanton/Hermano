import { and, count, desc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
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
  type DelegationRuleRow,
} from "../db/schema.js";
import type { AgentDelegationOutcome, DelegationOutcome, DelegationOutcomeStats, DelegationState, LabelMap } from "@hermano/shared";
import { matchRule } from "../rules/matcher.js";
import { ruleRunSettings } from "../rules/queries.js";
import { delegationChanged } from "../run/live.js";
import type { TokenUsage } from "../run/llm.js";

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

export class NoCancellableDelegationError extends Error {
  constructor() {
    super("no delegation to cancel");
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

/**
 * Creates a new pending Delegation for an operator-triggered dispatch (the
 * dashboard's "delegate now"/"retry" action). Unlike an automatic
 * rule-match delegation, this isn't caused by any particular trigger, so
 * triggerId/ruleId stay null (ruleSnapshot is stamped {name: "manual"}).
 * A retry after a failure/timeout creates a fresh row rather than touching
 * the previous one, so history survives. The caller is responsible for
 * actually dispatching the returned alert.
 *
 * It's not *caused* by a rule, but it is still *routed* by them (see manualRoute). The
 * rule's message template, timeouts and limits apply too, as they are tuned for the alert,
 * but never its yolo mode: by hand, only `yolo` turns on auto-approval of tool approvals.
 * Choosing another `profile` than the rule's leaves the rule out altogether, as its settings
 * are meant for its own profile. `defaultProfile` names the config file's default profile, if any.
 */
export function markManualDelegation(db: DbClient, alertId: number, opts: { yolo?: boolean; profile?: string | null; defaultProfile?: string | null } = {}): AlertRow {
  const alert = db
    .select()
    .from(alerts)
    .where(and(eq(alerts.id, alertId), isNull(alerts.resolvedAt)))
    .get();
  if (!alert) throw new AlertNotFoundError();
  if (hasInFlightDelegation(db, alertId)) throw new DelegationInFlightError();

  const route = manualRoute(db, alert.labels, opts.defaultProfile ?? null);
  const profile = opts.profile ?? route.profile;
  const rule = profile === route.profile ? route.rule : null;

  const now = new Date();
  db.insert(delegations)
    .values({
      alertId,
      ruleSnapshot: {
        name: "manual",
        ...(profile && { profile }),
        ...(opts.yolo && { yolo: true }),
        ...(rule && { basedOn: rule.name, ...ruleRunSettings(rule) }),
      },
      state: "pending",
      delegatedAt: now,
      createdAt: now,
    })
    .run();

  return alert;
}

/** Moves a pending delegation to `running` as its run starts. Returns false if it isn't pending anymore. */
export function markRunStarted(db: DbClient, delegationId: number): boolean {
  const rows = db
    .update(delegations)
    .set({ state: "running", dispatchedAt: new Date() })
    .where(and(eq(delegations.id, delegationId), eq(delegations.state, "pending")))
    .returning()
    .all();
  return rows.length > 0;
}

/** The states of a delegation whose run has started. */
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
  delegationChanged(delegationId);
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
  delegationChanged(delegationId);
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
  delegationChanged(delegationId);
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

/** The limits a delegation's run is under: its rule's overrides, frozen in the snapshot at match time, else the given defaults. */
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

/** When a live delegation must be given up on: while running, dispatch time + dispatch timeout + time already spent waiting; while awaiting input, when it started waiting + the awaiting-input timeout; never while it waits for a slot. A rule's overrides take precedence over the global timeouts. */
export function delegationDeadline(delegation: DelegationRow, globals: DelegationTimeouts): number {
  if (delegation.queuedSince) return Infinity;
  const timeouts = delegationTimeouts(delegation, globals);
  if (delegation.state === "awaiting_input" && delegation.awaitingSince) {
    return delegation.awaitingSince.getTime() + timeouts.awaitingInputTimeoutMs;
  }
  return (delegation.dispatchedAt ?? delegation.delegatedAt).getTime() + timeouts.dispatchTimeoutMs + delegation.dispatchPausedMs;
}

/** Finishes a delegation in one of the given states. Returns false, storing nothing, if it isn't in one: something else has finished it first. */
function finishDelegation(db: DbClient, delegationId: number, from: readonly DelegationState[], outcome: DelegationOutcome, summary: string, details: Partial<DelegationRow> = {}): boolean {
  const { changes } = db
    .update(delegations)
    .set({ state: "finished", outcome, summary, ...details, completedAt: new Date() })
    .where(and(eq(delegations.id, delegationId), inArray(delegations.state, from)))
    .run();
  delegationChanged(delegationId);
  return changes > 0;
}

/** Finishes a pending delegation whose run couldn't start. */
export function markDispatchFailed(db: DbClient, delegationId: number, reason: string): boolean {
  return finishDelegation(db, delegationId, ["pending"], "dispatch_failed", reason);
}

/** Finishes a live (running or awaiting input) delegation with an outcome of Hermano's own. */
export function recordDelegationOutcome(db: DbClient, delegationId: number, outcome: DelegationOutcome, summary: string): boolean {
  return finishDelegation(db, delegationId, LIVE_STATES, outcome, summary);
}

/** Finishes a delegation that hasn't yet, whatever it is doing, as cancelled. */
export function markCancelled(db: DbClient, delegationId: number, summary: string): boolean {
  return finishDelegation(db, delegationId, ["pending", ...LIVE_STATES], "cancelled", summary);
}

/** Finishes a live delegation with the outcome the agent reported, which ends its run. */
export function finishWithReport(db: DbClient, delegationId: number, { outcome, summary, rootCause, actionsTaken, followUp }: OutcomeReport): boolean {
  return finishDelegation(db, delegationId, LIVE_STATES, outcome, summary, {
    rootCause: rootCause ?? null,
    actionsTaken: actionsTaken?.length ? actionsTaken : null,
    followUp: followUp ?? null,
  });
}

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
 * Marks delegations stuck "running" for longer than the dispatch timeout (not
 * counting time awaiting input or a slot), or "awaiting_input" for longer than
 * the awaiting-input timeout, as timed_out. A delegation's own timeouts (from
 * its rule snapshot) win over the global ones given here. Pending ones are left
 * alone: they may be waiting for a slot. Returns the delegations it finished.
 */
export function sweepStaleDelegations(db: DbClient, timeouts: DelegationTimeouts): DelegationRow[] {
  const now = new Date();

  const running = db
    .update(delegations)
    .set({ state: "finished", outcome: "timed_out", summary: "gave up waiting for the agent to finish", completedAt: now })
    .where(
      and(
        eq(delegations.state, "running"),
        isNull(delegations.queuedSince),
        sql`${delegations.dispatchedAt} + ${delegations.dispatchPausedMs} + ${snapshotTimeout("dispatchTimeoutMs", timeouts.dispatchTimeoutMs)} < ${now.getTime()}`,
      ),
    )
    .returning()
    .all();

  const awaitingInput = db
    .update(delegations)
    .set({ state: "finished", outcome: "timed_out", summary: "gave up waiting for input", completedAt: now })
    .where(
      and(
        eq(delegations.state, "awaiting_input"),
        sql`${delegations.awaitingSince} + ${snapshotTimeout("awaitingInputTimeoutMs", timeouts.awaitingInputTimeoutMs)} < ${now.getTime()}`,
      ),
    )
    .returning()
    .all();

  return [...running, ...awaitingInput];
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

/** Per-outcome counts, the success rate (null until something has finished) and the awaiting-input count. */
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
