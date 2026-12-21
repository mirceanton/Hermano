import { A2aClient, A2aSendTimeoutError, isTerminalState, type A2aClientLike, type A2aTaskSnapshot } from "../a2a/client.js";
import { buildAlertMessage } from "../a2a/message.js";
import type { DelegationOutcome } from "@hermano/shared";
import type { Config } from "../config.js";
import type { DbClient } from "../db/client.js";
import type { AlertRow, DelegationRow, SettingsRow } from "../db/schema.js";
import { getProfile } from "../profiles/queries.js";
import { notifyDelegationOutcome } from "../pushover/notify.js";
import { effectiveHermesConfig } from "../settings/effective.js";
import { getSettingsRow } from "../settings/queries.js";
import { outcomeOfTask, pollTask, PollTimeoutError } from "./poll.js";
import {
  cancelRunningDelegation,
  countAlertTriggers,
  getLatestDelegation,
  markDispatchFailed,
  markDispatched,
  NoCancellableDelegationError,
  recordDelegationOutcome,
  sweepStaleDelegations,
} from "./queries.js";

/** Bounds how long the agent has to accept a message and hand back a task; an agent that blocks past this doesn't support non-blocking send. */
const SEND_ACCEPT_TIMEOUT_MS = 15_000;
/** Bounds the best-effort CancelTask request issued when a task is abandoned or cancelled. */
const CANCEL_TASK_TIMEOUT_MS = 5_000;
/** How long a rule-matched alert may sit "pending" before the sweeper gives up on it (crash-recovery net). */
const PENDING_GRACE_MS = 2 * 60_000;
/** How often the stale-delegation sweeper runs. */
const SWEEP_INTERVAL_MS = 60_000;

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Asks the agent to cancel a task, never throwing: the caller records its own outcome whatever the agent says (including "not cancelable"). */
async function cancelTaskBestEffort(client: A2aClientLike, taskId: string): Promise<void> {
  await withTimeout(client.cancelTask(taskId), CANCEL_TASK_TIMEOUT_MS, "a2a: cancel-task timed out").catch((err) => {
    console.warn(`delegate: failed to cancel task ${taskId}`, err);
  });
}

export interface DispatchOptions {
  dispatchTimeoutMs: number;
  pollIntervalMs: number;
  /** How long the agent has to return a task from the non-blocking send. Defaults to 15s. */
  acceptTimeoutMs?: number;
  /** Called once a terminal outcome is actually persisted (i.e. recordDelegationOutcome matched a row) — e.g. to fire a Pushover notification. Never awaited; errors are the caller's responsibility. */
  onOutcome?: (alert: AlertRow, outcome: DelegationOutcome, summary: string) => void;
}

/**
 * Spawns one fire-and-forget async worker per newly-pending alert: each
 * sends the alert to the agent over A2A, then polls the resulting task to
 * completion (or its own deadline) entirely on its own, persisting every
 * transition. Returns immediately — Node's equivalent of Go's
 * `go dispatchOne(alert)`.
 */
export function dispatch(db: DbClient, client: A2aClientLike, alertsToDispatch: AlertRow[], opts: DispatchOptions): void {
  for (const alert of alertsToDispatch) {
    void dispatchOne(db, client, alert, opts).catch((err) => {
      console.error(`delegate: unexpected error dispatching alert ${alert.fingerprint}`, err);
    });
  }
}

/**
 * Builds the A2aClient for wherever a delegation was routed: its recorded
 * profile's own agent card URL and token, or — when it has none — the
 * default endpoint (env override, else the Settings page, see
 * settings/effective.ts). Returns null when the delegation names a profile
 * that has since been deleted; callers must treat that as "unreachable"
 * rather than falling back to the default endpoint, which would hand the
 * alert to a different agent than the rule asked for. Timeouts and poll
 * interval are deliberately not per-profile: they stay the global settings.
 */
function clientForDelegation(
  db: DbClient,
  config: Config,
  settings: SettingsRow,
  delegation: DelegationRow | null,
): A2aClient | null {
  if (delegation?.profileId != null) {
    const profile = getProfile(db, delegation.profileId);
    if (!profile) return null;
    return new A2aClient({ agentCardUrl: profile.url ?? "", token: profile.apiKey ?? undefined });
  }
  // profileId is nulled out when its profile is deleted, but the name frozen
  // in the snapshot survives — that's how "deleted" differs from "default".
  if (delegation?.ruleSnapshot.profile) return null;

  const agent = effectiveHermesConfig(config, settings);
  return new A2aClient({ agentCardUrl: agent.baseUrl, token: agent.apiKey });
}

/**
 * The entry point route handlers actually call: resolves the current
 * effective agent config (env override, else whatever's saved on the
 * Settings page — see settings/effective.ts) fresh for this dispatch,
 * builds an A2aClient for each alert's own routing (clientForDelegation —
 * different alerts in one webhook batch can go to different agents), and
 * hands off to dispatch() above. Keeping dispatch() itself taking an
 * injectable client is what keeps it directly unit-testable with a fake
 * client, unrelated to this settings-resolution concern.
 */
export function dispatchWithEffectiveConfig(db: DbClient, config: Config, alertsToDispatch: AlertRow[]): void {
  const settings = getSettingsRow(db);
  const agent = effectiveHermesConfig(config, settings);
  const opts: DispatchOptions = {
    dispatchTimeoutMs: agent.dispatchTimeoutMs,
    pollIntervalMs: agent.pollIntervalMs,
    onOutcome: (alert, outcome, summary) => {
      void notifyDelegationOutcome(db, config, alert, outcome, summary).catch((err) => {
        console.error(`pushover: notifying delegation outcome failed for ${alert.fingerprint}`, err);
      });
    },
  };

  for (const alert of alertsToDispatch) {
    const delegation = getLatestDelegation(db, alert.id);
    const client = clientForDelegation(db, config, settings, delegation);
    if (!client) {
      markDispatchFailed(db, alert.id, `agent profile "${delegation?.ruleSnapshot.profile}" no longer exists`);
      continue;
    }
    dispatch(db, client, [alert], opts);
  }
}

/**
 * Cancels an alert's currently-running delegation: best-effort cancels the
 * underlying A2A task, then unconditionally marks the delegation cancelled
 * regardless of whether that cancel actually succeeded (the agent may be
 * unreachable, or answer that the task is not cancelable) — mirrors
 * dispatchOne's own handling of the dispatch-timeout path. The operator
 * clicking Cancel means "stop tracking/paging for this task," which a
 * failed remote cancel shouldn't get in the way of. Throws
 * NoCancellableDelegationError if the alert's latest delegation isn't
 * currently running (nothing to cancel) — callers map that to a 409.
 */
export async function cancelDelegation(db: DbClient, client: A2aClientLike | null, alertId: number): Promise<void> {
  const delegation = getLatestDelegation(db, alertId);
  if (!delegation || delegation.state !== "running" || !delegation.runId) {
    throw new NoCancellableDelegationError();
  }

  const taskId = delegation.runId;
  if (client) {
    await cancelTaskBestEffort(client, taskId);
  } else {
    // A null client means the task's agent profile has been deleted, so
    // there's nowhere left to send the cancel to — same best-effort stance as
    // a failed cancel above: the operator's Cancel still takes effect locally.
    console.warn(`delegate: agent profile for task ${taskId} no longer exists; marking it cancelled without cancelling it`);
  }

  cancelRunningDelegation(db, alertId, "cancelled by user");
}

/**
 * The entry point route handlers actually call for cancellation — builds
 * the A2aClient for the endpoint the delegation was actually dispatched to
 * (its profile, not whatever the default is today: a cancel sent to the
 * wrong agent would silently leave the real task going), and hands off to
 * cancelDelegation() above (kept separately injectable-client for direct
 * unit testing with a fake client).
 */
export function cancelDelegationWithEffectiveConfig(db: DbClient, config: Config, alertId: number): Promise<void> {
  const settings = getSettingsRow(db);
  const client = clientForDelegation(db, config, settings, getLatestDelegation(db, alertId));
  return cancelDelegation(db, client, alertId);
}

async function dispatchOne(db: DbClient, client: A2aClientLike, alert: AlertRow, opts: DispatchOptions): Promise<void> {
  if (!client.enabled()) {
    markDispatchFailed(db, alert.id, "no agent configured (HERMANO_AGENT_URL unset)");
    return;
  }

  const message = buildAlertMessage(alert, countAlertTriggers(db, alert.id));

  let sent: A2aTaskSnapshot;
  try {
    sent = await client.sendMessage(message, opts.acceptTimeoutMs ?? SEND_ACCEPT_TIMEOUT_MS);
  } catch (err) {
    console.error(`delegate: sending alert ${alert.fingerprint} to the agent failed`, err);
    markDispatchFailed(db, alert.id, err instanceof Error ? err.message : String(err));
    return;
  }

  console.info(`delegate: sent ${alert.fingerprint} to the agent (task_id=${sent.taskId || "none"}, state=${sent.state})`);
  markDispatched(db, alert.id, sent.taskId || null);

  let final = sent;
  if (!isTerminalState(sent.state)) {
    try {
      final = await pollTask(client, sent.taskId, {
        pollIntervalMs: opts.pollIntervalMs,
        deadlineAt: Date.now() + opts.dispatchTimeoutMs,
      });
    } catch (err) {
      if (err instanceof PollTimeoutError) {
        console.warn(`delegate: giving up on task ${sent.taskId} for ${alert.fingerprint} after ${opts.dispatchTimeoutMs}ms`);
        await cancelTaskBestEffort(client, sent.taskId);
        recordOrWarn(db, alert, sent.taskId, "timed_out", "gave up waiting for the agent's task to finish", opts.onOutcome);
        return;
      }
      console.error(`delegate: polling task ${sent.taskId} failed for ${alert.fingerprint}`, err);
      recordOrWarn(db, alert, sent.taskId, "failed", err instanceof Error ? err.message : String(err), opts.onOutcome);
      return;
    }
  }

  const { outcome, summary } = outcomeOfTask(final);
  console.info(`delegate: task ${sent.taskId} ended for ${alert.fingerprint} (state=${final.state}, outcome=${outcome})`);
  recordOrWarn(db, alert, sent.taskId, outcome, summary, opts.onOutcome);
}

function recordOrWarn(
  db: DbClient,
  alert: AlertRow,
  taskId: string,
  outcome: DelegationOutcome,
  summary: string,
  onOutcome: DispatchOptions["onOutcome"],
): void {
  const matched = recordDelegationOutcome(db, alert.id, outcome, summary);
  if (!matched) {
    console.warn(`delegate: no running row found to resolve for ${alert.fingerprint} (task_id=${taskId}, likely already swept or cancelled)`);
    return;
  }
  onOutcome?.(alert, outcome, summary);
}

export interface SweeperOptions {
  pendingGraceMs?: number;
  intervalMs?: number;
}

/**
 * Periodically marks delegations stuck "pending" (past pendingGrace) as dispatch_failed,
 * and delegations stuck "running" (past dispatchTimeout) as timed_out. In
 * normal operation the dispatch worker resolves its own row directly once
 * its task finishes; this only matters as a restart-recovery net if the
 * server itself crashes/restarts mid-poll. dispatchTimeoutMs is resolved
 * fresh (env override, else Settings-page value, else default) on every
 * tick, so a Settings-page change is picked up within one interval, not
 * just at boot. Returns a stop function.
 */
export function startSweeper(db: DbClient, config: Config, opts: SweeperOptions = {}): () => void {
  const pendingGraceMs = opts.pendingGraceMs ?? PENDING_GRACE_MS;
  const intervalMs = opts.intervalMs ?? SWEEP_INTERVAL_MS;

  const timer = setInterval(() => {
    const dispatchTimeoutMs = effectiveHermesConfig(config, getSettingsRow(db)).dispatchTimeoutMs;
    const { failed, timedOut } = sweepStaleDelegations(db, pendingGraceMs, dispatchTimeoutMs);
    if (failed > 0 || timedOut > 0) {
      console.info(`delegate: swept stale delegations (failed=${failed}, timed_out=${timedOut})`);
    }
  }, intervalMs);
  timer.unref();

  return () => clearInterval(timer);
}
