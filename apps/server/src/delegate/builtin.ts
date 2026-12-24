import { EventEmitter, once } from "node:events";
import type { DelegationOutcome, HitlDecision } from "@hermano/shared";
import { InvalidDecisionError } from "../a2a/hitl.js";
import type { DbClient } from "../db/client.js";
import type { AlertRow, DelegationRow } from "../db/schema.js";
import type { ProfileConfig, ProfilesConfig } from "../profiles/config.js";
import type { OutcomeDetails } from "../pushover/notify.js";
import { LlmClient } from "../run/llm.js";
import { runLoop, type RunEnd } from "../run/loop.js";
import { buildSystemPrompt } from "../run/prompt.js";
import { pendingApprovals, saveDecisions, startRun } from "../run/store.js";
import { RunTools } from "../run/tools.js";
import {
  delegationDeadline,
  DelegationNotFoundError,
  DelegationNotRunningError,
  delegationTimeouts,
  enableYolo,
  getDelegation,
  markDispatchFailed,
  NoPendingRequestError,
  NotAwaitingInputError,
  recordDelegationOutcome,
  type DelegationTimeouts,
} from "./queries.js";

/** The longest delay a timer can have. */
const MAX_TIMER_MS = 2 ** 31 - 1;

class RunTimeoutError extends Error {}

interface ActiveRun {
  /** Stops the run. */
  controller: AbortController;
  /** Emits "answered" when a person has answered what the run is waiting for. The answer itself is in the database. */
  events: EventEmitter;
}

/** The runs in progress, including those waiting for a person, by delegation ID. */
const activeRuns = new Map<number, ActiveRun>();

/** Stops the run of a delegation that has been finished by something else (cancelled, swept). Does nothing if there is none. */
export function stopRun(delegationId: number): void {
  activeRuns.get(delegationId)?.controller.abort(new Error("the delegation has ended"));
}

/**
 * Decides the tool calls the run is waiting on, which must all be decided at
 * once, and lets it continue. Throws DelegationNotFoundError,
 * NotAwaitingInputError (also when someone else answered first),
 * NoPendingRequestError, and InvalidDecisionError when the decision doesn't match
 * the pending calls. Checking and storing it happen without giving way to
 * anything else, so only one answer to a request can win.
 */
export function submitRunDecision(db: DbClient, delegationId: number, decision: HitlDecision, author: string): void {
  const delegation = getDelegation(db, delegationId);
  if (!delegation) throw new DelegationNotFoundError();
  if (delegation.state !== "awaiting_input") throw new NotAwaitingInputError();
  const calls = pendingApprovals(db, delegationId);
  if (calls.length === 0) throw new NoPendingRequestError();
  if (decision.type !== "tool_approval") throw new InvalidDecisionError("the decision doesn't match what the agent asked");
  saveDecisions(db, delegationId, calls, decision.decisions, author);
  activeRuns.get(delegationId)?.events.emit("answered");
}

/**
 * "Approve all remaining": turns yolo on for the rest of the run and approves
 * the calls it is waiting on, all in the name of `author`. Throws
 * DelegationNotFoundError, or DelegationNotRunningError for a delegation that isn't running or waiting.
 */
export function approveAllRemainingCalls(db: DbClient, delegationId: number, author: string): void {
  if (!getDelegation(db, delegationId)) throw new DelegationNotFoundError();
  db.transaction(() => {
    if (!enableYolo(db, delegationId, author)) throw new DelegationNotRunningError();
    const calls = pendingApprovals(db, delegationId);
    if (calls.length > 0) {
      saveDecisions(db, delegationId, calls, calls.map((call) => ({ id: String(call.id), approved: true })), author);
    }
  });
  activeRuns.get(delegationId)?.events.emit("answered");
}

export interface BuiltinRunOptions {
  /** The first message to the model: the rendered message template. */
  prompt: string;
  timeouts: DelegationTimeouts;
  onOutcome?: ((alert: AlertRow, outcome: DelegationOutcome, summary: string, details?: OutcomeDetails) => void) | undefined;
  /** Called when the run starts waiting for a person, with what it asks them. */
  onAwaitingInput?: ((alert: AlertRow, delegationId: number, question: string) => void) | undefined;
}

/** Why a delegation to a profile can't start. */
function missingProfileReason(name: string): string {
  return `profile "${name}" doesn't exist in the config file`;
}

/**
 * Handles a pending delegation with the built-in agent loop, from connecting
 * to the profile's MCP servers to the outcome. Whatever
 * goes wrong becomes the delegation's outcome, unless the delegation was ended meanwhile.
 */
export async function runDelegation(db: DbClient, config: ProfilesConfig | null, alert: AlertRow, delegation: DelegationRow, opts: BuiltinRunOptions): Promise<void> {
  const profileName = delegation.ruleSnapshot.profile ?? "";
  const profile = config?.profiles.get(profileName);
  const dispatchFailed = (reason: string) => {
    if (markDispatchFailed(db, alert.id, reason, delegation.id)) opts.onOutcome?.(alert, "dispatch_failed", reason);
  };
  if (!config || !profile) return dispatchFailed(missingProfileReason(profileName));

  const controller = new AbortController();
  const { signal } = controller;
  const active: ActiveRun = { controller, events: new EventEmitter() };
  activeRuns.set(delegation.id, active);
  // While connecting, the dispatch timeout counts from here; once the run has started, from then (see delegationDeadline).
  const connectingSince = Date.now();
  const deadline = abortAtDeadline(controller, () => {
    const current = getDelegation(db, delegation.id) ?? delegation;
    return current.dispatchedAt ? delegationDeadline(current, opts.timeouts) : connectingSince + delegationTimeouts(current, opts.timeouts).dispatchTimeoutMs;
  });
  try {
    let end = await runUntilItStops(db, config, profile, alert, delegation.id, signal, opts);
    while (end?.type === "awaiting_input") {
      opts.onAwaitingInput?.(alert, delegation.id, end.question);
      deadline.recheck();
      await untilAnswered(db, delegation.id, active);
      deadline.recheck();
      end = await runUntilItStops(db, config, profile, alert, delegation.id, signal, opts);
    }
    if (end) finish(db, alert, delegation.id, end, opts);
  } catch (err) {
    const current = getDelegation(db, delegation.id);
    const started = current?.dispatchedAt != null;
    if (signal.aborted) {
      // Anything but the deadline means that the delegation has already been finished.
      if (!(signal.reason instanceof RunTimeoutError)) return;
      if (!started) dispatchFailed("gave up connecting to the MCP servers: the dispatch timeout passed");
      else if (current.state === "awaiting_input") record(db, alert, delegation.id, "timed_out", "gave up waiting for input: no reply was given in time", opts);
      else record(db, alert, delegation.id, "timed_out", "gave up waiting for the agent to finish", opts);
      return;
    }
    const reason = describe(err, config);
    console.error(`delegate: running alert ${alert.fingerprint} with profile ${profileName} failed: ${reason}`);
    if (started) record(db, alert, delegation.id, "failed", reason, opts);
    else dispatchFailed(reason);
  } finally {
    deadline.stop();
    if (activeRuns.get(delegation.id) === active) activeRuns.delete(delegation.id);
  }
}

/**
 * Runs the loop from what is stored, starting the run if it hasn't been, until
 * it ends or has to wait for a person. The MCP servers are only connected
 * meanwhile: a wait can take hours, which few sessions survive. Returns null if the delegation can't be started anymore.
 */
async function runUntilItStops(
  db: DbClient,
  config: ProfilesConfig,
  profile: ProfileConfig,
  alert: AlertRow,
  delegationId: number,
  signal: AbortSignal,
  opts: BuiltinRunOptions,
): Promise<RunEnd | null> {
  const tools = await RunTools.connect(config, profile, signal);
  try {
    if (getDelegation(db, delegationId)?.dispatchedAt == null) {
      if (!startRun(db, delegationId, { systemPrompt: buildSystemPrompt(profile.systemPrompt), model: profile.model, prompt: opts.prompt })) return null;
      console.info(`delegate: running ${alert.fingerprint} with profile ${profile.name}`);
    }
    const llm = new LlmClient(config.llms.get(profile.llm)!, config.redact);
    return await runLoop({ db, delegationId, llm, tools, signal });
  } finally {
    void tools.close();
  }
}

/** Resolves once the delegation isn't waiting for a person anymore, or rejects when its run is stopped. */
async function untilAnswered(db: DbClient, delegationId: number, { controller: { signal }, events }: ActiveRun): Promise<void> {
  while (getDelegation(db, delegationId)?.state === "awaiting_input") await once(events, "answered", { signal });
}

function finish(db: DbClient, alert: AlertRow, delegationId: number, end: Exclude<RunEnd, { type: "awaiting_input" }>, opts: BuiltinRunOptions): void {
  if (end.type === "unreported") {
    record(db, alert, delegationId, "unreported", end.summary, opts);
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
