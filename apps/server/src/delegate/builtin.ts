import { EventEmitter, once } from "node:events";
import type { DelegationOutcome, HitlDecision } from "@hermano/shared";
import { InvalidDecisionError } from "../a2a/hitl.js";
import type { ParallelRunLimits, RunLimits } from "../config.js";
import type { DbClient } from "../db/client.js";
import type { AlertRow, DelegationRow } from "../db/schema.js";
import type { ProfileConfig, ProfilesConfig } from "../profiles/config.js";
import type { OutcomeDetails } from "../pushover/notify.js";
import { MAX_TIMER_MS } from "../lib/backoff.js";
import { LlmClient } from "../run/llm.js";
import { runLoop, RunTakenOverError, type RunEnd } from "../run/loop.js";
import { buildSystemPrompt } from "../run/prompt.js";
import { callsAwaitingInput, isQuestion } from "../run/requests.js";
import { OUTAGE_NOTE_AFTER_MS } from "../run/retry.js";
import { getUnreachableServers, saveAnswers, saveDecisions, saveServerStatus, startRun } from "../run/store.js";
import { describeUnreachable, RunTools } from "../run/tools.js";
import {
  delegationDeadline,
  DelegationNotFoundError,
  DelegationNotRunningError,
  delegationLimits,
  delegationTimeouts,
  enableYolo,
  getDelegation,
  markDispatchFailed,
  NoPendingRequestError,
  NotAwaitingInputError,
  recordDelegationOutcome,
  type DelegationTimeouts,
} from "./queries.js";
import { acquireSlot } from "./slots.js";

class RunTimeoutError extends Error {}

/** Why runs stop when Hermano does. They have not ended: the next start resumes them. */
class ShutdownError extends Error {}

interface ActiveRun {
  /** Stops the run. */
  controller: AbortController;
  /**
   * Emits "answered" when a person has answered something the run is waiting for (the answer itself
   * is in the database), and "stopped" once the run does nothing anymore.
   */
  events: EventEmitter;
}

/** The runs in progress, including those waiting for a person or a slot, by delegation ID. */
const activeRuns = new Map<number, ActiveRun>();

/** Stops the run of a delegation that has been finished by something else (cancelled, swept). Does nothing if there is none. */
export function stopRun(delegationId: number): void {
  activeRuns.get(delegationId)?.controller.abort(new Error("the delegation has ended"));
}

/** The databases of apps that are shutting down, on which no run may start anymore. */
const suspended = new WeakSet<DbClient>();

/**
 * Stops every run for a shutdown of Hermano, without an outcome, and resolves
 * once they have stopped. Each is left as it was last saved, to be resumed by the next start,
 * and so is any delegation dispatched from now on.
 */
export async function suspendRuns(db: DbClient): Promise<void> {
  suspended.add(db);
  const runs = [...activeRuns.values()];
  const stopped = runs.map(({ events }) => once(events, "stopped"));
  for (const { controller } of runs) controller.abort(new ShutdownError("Hermano is shutting down"));
  await Promise.all(stopped);
}

/**
 * Answers one of the requests the run is waiting on: a question, or the tool
 * calls to approve, which must all be decided at once. The run continues once
 * nothing else is open. Throws DelegationNotFoundError, NotAwaitingInputError or
 * NoPendingRequestError (also when someone else answered first), and
 * InvalidDecisionError when the decision doesn't match the request.
 * Checking and storing it happen without giving way to anything else, so only
 * one answer to a request can win.
 */
export function submitRunDecision(db: DbClient, delegationId: number, decision: HitlDecision, author: string): void {
  const delegation = getDelegation(db, delegationId);
  if (!delegation) throw new DelegationNotFoundError();
  if (delegation.state !== "awaiting_input") throw new NotAwaitingInputError();
  const calls = callsAwaitingInput(db, delegationId);
  if (decision.type === "tool_approval") {
    const approvals = calls.filter((call) => !isQuestion(call));
    if (approvals.length === 0) throw new NoPendingRequestError();
    saveDecisions(db, delegationId, approvals, decision.decisions, author);
  } else if (decision.type === "ask_user") {
    // Without its ID, an answer could end up with a question asked since.
    if (!decision.id) throw new InvalidDecisionError("the answer doesn't say which question it is for");
    const question = calls.find((call) => isQuestion(call) && String(call.id) === decision.id);
    if (!question) throw new NoPendingRequestError();
    saveAnswers(db, delegationId, question, decision.answers, author);
  } else {
    throw new InvalidDecisionError("the decision doesn't match what the agent asked");
  }
  activeRuns.get(delegationId)?.events.emit("answered");
}

/**
 * "Approve all remaining": turns yolo on for the rest of the run and approves
 * the calls it is waiting on, all in the name of `author`. Its questions stay open. Throws
 * DelegationNotFoundError, or DelegationNotRunningError for a delegation that isn't running or waiting.
 */
export function approveAllRemainingCalls(db: DbClient, delegationId: number, author: string): void {
  if (!getDelegation(db, delegationId)) throw new DelegationNotFoundError();
  db.transaction(() => {
    if (!enableYolo(db, delegationId, author)) throw new DelegationNotRunningError();
    const calls = callsAwaitingInput(db, delegationId).filter((call) => !isQuestion(call));
    if (calls.length > 0) {
      saveDecisions(db, delegationId, calls, calls.map((call) => ({ id: String(call.id), approved: true })), author);
    }
  });
  activeRuns.get(delegationId)?.events.emit("answered");
}

export interface BuiltinRunOptions {
  /** Renders the first message to the model from the message template. */
  renderPrompt: () => string;
  /** Whether Hermano was restarted since the delegation was made. */
  resumed?: boolean;
  /** The current global timeouts, which the delegation's own win over. Asked for whenever its deadline is checked, as they can change meanwhile. */
  timeouts: () => DelegationTimeouts;
  /** The default limits, which the delegation's own win over. */
  limits: RunLimits;
  parallelRuns: ParallelRunLimits;
  onOutcome?: ((alert: AlertRow, outcome: DelegationOutcome, summary: string, details?: OutcomeDetails) => void) | undefined;
  /** Called when the run starts waiting for a person, with what it asks them. */
  onAwaitingInput?: ((alert: AlertRow, delegationId: number, question: string) => void) | undefined;
}

/** Why a delegation to a profile can't start, or be resumed. */
function missingProfileReason(name: string): string {
  return `profile "${name}" doesn't exist in the config file`;
}

/**
 * Handles a delegation with the built-in agent loop, from waiting for a slot and connecting to the
 * profile's MCP servers to the outcome. The slot is held whenever the run does something, or tries to reach
 * what it needs, but not while it waits for a person. One that isn't pending is resumed after
 * a restart: it continues, or keeps waiting for a person, from what is stored, with
 * the deadline it already had. Whatever goes wrong becomes the delegation's
 * outcome, unless the delegation was ended meanwhile or Hermano is shutting down.
 */
export async function runDelegation(db: DbClient, config: ProfilesConfig | null, alert: AlertRow, delegation: DelegationRow, opts: BuiltinRunOptions): Promise<void> {
  if (suspended.has(db)) return;
  const profileName = delegation.ruleSnapshot.profile ?? "";
  const profile = config?.profiles.get(profileName);
  const dispatchFailed = (reason: string) => {
    if (markDispatchFailed(db, alert.id, reason, delegation.id)) opts.onOutcome?.(alert, "dispatch_failed", reason);
  };
  if (!config || !profile) {
    const reason = missingProfileReason(profileName);
    return delegation.state === "pending" ? dispatchFailed(reason) : record(db, alert, delegation.id, "failed", reason, opts);
  }

  const controller = new AbortController();
  const { signal } = controller;
  const active: ActiveRun = { controller, events: new EventEmitter() };
  activeRuns.set(delegation.id, active);
  // While connecting, the dispatch timeout counts from here; once the run has started, from then (see delegationDeadline).
  let connectingSince: number | null = null;
  const deadline = abortAtDeadline(controller, () => {
    const current = getDelegation(db, delegation.id) ?? delegation;
    if (current.dispatchedAt) return delegationDeadline(current, opts.timeouts());
    return connectingSince === null ? Infinity : connectingSince + delegationTimeouts(current, opts.timeouts()).dispatchTimeoutMs;
  });
  // What is holding the run up, which explains why it ran out of time.
  let problem: string | null = null;
  const onProblem = (current: string | null) => void (problem = current);
  try {
    for (;;) {
      // Comes first because a resumed run may be waiting already, which was notified when it started to.
      await untilAnswered(db, delegation.id, active);
      const releaseSlot = await acquireSlot(db, delegation, opts.parallelRuns, signal);
      let end: RunEnd | null;
      try {
        connectingSince ??= Date.now();
        deadline.recheck();
        end = await runUntilItStops(db, config, profile, alert, delegation, signal, onProblem, opts);
      } finally {
        releaseSlot();
      }
      if (end?.type !== "awaiting_input") {
        if (end) finish(db, alert, delegation.id, end, opts);
        return;
      }
      opts.onAwaitingInput?.(alert, delegation.id, end.question);
      deadline.recheck();
    }
  } catch (err) {
    const current = getDelegation(db, delegation.id);
    const started = current?.dispatchedAt != null;
    if (signal.aborted) {
      // Anything but the deadline means that the delegation has already been finished, or is to be resumed by the next start.
      if (!(signal.reason instanceof RunTimeoutError)) return;
      const lastProblem = problem ? `. Last problem: ${problem}` : "";
      if (!started) dispatchFailed(`gave up connecting to the MCP servers: the dispatch timeout passed${lastProblem}`);
      else if (current.state === "awaiting_input") record(db, alert, delegation.id, "timed_out", "gave up waiting for input: no reply was given in time", opts);
      else record(db, alert, delegation.id, "timed_out", `gave up waiting for the agent to finish${lastProblem}`, opts);
      return;
    }
    const reason = describe(err, config);
    if (err instanceof RunTakenOverError) {
      console.error(`delegate: stopped running alert ${alert.fingerprint}: ${reason}. Only one instance of Hermano may use a database`);
      return;
    }
    console.error(`delegate: running alert ${alert.fingerprint} with profile ${profileName} failed: ${reason}`);
    if (started) record(db, alert, delegation.id, "failed", reason, opts);
    else dispatchFailed(reason);
  } finally {
    deadline.stop();
    if (activeRuns.get(delegation.id) === active) activeRuns.delete(delegation.id);
    active.events.emit("stopped");
  }
}

/**
 * Runs the loop from what is stored, starting the run if it hasn't been, until
 * it ends or has to wait for a person. The MCP servers are only connected
 * meanwhile: a wait can take hours, which few sessions survive. If none is reachable, a
 * fresh start fails, whereas a run that continues keeps trying until it times out: what it has
 * done so far, or a person's answer, shouldn't be lost because the servers aren't back yet. Returns null if the delegation can't be started anymore.
 */
async function runUntilItStops(
  db: DbClient,
  config: ProfilesConfig,
  profile: ProfileConfig,
  alert: AlertRow,
  delegation: DelegationRow,
  signal: AbortSignal,
  onProblem: (problem: string | null) => void,
  opts: BuiltinRunOptions,
): Promise<RunEnd | null> {
  const delegationId = delegation.id;
  const started = getDelegation(db, delegationId)?.dispatchedAt != null;
  const tools = await RunTools.connect(config, profile, signal, {
    patient: started || !!opts.resumed,
    missing: getUnreachableServers(db, delegationId),
    onWaiting: (servers, waitedMs) => {
      onProblem(describeUnreachable(servers));
      if (started && waitedMs >= OUTAGE_NOTE_AFTER_MS) saveServerStatus(db, delegationId, servers);
    },
  });
  onProblem(null);
  try {
    if (!started) {
      if (!startRun(db, delegationId, { systemPrompt: buildSystemPrompt(profile.systemPrompt), model: profile.model, contextLimit: profile.contextLimit, prompt: opts.renderPrompt() })) return null;
      console.info(`delegate: running ${alert.fingerprint} with profile ${profile.name}`);
    }
    const llm = new LlmClient(config.llms.get(profile.llm)!, config.redact);
    return await runLoop({ db, delegationId, llm, tools, limits: delegationLimits(delegation, opts.limits), onProblem, signal });
  } finally {
    const closed = tools.close();
    // The process is about to end, and the servers should still be told that the call in progress and the session are over.
    if (signal.reason instanceof ShutdownError) await closed;
  }
}

/** Resolves once the delegation isn't waiting for a person anymore, or rejects when its run is stopped. */
async function untilAnswered(db: DbClient, delegationId: number, { controller: { signal }, events }: ActiveRun): Promise<void> {
  while (getDelegation(db, delegationId)?.state === "awaiting_input") await once(events, "answered", { signal });
}

function finish(db: DbClient, alert: AlertRow, delegationId: number, end: Exclude<RunEnd, { type: "awaiting_input" }>, opts: BuiltinRunOptions): void {
  if (end.type !== "reported") {
    record(db, alert, delegationId, end.type, end.summary, opts);
    return;
  }
  const { outcome, summary, ...details } = end.report;
  console.info(`delegate: the run for ${alert.fingerprint} ended (outcome=${outcome})`);
  opts.onOutcome?.(alert, outcome, summary, details);
}

/** Records Hermano's own outcome for a run, unless the delegation has ended already. */
function record(db: DbClient, alert: AlertRow, delegationId: number, outcome: DelegationOutcome, summary: string, opts: BuiltinRunOptions): void {
  if (!recordDelegationOutcome(db, alert.id, outcome, summary, delegationId)) return;
  console.info(`delegate: the run for ${alert.fingerprint} ended (outcome=${outcome})`);
  opts.onOutcome?.(alert, outcome, summary);
}

/** Aborts a run once its deadline has passed. The deadline is asked for again whenever the timer fires, since it can move; `recheck` must be called when it may have become earlier. */
function abortAtDeadline(controller: AbortController, deadlineAt: () => number): { recheck: () => void; stop: () => void } {
  let timer: NodeJS.Timeout | undefined;
  const check = () => {
    clearTimeout(timer);
    const remaining = deadlineAt() - Date.now();
    if (remaining <= 0) controller.abort(new RunTimeoutError());
    else timer = setTimeout(check, Math.min(remaining, MAX_TIMER_MS));
  };
  check();
  return { recheck: check, stop: () => clearTimeout(timer) };
}

function describe(err: unknown, config: ProfilesConfig): string {
  return config.redact(err instanceof Error ? err.message : String(err));
}
