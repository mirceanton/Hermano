import { TaskNotFoundError } from "@a2a-js/sdk/errors";
import { and, eq, isNotNull } from "drizzle-orm";
import { A2aClient, isTerminalState, type A2aClientLike, type A2aTaskSnapshot } from "../a2a/client.js";
import { withReportFooter } from "../a2a/message.js";
import { effectiveMessageTemplate, renderMessageTemplate, templateVariables } from "../a2a/template.js";
import type { DelegationOutcome } from "@hermano/shared";
import type { Config } from "../config.js";
import type { DbClient } from "../db/client.js";
import { alerts, delegations, type AgentRow, type AlertRow, type DelegationRow } from "../db/schema.js";
import { getAgent } from "../agents/queries.js";
import { getRule } from "../rules/queries.js";
import { notifyDelegationOutcome } from "../pushover/notify.js";
import { effectiveDispatchConfig, effectivePublicUrl } from "../settings/effective.js";
import { getSettingsRow } from "../settings/queries.js";
import { storeTaskHistory } from "./conversation.js";
import { outcomeOfTask, pollTask, PollTimeoutError } from "./poll.js";
import {
  cancelRunningDelegation,
  countAlertTriggers,
  finishReportedDelegation,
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
  /** The dashboard's externally-reachable origin, for the `dashboardUrl` template variable. */
  publicUrl?: string;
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

/** The A2aClient for an agent, authenticating the way the agent is configured. */
function clientForAgent(agent: AgentRow): A2aClient {
  const headers =
    agent.authType === "bearer" && agent.bearerToken
      ? { Authorization: `Bearer ${agent.bearerToken}` }
      : agent.authType === "headers"
        ? (agent.headers ?? {})
        : {};
  return new A2aClient({ agentCardUrl: agent.cardUrl, headers });
}

/** Why a delegation has no agent to talk to, for the dispatch_failed summary. */
function noAgentReason(delegation: DelegationRow | null): string {
  // agentId is nulled out when its agent is deleted, but the name frozen in
  // the snapshot survives — that's how "deleted" differs from "no default".
  const name = delegation?.ruleSnapshot.agent;
  return name ? `agent "${name}" no longer exists` : "no default agent configured";
}

/**
 * Builds the A2aClient for the agent a delegation was routed to when it was
 * created. Returns null when it has none: callers must treat that as
 * "unreachable" rather than falling back to whatever the default is now,
 * which would hand the alert to a different agent than the one it was
 * routed to. Timeouts and poll interval are deliberately not per-agent:
 * they stay the global settings.
 */
function clientForDelegation(db: DbClient, delegation: DelegationRow | null): A2aClient | null {
  if (delegation?.agentId == null) return null;
  const agent = getAgent(db, delegation.agentId);
  return agent ? clientForAgent(agent) : null;
}

/** The dispatch options resolved fresh from the env override, else the Settings page, with Pushover notification on every recorded outcome. */
function effectiveDispatchOptions(db: DbClient, config: Config): DispatchOptions {
  const dispatchConfig = effectiveDispatchConfig(config, getSettingsRow(db));
  return {
    dispatchTimeoutMs: dispatchConfig.dispatchTimeoutMs,
    pollIntervalMs: dispatchConfig.pollIntervalMs,
    publicUrl: effectivePublicUrl(config, getSettingsRow(db)),
    onOutcome: (alert, outcome, summary) => {
      void notifyDelegationOutcome(db, config, alert, outcome, summary).catch((err) => {
        console.error(`pushover: notifying delegation outcome failed for ${alert.fingerprint}`, err);
      });
    },
  };
}

/**
 * The entry point route handlers actually call: resolves the current
 * effective dispatch config (env override, else whatever's saved on the
 * Settings page — see settings/effective.ts) fresh for this dispatch,
 * builds an A2aClient for each alert's own agent (clientForDelegation —
 * different alerts in one webhook batch can go to different agents), and
 * hands off to dispatch() above. Keeping dispatch() itself taking an
 * injectable client is what keeps it directly unit-testable with a fake
 * client, unrelated to this settings-resolution concern.
 */
export function dispatchWithEffectiveConfig(db: DbClient, config: Config, alertsToDispatch: AlertRow[]): void {
  const opts = effectiveDispatchOptions(db, config);

  for (const alert of alertsToDispatch) {
    const delegation = getLatestDelegation(db, alert.id);
    const client = clientForDelegation(db, delegation);
    if (!client) {
      markDispatchFailed(db, alert.id, noAgentReason(delegation));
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
    // A null client means the task's agent has been deleted, so
    // there's nowhere left to send the cancel to — same best-effort stance as
    // a failed cancel above: the operator's Cancel still takes effect locally.
    console.warn(`delegate: agent for task ${taskId} no longer exists; marking it cancelled without cancelling it`);
  }

  cancelRunningDelegation(db, alertId, "cancelled by user");
}

/**
 * The entry point route handlers actually call for cancellation — builds
 * the A2aClient for the agent the delegation was actually dispatched to
 * (the one it recorded, not whatever the default is today: a cancel sent to the
 * wrong agent would silently leave the real task going), and hands off to
 * cancelDelegation() above (kept separately injectable-client for direct
 * unit testing with a fake client).
 */
export function cancelDelegationWithEffectiveConfig(db: DbClient, alertId: number): Promise<void> {
  const client = clientForDelegation(db, getLatestDelegation(db, alertId));
  return cancelDelegation(db, client, alertId);
}

/** Renders the message body from the effective template: the matching rule's override, else the Settings-page default, else the built-in. */
function renderDelegationBody(db: DbClient, alert: AlertRow, delegation: DelegationRow | null, publicUrl: string): string {
  const rule = delegation?.ruleId != null ? getRule(db, delegation.ruleId) : null;
  const template = effectiveMessageTemplate(rule?.messageTemplate, getSettingsRow(db).messageTemplate);
  const vars = templateVariables(alert, {
    timesFired: countAlertTriggers(db, alert.id),
    ruleName: delegation?.ruleSnapshot.name ?? "",
    publicUrl,
  });
  return renderMessageTemplate(template, vars);
}

/**
 * Stores each polled snapshot's conversation under the delegation it belongs
 * to — pinned to that row, not "the alert's latest", so a tracker that
 * outlives its delegation (cancelled, then retried) can't write into the retry.
 */
function conversationRecorder(db: DbClient, delegation: DelegationRow | null): ((snapshot: A2aTaskSnapshot) => void) | undefined {
  if (!delegation) return undefined;
  return (snapshot) => storeTaskHistory(db, delegation.id, snapshot.history);
}

async function dispatchOne(db: DbClient, client: A2aClientLike, alert: AlertRow, opts: DispatchOptions): Promise<void> {
  const delegation = getLatestDelegation(db, alert.id);
  const body = renderDelegationBody(db, alert, delegation, opts.publicUrl ?? "");
  const message = delegation?.delegationToken ? withReportFooter(body, delegation.delegationToken) : body;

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
  const onSnapshot = conversationRecorder(db, delegation);
  onSnapshot?.(sent);

  await trackTask(db, client, alert, sent, Date.now() + opts.dispatchTimeoutMs, { ...opts, onSnapshot });
}

/**
 * Polls an accepted task until it ends or deadlineAt passes, then records
 * Hermano's outcome for it (which yields to one the agent already reported).
 * Shared by a fresh dispatch and by re-attaching to a task after a restart.
 */
async function trackTask(
  db: DbClient,
  client: A2aClientLike,
  alert: AlertRow,
  sent: A2aTaskSnapshot,
  deadlineAt: number,
  opts: Pick<DispatchOptions, "pollIntervalMs" | "onOutcome"> & { onSnapshot?: ((snapshot: A2aTaskSnapshot) => void) | undefined },
): Promise<void> {
  let final = sent;
  if (!isTerminalState(sent.state)) {
    try {
      final = await pollTask(client, sent.taskId, { pollIntervalMs: opts.pollIntervalMs, deadlineAt, onSnapshot: opts.onSnapshot });
    } catch (err) {
      if (err instanceof PollTimeoutError) {
        console.warn(`delegate: giving up on task ${sent.taskId} for ${alert.fingerprint} after its deadline`);
        await cancelTaskBestEffort(client, sent.taskId);
        recordOrWarn(db, alert, sent.taskId, "timed_out", "gave up waiting for the agent's task to finish", opts.onOutcome);
        return;
      }
      console.error(`delegate: polling task ${sent.taskId} failed for ${alert.fingerprint}`, err);
      const reason = err instanceof TaskNotFoundError ? "the agent no longer knows this task" : err instanceof Error ? err.message : String(err);
      recordOrWarn(db, alert, sent.taskId, "failed", reason, opts.onOutcome);
      return;
    }
  }

  const { outcome, summary } = outcomeOfTask(final);
  console.info(`delegate: task ${sent.taskId} ended for ${alert.fingerprint} (state=${final.state}, outcome=${outcome})`);
  recordOrWarn(db, alert, sent.taskId, outcome, summary, opts.onOutcome);
}

/**
 * Re-attaches to the A2A tasks of delegations that were running when the
 * server last stopped: each resumes polling against the agent it was sent
 * to, with its original deadline (dispatch time + dispatch timeout, not
 * restarted). One whose agent has since been deleted is failed with that
 * reason; a task the agent no longer knows fails too. Delegations without a
 * task ID (still pending) are left to the sweeper. Like dispatch(), it
 * returns immediately and the trackers run on their own.
 */
export function resumeRunningDelegations(db: DbClient, config: Config): void {
  const opts = effectiveDispatchOptions(db, config);
  const rows = db
    .select({ delegation: delegations, alert: alerts })
    .from(delegations)
    .innerJoin(alerts, eq(delegations.alertId, alerts.id))
    .where(and(eq(delegations.state, "running"), isNotNull(delegations.runId)))
    .all();

  for (const { delegation, alert } of rows) {
    const taskId = delegation.runId!;
    const client = clientForDelegation(db, delegation);
    if (!client) {
      recordOrWarn(db, alert, taskId, "failed", `${noAgentReason(delegation)}, so its task can't be tracked after the restart`, opts.onOutcome);
      continue;
    }
    console.info(`delegate: resuming task ${taskId} for ${alert.fingerprint}`);
    const deadlineAt = (delegation.dispatchedAt ?? delegation.delegatedAt).getTime() + opts.dispatchTimeoutMs;
    const snapshot: A2aTaskSnapshot = { taskId, state: "unknown", lastMessage: "", history: [] };
    void trackTask(db, client, alert, snapshot, deadlineAt, { ...opts, onSnapshot: conversationRecorder(db, delegation) }).catch((err) => {
      console.error(`delegate: unexpected error resuming task ${taskId} for ${alert.fingerprint}`, err);
    });
  }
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
    // The agent reported its own outcome while the task ran: that stands, and
    // was already notified when it came in.
    if (finishReportedDelegation(db, alert.id)) return;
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
    const dispatchTimeoutMs = effectiveDispatchConfig(config, getSettingsRow(db)).dispatchTimeoutMs;
    const { failed, timedOut } = sweepStaleDelegations(db, pendingGraceMs, dispatchTimeoutMs);
    if (failed > 0 || timedOut > 0) {
      console.info(`delegate: swept stale delegations (failed=${failed}, timed_out=${timedOut})`);
    }
  }, intervalMs);
  timer.unref();

  return () => clearInterval(timer);
}
