import type { DelegationOutcome } from "@hermano/shared";
import type { DbClient } from "../db/client.js";
import type { AlertRow, DelegationRow } from "../db/schema.js";
import type { ProfileConfig, ProfilesConfig } from "../profiles/config.js";
import type { OutcomeDetails } from "../pushover/notify.js";
import { LlmClient } from "../run/llm.js";
import { runLoop } from "../run/loop.js";
import { buildSystemPrompt } from "../run/prompt.js";
import { startRun } from "../run/store.js";
import { RunTools } from "../run/tools.js";
import { delegationDeadline, delegationTimeouts, getDelegation, markDispatchFailed, recordDelegationOutcome, type DelegationTimeouts } from "./queries.js";

/** The longest delay a timer can have. */
const MAX_TIMER_MS = 2 ** 31 - 1;

class RunTimeoutError extends Error {}

/** What stops each run in progress, by delegation ID. */
const activeRuns = new Map<number, AbortController>();

/** Stops the run of a delegation that has been finished by something else (cancelled, swept). Does nothing if there is none. */
export function stopRun(delegationId: number): void {
  activeRuns.get(delegationId)?.abort(new Error("the delegation has ended"));
}

export interface BuiltinRunOptions {
  /** The first message to the model: the rendered message template. */
  prompt: string;
  timeouts: DelegationTimeouts;
  onOutcome?: ((alert: AlertRow, outcome: DelegationOutcome, summary: string, details?: OutcomeDetails) => void) | undefined;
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
  activeRuns.set(delegation.id, controller);
  // While connecting, the dispatch timeout counts from here; once the run has started, from then (see delegationDeadline).
  const connectingSince = Date.now();
  const stopTimer = abortAtDeadline(controller, () => {
    const current = getDelegation(db, delegation.id) ?? delegation;
    return current.dispatchedAt ? delegationDeadline(current, opts.timeouts) : connectingSince + delegationTimeouts(current, opts.timeouts).dispatchTimeoutMs;
  });
  let tools: RunTools | undefined;
  try {
    tools = await RunTools.connect(config, profile, signal);
    await run(db, config, profile, tools, alert, delegation.id, signal, opts);
  } catch (err) {
    if (signal.aborted) {
      // Anything but the deadline means that the delegation has already been finished.
      if (!(signal.reason instanceof RunTimeoutError)) return;
      if (tools) record(db, alert, delegation.id, "timed_out", "gave up waiting for the agent to finish", opts);
      else dispatchFailed("gave up connecting to the MCP servers: the dispatch timeout passed");
      return;
    }
    const reason = describe(err, config);
    console.error(`delegate: running alert ${alert.fingerprint} with profile ${profileName} failed: ${reason}`);
    if (tools) record(db, alert, delegation.id, "failed", reason, opts);
    else dispatchFailed(reason);
  } finally {
    stopTimer();
    if (activeRuns.get(delegation.id) === controller) activeRuns.delete(delegation.id);
    void tools?.close();
  }
}

async function run(
  db: DbClient,
  config: ProfilesConfig,
  profile: ProfileConfig,
  tools: RunTools,
  alert: AlertRow,
  delegationId: number,
  signal: AbortSignal,
  opts: BuiltinRunOptions,
): Promise<void> {
  if (!startRun(db, delegationId, { systemPrompt: buildSystemPrompt(profile.systemPrompt), model: profile.model, prompt: opts.prompt })) return;
  console.info(`delegate: running ${alert.fingerprint} with profile ${profile.name}`);

  const llm = new LlmClient(config.llms.get(profile.llm)!, config.redact);
  const end = await runLoop({ db, delegationId, llm, tools, signal });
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

/** Aborts a run once its deadline has passed. The deadline is asked for again whenever the timer fires, since it can move. Returns a function that stops the timer. */
function abortAtDeadline(controller: AbortController, deadlineAt: () => number): () => void {
  let timer: NodeJS.Timeout;
  const check = () => {
    const remaining = deadlineAt() - Date.now();
    if (remaining <= 0) controller.abort(new RunTimeoutError());
    else timer = setTimeout(check, Math.min(remaining, MAX_TIMER_MS));
  };
  check();
  return () => clearTimeout(timer);
}

function describe(err: unknown, config: ProfilesConfig): string {
  return config.redact(err instanceof Error ? err.message : String(err));
}
