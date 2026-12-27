import { and, asc, count, eq, inArray, isNotNull, isNull, sql, type SQL } from "drizzle-orm";
import type { DelegationOutcome, DelegationState, RuleSnapshot } from "@hermano/shared";
import type { DbClient } from "../db/client.js";
import { alerts, delegations, type AlertRow, type AlertTriggerRow, type DelegationRow, type DelegationRuleRow, type NewDelegationRow } from "../db/schema.js";
import { ruleRunSettings } from "../rules/queries.js";
import { delegationChanged } from "../run/live.js";
import { activeRuns } from "./active-runs.js";
import { getDelegation, getLatestDelegation, manualRoute, type OutcomeReport } from "./queries.js";

/**
 * The life of a delegation, from its creation to its outcome. Nothing else changes its state:
 * callers say what happened, and what follows from it is done here.
 *
 *   pending -> running <-> awaiting_input
 *      \----------\--------------\------> finished, with the first outcome there is
 *
 * There are two kinds of functions. The record…() ones only store something and tell the watchers,
 * so they can be part of a transaction. Those that end a delegation also stop its run and pass the
 * outcome on, which can't be undone: they refuse to be called within a transaction.
 */

/** The states of a delegation whose run has started. */
const LIVE_STATES = ["running", "awaiting_input"] as const;
/** The states of a delegation that still has to get an outcome. */
export const UNFINISHED_STATES = ["pending", ...LIVE_STATES] as const;

/** The summary of a delegation cancelled because its alert resolved before the run started. */
const UNSTARTED_SUMMARY = "alert resolved before the run started";
/** The summary of one cancelled because its alert resolved while it waited for a person. */
const UNANSWERED_SUMMARY = "alert resolved before input was given";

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
    super("no delegation to cancel");
    this.name = "NoCancellableDelegationError";
  }
}

// --- Creation ---

interface NewDelegation {
  alertId: number;
  triggerId?: number;
  at: Date;
  /** What it is attributed to. */
  origin: Pick<RuleSnapshot, "id" | "name" | "matchers" | "basedOn">;
  profile: string | null;
  yolo: boolean;
  /** The rule whose message template, timeouts and limits apply. */
  settingsOf: DelegationRuleRow | null;
}

/** Creates a pending delegation. All that its run depends on is frozen onto it, so that a later edit to the rule, or to what is the default profile, doesn't change it. */
function createPending(db: Pick<DbClient, "insert">, { alertId, triggerId, at, origin, profile, yolo, settingsOf }: NewDelegation): void {
  db.insert(delegations)
    .values({
      alertId,
      triggerId,
      ruleId: origin.id,
      ruleSnapshot: { ...origin, ...(profile && { profile }), ...(yolo && { yolo: true }), ...(settingsOf && ruleRunSettings(settingsOf)) },
      state: "pending",
      delegatedAt: at,
      createdAt: at,
    })
    .run();
}

/**
 * Creates a pending delegation because a trigger of an alert matched a rule. It is meant to be part of the
 * transaction that stores the trigger; the caller starts the run after it (see dispatch). A profile that the
 * rule names is kept even if it doesn't exist: the dispatch then fails with that reason.
 */
export function delegateByRule(tx: Pick<DbClient, "insert">, trigger: AlertTriggerRow, rule: DelegationRuleRow, defaultProfile: string | null): void {
  createPending(tx, {
    alertId: trigger.alertId,
    triggerId: trigger.id,
    at: trigger.firedAt,
    origin: { id: rule.id, name: rule.name, matchers: rule.matchers },
    profile: rule.profile ?? defaultProfile,
    yolo: rule.yolo,
    settingsOf: rule,
  });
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
export function delegateManually(db: DbClient, alertId: number, opts: { yolo?: boolean; profile?: string | null; defaultProfile?: string | null } = {}): AlertRow {
  const alert = db
    .select()
    .from(alerts)
    .where(and(eq(alerts.id, alertId), isNull(alerts.resolvedAt)))
    .get();
  if (!alert) throw new AlertNotFoundError();
  const inFlight = db
    .select({ value: count() })
    .from(delegations)
    .where(and(eq(delegations.alertId, alertId), inArray(delegations.state, UNFINISHED_STATES)))
    .get()!;
  if (inFlight.value > 0) throw new DelegationInFlightError();

  const route = manualRoute(db, alert.labels, opts.defaultProfile ?? null);
  const profile = opts.profile ?? route.profile;
  const rule = profile === route.profile ? route.rule : null;
  createPending(db, { alertId, at: new Date(), origin: { name: "manual", ...(rule && { basedOn: rule.name }) }, profile, yolo: opts.yolo === true, settingsOf: rule });
  return alert;
}

// --- Its deadline ---

export interface DelegationTimeouts {
  dispatchTimeoutMs: number;
  awaitingInputTimeoutMs: number;
}

/**
 * When an unfinished delegation must be given up on: while running, dispatch time + dispatch timeout + time already
 * spent waiting; while awaiting input, when it started waiting + the awaiting-input timeout; never while it waits for a slot.
 * Its rule's timeouts, frozen in the snapshot at match time, take precedence over the given global ones.
 * One that is still pending has no deadline until its run begins to connect, which only the run knows (`connectingSince`).
 */
export function delegationDeadline(delegation: DelegationRow, globals: DelegationTimeouts, connectingSince: number | null = null): number {
  if (delegation.queuedSince) return Infinity;
  const own = delegation.ruleSnapshot;
  if (delegation.state === "awaiting_input" && delegation.awaitingSince) {
    return delegation.awaitingSince.getTime() + (own.awaitingInputTimeoutMs ?? globals.awaitingInputTimeoutMs);
  }
  const since = delegation.dispatchedAt?.getTime() ?? connectingSince;
  return since === null ? Infinity : since + (own.dispatchTimeoutMs ?? globals.dispatchTimeoutMs) + delegation.dispatchPausedMs;
}

// --- What happens to it before it ends ---

type Changes = { [K in keyof NewDelegationRow]?: NewDelegationRow[K] | SQL };

/** Changes a delegation in one of the given states, and tells its watchers. Returns it as it is then, or null, changing nothing, if it isn't in one, or `condition` doesn't hold. */
function change(db: DbClient, delegationId: number, from: readonly DelegationState[], changes: Changes, condition?: SQL): DelegationRow | null {
  const row = db
    .update(delegations)
    .set(changes)
    .where(and(eq(delegations.id, delegationId), inArray(delegations.state, from), condition))
    .returning()
    .get();
  if (row) delegationChanged(delegationId);
  return row ?? null;
}

/** The run of a pending delegation starts. Returns false if it isn't pending anymore. */
export function recordRunStarted(db: DbClient, delegationId: number): boolean {
  return change(db, delegationId, ["pending"], { state: "running", dispatchedAt: new Date() }) !== null;
}

/**
 * The run has asked a person something. From now on the dispatch timeout stops counting (see
 * recordInputGiven) and the awaiting-input timeout applies instead. Returns false if the delegation
 * wasn't running (already waiting, or finished).
 */
export function recordInputRequested(db: DbClient, delegationId: number): boolean {
  return change(db, delegationId, ["running"], { state: "awaiting_input", awaitingSince: new Date() }) !== null;
}

/**
 * Everything the run asked has been answered. It waits for a slot to continue from now on (see
 * recordSlotAcquired). The time spent waiting for the answer is added to dispatchPausedMs so the
 * dispatch timeout doesn't count it. Returns false if it wasn't waiting for an answer.
 */
export function recordInputGiven(db: DbClient, delegationId: number): boolean {
  const now = Date.now();
  return (
    change(db, delegationId, ["awaiting_input"], {
      state: "running",
      awaitingSince: null,
      queuedSince: new Date(now),
      dispatchPausedMs: sql`${delegations.dispatchPausedMs} + ${now} - coalesce(${delegations.awaitingSince}, ${now})`,
    }) !== null
  );
}

/** The delegation waits for a slot from now on, unless it does already: across a restart, it is still the same wait. */
export function recordQueued(db: DbClient, delegationId: number): void {
  change(db, delegationId, ["pending", "running"], { queuedSince: new Date() }, isNull(delegations.queuedSince));
}

/** The delegation has the slot it was waiting for, if it was. For a run that had started already, the wait is added to dispatchPausedMs: the dispatch timeout doesn't count it. */
export function recordSlotAcquired(db: DbClient, delegationId: number): void {
  change(
    db,
    delegationId,
    UNFINISHED_STATES,
    {
      queuedSince: null,
      dispatchPausedMs: sql`${delegations.dispatchPausedMs} + case when ${delegations.dispatchedAt} is null then 0 else ${Date.now()} - ${delegations.queuedSince} end`,
    },
    isNotNull(delegations.queuedSince),
  );
}

/** Somebody turned yolo mode on for the rest of the run. Returns false if the delegation isn't running or waiting for input (or doesn't exist). */
export function recordYoloEnabled(db: DbClient, delegationId: number, by: string): boolean {
  return change(db, delegationId, LIVE_STATES, { yoloBy: by }) !== null;
}

// --- How it ends ---

/** Finishes a delegation in one of the given states. Returns null, storing nothing, if it isn't in one: something else has finished it first. */
function finish(db: DbClient, delegationId: number, from: readonly DelegationState[], outcome: DelegationOutcome, summary: string, details: Changes = {}): DelegationRow | null {
  return change(db, delegationId, from, { state: "finished", outcome, summary, ...details, completedAt: new Date() });
}

/**
 * The agent reported an outcome, which finishes the delegation. Returns false, storing nothing, if it had
 * ended already. This is stored along with the call it was reported in, so what else follows has to wait
 * until the run is over, which comes next: see runEnded.
 */
export function recordReport(db: DbClient, delegationId: number, { outcome, summary, rootCause, actionsTaken, followUp }: OutcomeReport): boolean {
  return (
    finish(db, delegationId, LIVE_STATES, outcome, summary, {
      rootCause: rootCause ?? null,
      actionsTaken: actionsTaken?.length ? actionsTaken : null,
      followUp: followUp ?? null,
    }) !== null
  );
}

/** Told about every outcome, once it is stored. */
export type OnOutcome = (alert: AlertRow, ended: DelegationRow) => void;

/** Does what follows once a delegation has been finished: stops its run, if there is one, and passes the outcome on. */
function afterEnd(db: DbClient, ended: DelegationRow, onOutcome: OnOutcome): void {
  // The caller could still roll it back. Throwing makes sure of that.
  if (db.$client.inTransaction) throw new Error("a delegation can't be ended within a transaction");
  activeRuns.get(ended.id)?.controller.abort(new Error("the delegation has ended"));
  const alert = db.select().from(alerts).where(eq(alerts.id, ended.alertId)).get()!;
  console.info(`delegate: delegation ${ended.id} of ${alert.fingerprint} ended (outcome=${ended.outcome})`);
  onOutcome(alert, ended);
}

/** Ends a delegation in one of the given states, with an outcome of Hermano's own. Returns false, doing nothing, if it isn't in one. */
function end(db: DbClient, delegationId: number, from: readonly DelegationState[], outcome: DelegationOutcome, summary: string, onOutcome: OnOutcome): boolean {
  const ended = finish(db, delegationId, from, outcome, summary);
  if (ended) afterEnd(db, ended, onOutcome);
  return ended !== null;
}

/** Why a run is over. A reported outcome has been stored already (see recordReport). `problem` is what was holding up a run that ran out of time. */
export type RunEnding = { type: "reported" } | { type: "unreported" | "limit_exceeded" | "failed"; summary: string } | { type: "timed_out"; problem: string | null };

/** The run is over by itself, or couldn't even start. Does nothing if something else had ended the delegation before. */
export function runEnded(db: DbClient, delegationId: number, ending: RunEnding, onOutcome: OnOutcome): void {
  const delegation = getDelegation(db, delegationId);
  if (!delegation) return;
  if (ending.type === "reported") return afterEnd(db, delegation, onOutcome);

  const { state } = delegation;
  let summary: string;
  if (ending.type !== "timed_out") summary = ending.summary;
  else if (state === "awaiting_input") summary = "gave up waiting for input: no reply was given in time";
  else {
    summary = state === "pending" ? "gave up connecting to the MCP servers: the dispatch timeout passed" : "gave up waiting for the agent to finish";
    if (ending.problem) summary += `. Last problem: ${ending.problem}`;
  }
  if (state === "pending") end(db, delegationId, ["pending"], "dispatch_failed", summary, onOutcome);
  else end(db, delegationId, LIVE_STATES, ending.type, summary, onOutcome);
}

/** A person cancels an alert's delegation, whatever it is doing. Throws NoCancellableDelegationError if the latest one has finished or there is none. */
export function cancelByUser(db: DbClient, alertId: number, onOutcome: OnOutcome): void {
  const delegation = getLatestDelegation(db, alertId);
  if (!delegation || !end(db, delegation.id, UNFINISHED_STATES, "cancelled", "cancelled by user", onOutcome)) throw new NoCancellableDelegationError();
}

/**
 * An alert has just resolved. That cancels its delegation if it was waiting for input: with
 * the alert gone there's nothing left to act on, so the answer is moot. The same goes for one
 * whose run hasn't started, most likely because it is queued. One that is still running
 * is left alone — the agent keeps working on a resolved alert. That includes a run
 * that waits for a slot after an answer: a person has just told it to go on.
 */
export function alertResolved(db: DbClient, alertId: number, onOutcome: OnOutcome): void {
  const delegation = getLatestDelegation(db, alertId);
  if (delegation) cancelWaiting(db, delegation, onOutcome);
}

/**
 * Makes up for alertResolved(), for a delegation whose alert resolved while Hermano was stopping or down.
 * A run that only asked after its alert resolved keeps waiting. Returns whether it cancelled the delegation.
 */
export function cancelIfResolvedMeanwhile(db: DbClient, alert: AlertRow, delegation: DelegationRow, onOutcome: OnOutcome): boolean {
  if (!alert.resolvedAt || (delegation.awaitingSince && alert.resolvedAt < delegation.awaitingSince)) return false;
  return cancelWaiting(db, delegation, onOutcome);
}

function cancelWaiting(db: DbClient, { id, state }: DelegationRow, onOutcome: OnOutcome): boolean {
  if (state !== "pending" && state !== "awaiting_input") return false;
  return end(db, id, [state], "cancelled", state === "pending" ? UNSTARTED_SUMMARY : UNANSWERED_SUMMARY, onOutcome);
}

/** Ends every delegation whose run is past its deadline as timed_out, given the current global timeouts. */
export function endOverdue(db: DbClient, timeouts: DelegationTimeouts, onOutcome: OnOutcome): void {
  const live = db.select().from(delegations).where(inArray(delegations.state, LIVE_STATES)).orderBy(asc(delegations.id)).all();
  for (const delegation of live) {
    if (delegationDeadline(delegation, timeouts) >= Date.now()) continue;
    end(db, delegation.id, [delegation.state], "timed_out", delegation.state === "running" ? "gave up waiting for the agent to finish" : "gave up waiting for input", onOutcome);
  }
}
