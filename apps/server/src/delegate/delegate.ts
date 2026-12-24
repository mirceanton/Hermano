import { randomUUID } from "node:crypto";
import { TaskNotFoundError } from "@a2a-js/sdk/errors";
import { asc, eq, inArray } from "drizzle-orm";
import { A2aClient, isTerminalState, type A2aClientLike, type A2aTaskSnapshot } from "../a2a/client.js";
import { buildHitlResponse } from "../a2a/hitl.js";
import { withReportFooter } from "../a2a/message.js";
import { effectiveMessageTemplate, renderMessageTemplate, templateVariables } from "../a2a/template.js";
import type { DelegationOutcome, DelegationState, HitlDecision, HitlRequestPart } from "@hermano/shared";
import type { Config } from "../config.js";
import type { DbClient } from "../db/client.js";
import { alerts, delegations, type AgentRow, type AlertRow, type DelegationRow } from "../db/schema.js";
import { getAlertById } from "../alerts/queries.js";
import { getAgent } from "../agents/queries.js";
import { getRule } from "../rules/queries.js";
import { notifyAwaitingInput, notifyDelegationOutcome, type OutcomeDetails } from "../pushover/notify.js";
import { effectiveDispatchConfig, effectivePublicUrl } from "../settings/effective.js";
import { getSettingsRow } from "../settings/queries.js";
import { approveAllRemainingCalls, runDelegation, stopRun, submitRunDecision } from "./builtin.js";
import { getPendingRequest, getPendingToolApproval, recordHumanReply, storeTaskHistory } from "./conversation.js";
import { outcomeOfTask, pollTask, PollTimeoutError } from "./poll.js";
import { usesProfile } from "./target.js";
import {
  cancelAwaitingDelegation,
  cancelRunningDelegation,
  countAlertTriggers,
  delegationDeadline,
  DelegationNotFoundError,
  DelegationNotRunningError,
  enableYolo,
  finishReportedDelegation,
  getDelegation,
  getLatestDelegation,
  markAwaitingInput,
  markDispatchFailed,
  markDispatched,
  markResumed,
  NoCancellableDelegationError,
  NoPendingRequestError,
  NotAwaitingInputError,
  recordDelegationOutcome,
  ReplyDeliveryError,
  sweepStaleDelegations,
  yoloAuthor,
  type DelegationTimeouts,
} from "./queries.js";

/** Bounds how long the agent has to accept a message and hand back a task; an agent that blocks past this doesn't support non-blocking send. */
const SEND_ACCEPT_TIMEOUT_MS = 15_000;
/** Bounds the best-effort CancelTask request issued when a task is abandoned or cancelled. */
const CANCEL_TASK_TIMEOUT_MS = 5_000;
/** How long a delegation may wait for a human reply when nothing says otherwise (the config default is the same). */
const DEFAULT_AWAITING_INPUT_TIMEOUT_MS = 24 * 60 * 60_000;
/** How long a delegation to an A2A agent may sit "pending" before the sweeper gives up on it (crash-recovery net). */
const PENDING_GRACE_MS = 2 * 60_000;
/** The summary of a delegation cancelled because its alert resolved before the built-in agent's run started. */
const UNSTARTED_SUMMARY = "alert resolved before the run started";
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
  /** How long a task may wait for a human reply before it is cancelled. Defaults to 24h. */
  awaitingInputTimeoutMs?: number;
  pollIntervalMs: number;
  /** How long the agent has to return a task from the non-blocking send. Defaults to 15s. */
  acceptTimeoutMs?: number;
  /** The dashboard's externally-reachable origin, for the `dashboardUrl` template variable. */
  publicUrl?: string;
  /** Called once a terminal outcome is actually persisted (i.e. recordDelegationOutcome matched a row) — e.g. to fire a Pushover notification. Never awaited; errors are the caller's responsibility. */
  onOutcome?: (alert: AlertRow, outcome: DelegationOutcome, summary: string, details?: OutcomeDetails) => void;
  /** Called when the agent's task asks for input and the delegation moves to `awaiting_input`, with the agent's question — e.g. to fire a Pushover notification. Never awaited. */
  onAwaitingInput?: (alert: AlertRow, delegationId: number, question: string) => void;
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
  const oauth =
    agent.authType === "oauth" && agent.oauthTokenUrl && agent.oauthClientId && agent.oauthClientSecret
      ? { tokenUrl: agent.oauthTokenUrl, clientId: agent.oauthClientId, clientSecret: agent.oauthClientSecret, scope: agent.oauthScope, audience: agent.oauthAudience }
      : undefined;
  return new A2aClient({ agentCardUrl: agent.cardUrl, headers, oauth });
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

/** The dispatch options resolved fresh from the env override, else the Settings page, with Pushover notification on every recorded outcome and every question. */
function effectiveDispatchOptions(db: DbClient, config: Config): DispatchOptions {
  const dispatchConfig = effectiveDispatchConfig(config, getSettingsRow(db));
  return {
    dispatchTimeoutMs: dispatchConfig.dispatchTimeoutMs,
    awaitingInputTimeoutMs: dispatchConfig.awaitingInputTimeoutMs,
    pollIntervalMs: dispatchConfig.pollIntervalMs,
    publicUrl: effectivePublicUrl(config, getSettingsRow(db)),
    onOutcome: (alert, outcome, summary, details) => {
      void notifyDelegationOutcome(db, config, alert, outcome, summary, details).catch((err) => {
        console.error(`pushover: notifying delegation outcome failed for ${alert.fingerprint}`, err);
      });
    },
    onAwaitingInput: (alert, delegationId, question) => {
      void notifyAwaitingInput(db, config, alert, delegationId, question).catch((err) => {
        console.error(`pushover: notifying awaiting input failed for ${alert.fingerprint}`, err);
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
 * hands off to dispatch() above. A delegation to a profile goes to the
 * built-in agent loop instead (see builtin.ts). Keeping dispatch() itself taking an
 * injectable client is what keeps it directly unit-testable with a fake
 * client, unrelated to this settings-resolution concern.
 */
export function dispatchWithEffectiveConfig(db: DbClient, config: Config, alertsToDispatch: AlertRow[]): void {
  const opts = effectiveDispatchOptions(db, config);

  for (const alert of alertsToDispatch) {
    const delegation = getLatestDelegation(db, alert.id);
    if (delegation && usesProfile(delegation)) {
      runOnProfile(db, config, alert, delegation, opts);
      continue;
    }
    const client = clientForDelegation(db, delegation);
    if (!client) {
      const reason = noAgentReason(delegation);
      if (markDispatchFailed(db, alert.id, reason, delegation?.id)) opts.onOutcome?.(alert, "dispatch_failed", reason);
      continue;
    }
    dispatch(db, client, [alert], opts);
  }
}

/** Starts, or after a restart resumes, the built-in agent's run for a delegation, as soon as there is a slot for it. Returns immediately. */
function runOnProfile(db: DbClient, config: Config, alert: AlertRow, delegation: DelegationRow, opts: DispatchOptions, resumed = false): void {
  // The prompt and the timeouts are only resolved when needed: the alert and the settings may change while the run waits for its turn.
  const renderPrompt = () => renderDelegationBody(db, getAlertById(db, alert.id) ?? alert, delegation, effectivePublicUrl(config, getSettingsRow(db)));
  const timeouts = () => effectiveDispatchConfig(config, getSettingsRow(db));
  const { onOutcome, onAwaitingInput } = opts;
  void runDelegation(db, config.profiles, alert, delegation, { renderPrompt, resumed, timeouts, limits: config.limits, parallelRuns: config.parallelRuns, onOutcome, onAwaitingInput }).catch((err) => {
    console.error(`delegate: unexpected error running alert ${alert.fingerprint}`, err);
  });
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
 * currently running or awaiting input (nothing to cancel) — callers map that to a 409.
 */
export async function cancelDelegation(db: DbClient, client: A2aClientLike | null, alertId: number): Promise<void> {
  const delegation = getLatestDelegation(db, alertId);
  if (!delegation || (delegation.state !== "running" && delegation.state !== "awaiting_input") || !delegation.runId) {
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
 * unit testing with a fake client). A delegation to a profile has no agent to
 * tell: its run is stopped instead, with whatever request it has in flight,
 * even if it is still waiting for a slot or connecting to its MCP servers.
 */
export async function cancelDelegationWithEffectiveConfig(db: DbClient, alertId: number): Promise<void> {
  const delegation = getLatestDelegation(db, alertId);
  if (delegation && usesProfile(delegation)) {
    cancelRunningDelegation(db, alertId, "cancelled by user", ["pending", "running", "awaiting_input"]);
    stopRun(delegation.id);
    return;
  }
  const client = clientForDelegation(db, delegation);
  return cancelDelegation(db, client, alertId);
}

/** Renders the message body from the effective template: the matching rule's override (as it was at match time if the rule is gone), else the Settings-page default, else the built-in. */
function renderDelegationBody(db: DbClient, alert: AlertRow, delegation: DelegationRow | null, publicUrl: string): string {
  const rule = delegation?.ruleId != null ? getRule(db, delegation.ruleId) : null;
  const template = effectiveMessageTemplate(rule ? rule.messageTemplate : delegation?.ruleSnapshot.messageTemplate, getSettingsRow(db).messageTemplate);
  const vars = templateVariables(alert, {
    timesFired: countAlertTriggers(db, alert.id),
    ruleName: delegation?.ruleSnapshot.name ?? "",
    publicUrl,
  });
  return renderMessageTemplate(template, vars);
}

/** The timeouts that apply to a delegation whose rule doesn't override them. */
function globalTimeouts(opts: DispatchOptions): DelegationTimeouts {
  return { dispatchTimeoutMs: opts.dispatchTimeoutMs, awaitingInputTimeoutMs: opts.awaitingInputTimeoutMs ?? DEFAULT_AWAITING_INPUT_TIMEOUT_MS };
}

/** What a tracker needs to follow one delegation's task: how its snapshots are recorded and when to give up on it. */
interface Tracking {
  onSnapshot: (snapshot: A2aTaskSnapshot) => void;
  deadlineAt: () => number;
  /** Why Hermano gave up on the task at its deadline. */
  timeoutSummary: () => string;
}

function isInterrupted(state: A2aTaskSnapshot["state"]): boolean {
  return state === "input_required" || state === "auth_required";
}

/**
 * Tracks a delegation's task. Each polled snapshot is stored under the
 * delegation it belongs to — pinned to that row, not "the alert's latest", so a
 * tracker that outlives its delegation (cancelled, then retried) can't write
 * into the retry — and drives its state: a task that asks for input moves the
 * delegation to `awaiting_input` (once per question) and notifies, a task
 * that carries on without a reply moves it back to `running`. The deadline
 * follows the state: the dispatch timeout while running (not counting time
 * spent waiting), the awaiting-input timeout while waiting.
 */
function trackingFor(db: DbClient, client: A2aClientLike, delegation: DelegationRow | null, alert: AlertRow, opts: DispatchOptions): Tracking {
  // The global timeouts; delegationDeadline lets the delegation's own (its rule's overrides) win.
  const timeouts = globalTimeouts(opts);
  const startedAt = Date.now();
  const current = () => (delegation ? getDelegation(db, delegation.id) : null);
  // The question that last moved the delegation to awaiting_input: an agent that still
  // shows it right after the reply hasn't picked the answer up yet, which isn't a new question.
  let lastQuestionId: string | undefined;
  // Whether an automatic approval is on its way to the agent: polls that arrive meanwhile must not send it again.
  let approving = false;

  return {
    onSnapshot: (snapshot) => {
      if (!delegation) return;
      storeTaskHistory(db, delegation.id, snapshot.history);
      if (isInterrupted(snapshot.state)) {
        // An agent that doesn't give its status message an ID is told apart by what it says.
        const questionKey = snapshot.statusMessageId ?? `text:${snapshot.lastMessage}`;
        const yolo = () => yoloAuthor(current()) != null && getPendingToolApproval(db, delegation.id) != null;
        if (approving) return;
        // A question already seen is not new — except a tool approval that yolo, turned on since, still has to answer.
        if (questionKey === lastQuestionId && !yolo()) return;
        const awaitInput = () => {
          if (markAwaitingInput(db, delegation.id)) opts.onAwaitingInput?.(alert, delegation.id, snapshot.lastMessage);
        };
        lastQuestionId = questionKey;
        // Yolo: a pure tool approval is answered right away, without the delegation showing as awaiting input.
        // Only if that fails does a human get asked, and the next poll tries the approval again.
        if (yolo()) {
          approving = true;
          void autoApprove(db, client, delegation.id)
            .catch((err) => {
              console.error(`delegate: auto-approving for delegation ${delegation.id} failed`, err);
              // Not when someone else (e.g. "Approve all remaining") answered the request meanwhile.
              if (getPendingRequest(db, delegation.id)) awaitInput();
            })
            .finally(() => {
              approving = false;
            });
          return;
        }
        awaitInput();
      } else if (snapshot.state === "working" || snapshot.state === "submitted") {
        lastQuestionId = undefined;
        markResumed(db, delegation.id);
      }
    },
    deadlineAt: () => {
      const row = current();
      return row ? delegationDeadline(row, timeouts) : startedAt + timeouts.dispatchTimeoutMs;
    },
    timeoutSummary: () =>
      current()?.state === "awaiting_input" ? "gave up waiting for input: no reply was given in time" : "gave up waiting for the agent's task to finish",
  };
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
    const reason = err instanceof Error ? err.message : String(err);
    if (markDispatchFailed(db, alert.id, reason, delegation?.id)) opts.onOutcome?.(alert, "dispatch_failed", reason);
    return;
  }

  console.info(`delegate: sent ${alert.fingerprint} to the agent (task_id=${sent.taskId || "none"}, state=${sent.state})`);
  markDispatched(db, alert.id, sent.taskId || null);
  const tracking = trackingFor(db, client, delegation, alert, opts);
  tracking.onSnapshot(sent);

  await trackTask(db, client, alert, delegation?.id, sent, tracking, opts);
}

/**
 * Polls an accepted task until it ends or its deadline passes, then records
 * Hermano's outcome for it (which yields to one the agent already reported).
 * Shared by a fresh dispatch and by re-attaching to a task after a restart.
 */
async function trackTask(
  db: DbClient,
  client: A2aClientLike,
  alert: AlertRow,
  delegationId: number | undefined,
  sent: A2aTaskSnapshot,
  tracking: Tracking,
  opts: Pick<DispatchOptions, "pollIntervalMs" | "onOutcome">,
): Promise<void> {
  let final = sent;
  if (!isTerminalState(sent.state)) {
    try {
      final = await pollTask(client, sent.taskId, { pollIntervalMs: opts.pollIntervalMs, deadlineAt: tracking.deadlineAt, onSnapshot: tracking.onSnapshot });
    } catch (err) {
      if (err instanceof PollTimeoutError) {
        console.warn(`delegate: giving up on task ${sent.taskId} for ${alert.fingerprint} after its deadline`);
        const summary = tracking.timeoutSummary();
        await cancelTaskBestEffort(client, sent.taskId);
        recordOrWarn(db, alert, delegationId, sent.taskId, "timed_out", summary, opts.onOutcome);
        return;
      }
      console.error(`delegate: polling task ${sent.taskId} failed for ${alert.fingerprint}`, err);
      const reason = err instanceof TaskNotFoundError ? "the agent no longer knows this task" : err instanceof Error ? err.message : String(err);
      recordOrWarn(db, alert, delegationId, sent.taskId, "failed", reason, opts.onOutcome);
      return;
    }
  }

  const { outcome, summary } = outcomeOfTask(final);
  console.info(`delegate: task ${sent.taskId} ended for ${alert.fingerprint} (state=${final.state}, outcome=${outcome})`);
  recordOrWarn(db, alert, delegationId, sent.taskId, outcome, summary, opts.onOutcome);
}

/**
 * Re-attaches to the A2A tasks of delegations that were running, or waiting
 * for input, when the server last stopped: each resumes polling against the
 * agent it was sent to, with its original deadline (dispatch time + dispatch
 * timeout + time spent waiting, or when it started waiting + the awaiting-input
 * timeout; not restarted). One whose agent has since been deleted is failed with that
 * reason; a task the agent no longer knows fails too. A delegation to an agent
 * without a task ID (still pending) is left to the sweeper. Runs of the built-in
 * agent continue from their last saved step, under the same deadlines, and
 * those that hadn't started yet do so now, as far as there are slots: the runs that had
 * one when the server stopped get theirs back first, then the oldest delegations. Like dispatch(), it
 * returns immediately and the trackers and runs go on by themselves.
 */
export function resumeRunningDelegations(db: DbClient, config: Config): void {
  const opts = effectiveDispatchOptions(db, config);
  const rows = db
    .select({ delegation: delegations, alert: alerts })
    .from(delegations)
    .innerJoin(alerts, eq(delegations.alertId, alerts.id))
    .where(inArray(delegations.state, ["pending", "running", "awaiting_input"]))
    .orderBy(asc(delegations.delegatedAt), asc(delegations.id))
    .all();
  const hadSlot = ({ delegation }: (typeof rows)[number]) => delegation.state === "running" && !delegation.queuedSince;

  for (const { delegation, alert } of [...rows.filter(hadSlot), ...rows.filter((row) => !hadSlot(row))]) {
    if (usesProfile(delegation)) {
      if (cancelIfResolvedMeanwhile(db, alert, delegation)) continue;
      console.info(`delegate: resuming the ${delegation.state} run for ${alert.fingerprint}`);
      runOnProfile(db, config, alert, delegation, opts, true);
      continue;
    }
    if (!delegation.runId) continue;
    const taskId = delegation.runId;
    const client = clientForDelegation(db, delegation);
    if (!client) {
      recordOrWarn(db, alert, delegation.id, taskId, "failed", `${noAgentReason(delegation)}, so its task can't be tracked after the restart`, opts.onOutcome);
      continue;
    }
    console.info(`delegate: resuming task ${taskId} for ${alert.fingerprint}`);
    const snapshot: A2aTaskSnapshot = { taskId, state: "unknown", lastMessage: "", history: [] };
    void trackTask(db, client, alert, delegation.id, snapshot, trackingFor(db, client, delegation, alert, opts), opts).catch((err) => {
      console.error(`delegate: unexpected error resuming task ${taskId} for ${alert.fingerprint}`, err);
    });
  }
}

/**
 * Cancels the built-in agent's delegation if its alert resolved before the run started, or
 * while it waited for input but Hermano stopped before cancelling it (see
 * cancelWaitingForResolvedAlerts). A run that only asked after its alert resolved keeps waiting.
 */
function cancelIfResolvedMeanwhile(db: DbClient, alert: AlertRow, { id, state, awaitingSince }: DelegationRow): boolean {
  if (!alert.resolvedAt) return false;
  if (state === "pending") cancelRunningDelegation(db, alert.id, UNSTARTED_SUMMARY, ["pending"]);
  else if (state === "awaiting_input" && awaitingSince && alert.resolvedAt >= awaitingSince) cancelAwaitingDelegation(db, alert.id, "alert resolved before input was given", id);
  else return false;
  console.info(`delegate: cancelled delegation ${id}, its alert ${alert.fingerprint} resolved`);
  return true;
}

/**
 * Sends a human's reply to the agent on the delegation's own task (same task
 * and context) and, once the agent has it, records who sent it and returns the
 * delegation to `running`. Throws DelegationNotFoundError for an unknown
 * delegation, NotAwaitingInputError when it isn't waiting for a reply (including
 * one that already got it), and ReplyDeliveryError when the agent can't be
 * reached or refuses the message — the delegation then keeps waiting.
 */
export async function replyToDelegation(db: DbClient, client: A2aClientLike | null, delegationId: number, text: string, author: string): Promise<void> {
  await respondToDelegation(db, client, delegationId, { text, author, kind: "reply" });
}

/**
 * Answers the human-in-the-loop request (tool approval, question, sign-in)
 * the agent is waiting on, with a complete decision, and records who made it.
 * The decision goes to the agent in the extension's structured format on the
 * same task. Throws what replyToDelegation does, NoPendingRequestError when the
 * agent isn't waiting on such a request, and InvalidDecisionError when the
 * decision doesn't answer it completely. When the agent rejects the decision the
 * request stays answerable. `author` is whoever decided — a person, or an
 * automatic policy like auto-approve.
 */
export async function submitDecision(db: DbClient, client: A2aClientLike | null, delegationId: number, decision: HitlDecision, author: string): Promise<void> {
  const delegation = getDelegation(db, delegationId);
  if (!delegation) throw new DelegationNotFoundError();
  if (delegation.state !== "awaiting_input") throw new NotAwaitingInputError();
  const request = getPendingRequest(db, delegationId);
  if (!request) throw new NoPendingRequestError();
  const { payload, text } = buildHitlResponse(request, decision);
  await respondToDelegation(db, client, delegationId, { text, author, kind: "decision", payload });
}

/** The decision that approves every tool of a request. */
function approveAll(request: Extract<HitlRequestPart, { type: "approval_request" }>): HitlDecision {
  return { type: "tool_approval", decisions: request.tools.map((tool) => ({ id: tool.id, approved: true })) };
}

/**
 * Yolo mode: approves the delegation's pending tool approval, logged under the
 * automatic author. Does nothing when yolo is off or the pending request isn't
 * purely a tool approval — a question or sign-in link still needs a human.
 * It works while the delegation is still `running` (the usual case: it never
 * shows as awaiting input) as well as `awaiting_input`.
 */
async function autoApprove(db: DbClient, client: A2aClientLike | null, delegationId: number): Promise<void> {
  const author = yoloAuthor(getDelegation(db, delegationId));
  const request = getPendingToolApproval(db, delegationId);
  if (!author || !request) return;
  const { payload, text } = buildHitlResponse(request, approveAll(request));
  await respondToDelegation(db, client, delegationId, { text, author, kind: "decision", payload }, ["running", "awaiting_input"]);
}

/**
 * "Approve all remaining": turns yolo on for the rest of the run, recording
 * `author` as who did, and approves the tool approval the agent is waiting on
 * right now, if there is one (as that person: only later ones are automatic).
 * A pending question or sign-in link is left for a human. Throws
 * DelegationNotFoundError, DelegationNotRunningError for one that isn't
 * running or waiting, and ReplyDeliveryError when the agent can't be reached —
 * yolo stays on then, and the tracker retries the approval automatically.
 */
export async function approveAllRemaining(db: DbClient, client: A2aClientLike | null, delegationId: number, author: string): Promise<void> {
  if (!getDelegation(db, delegationId)) throw new DelegationNotFoundError();
  if (!enableYolo(db, delegationId, author)) throw new DelegationNotRunningError();

  // Read only now, with yolo on: the delegation may have moved between running and awaiting input
  // meanwhile, and a pending approval is answered whichever of the two it's in.
  const request = getPendingToolApproval(db, delegationId);
  if (!request) return;
  const { payload, text } = buildHitlResponse(request, approveAll(request));
  try {
    await respondToDelegation(db, client, delegationId, { text, author, kind: "decision", payload }, ["running", "awaiting_input"]);
  } catch (err) {
    // The tracker, now that yolo is on, may have approved the same request first: then it is answered and nothing failed.
    if (err instanceof ReplyDeliveryError && !getPendingToolApproval(db, delegationId)) return;
    throw err;
  }
}

async function respondToDelegation(
  db: DbClient,
  client: A2aClientLike | null,
  delegationId: number,
  response: { text: string; author: string; kind: "reply" | "decision"; payload?: Record<string, unknown> },
  fromStates: DelegationState[] = ["awaiting_input"],
): Promise<void> {
  const delegation = getDelegation(db, delegationId);
  if (!delegation) throw new DelegationNotFoundError();
  if (!fromStates.includes(delegation.state) || !delegation.runId) throw new NotAwaitingInputError();
  if (!client) throw new ReplyDeliveryError("the agent this delegation was sent to no longer exists");

  const messageId = randomUUID();
  let snapshot: A2aTaskSnapshot;
  try {
    snapshot = await client.replyToTask(delegation.runId, messageId, response.text, SEND_ACCEPT_TIMEOUT_MS, response.payload);
  } catch (err) {
    console.error(`delegate: replying to task ${delegation.runId} failed`, err);
    throw new ReplyDeliveryError(err instanceof Error ? err.message : String(err));
  }

  recordHumanReply(db, delegationId, messageId, response.text, response.author, response.kind);
  storeTaskHistory(db, delegationId, snapshot.history);
  markResumed(db, delegationId);
}

/** The entry point route handlers call for replies: builds the client for the agent the delegation was sent to, and hands off to replyToDelegation(). */
export function replyToDelegationWithEffectiveConfig(db: DbClient, delegationId: number, text: string, author: string): Promise<void> {
  return replyToDelegation(db, clientForDelegation(db, getDelegation(db, delegationId)), delegationId, text, author);
}

/** The entry point route handlers call for "Approve all remaining": hands off to the built-in agent for a delegation to a profile, else to approveAllRemaining() with a client for the agent the delegation was sent to. */
export async function approveAllRemainingWithEffectiveConfig(db: DbClient, delegationId: number, author: string): Promise<void> {
  const delegation = getDelegation(db, delegationId);
  if (delegation && usesProfile(delegation)) return approveAllRemainingCalls(db, delegationId, author);
  return approveAllRemaining(db, clientForDelegation(db, delegation), delegationId, author);
}

/** The entry point route handlers call for decisions: hands off to the built-in agent for a delegation to a profile, else to submitDecision() with a client for the agent the delegation was sent to. */
export async function submitDecisionWithEffectiveConfig(db: DbClient, delegationId: number, decision: HitlDecision, author: string): Promise<void> {
  const delegation = getDelegation(db, delegationId);
  if (delegation && usesProfile(delegation)) return submitRunDecision(db, delegationId, decision, author);
  return submitDecision(db, clientForDelegation(db, delegation), delegationId, decision, author);
}

/**
 * Cancels the delegations of resolved alerts that were waiting for input: with
 * the alert gone there's nothing left to act on, so the answer is moot. Each
 * becomes `cancelled` ("alert resolved before input was given") and its task
 * is cancelled on the agent, best-effort, or its run stopped. So do those whose run of the
 * built-in agent hasn't started, most likely because it is queued. Delegations that are still running
 * are left alone — the agent keeps working on a resolved alert. That includes a run
 * that waits for a slot after an answer: a person has just told it to go on.
 */
export async function cancelWaitingForResolvedAlerts(db: DbClient, config: Config, resolvedAlerts: AlertRow[]): Promise<void> {
  const opts = effectiveDispatchOptions(db, config);
  for (const alert of resolvedAlerts) {
    const delegation = getLatestDelegation(db, alert.id);
    if (delegation?.state === "pending" && usesProfile(delegation)) {
      cancelRunningDelegation(db, alert.id, UNSTARTED_SUMMARY, ["pending"]);
      stopRun(delegation.id);
      console.info(`delegate: cancelled delegation ${delegation.id} before it started, its alert ${alert.fingerprint} resolved`);
      opts.onOutcome?.(alert, "cancelled", UNSTARTED_SUMMARY);
      continue;
    }
    if (delegation?.state !== "awaiting_input") continue;

    // Recorded before the agent is told, so the tracker seeing the task end can't record its own summary first.
    const cancelled = cancelAwaitingDelegation(db, alert.id, "alert resolved before input was given", delegation.id);
    if (!cancelled) continue;
    console.info(`delegate: cancelled delegation ${cancelled.id} awaiting input, its alert ${alert.fingerprint} resolved`);
    if (cancelled.outcome === "cancelled") opts.onOutcome?.(alert, "cancelled", cancelled.summary ?? "");

    if (usesProfile(delegation)) stopRun(delegation.id);
    const client = clientForDelegation(db, delegation);
    if (client && delegation.runId) await cancelTaskBestEffort(client, delegation.runId);
  }
}

/** Records a tracker's outcome for its own delegation (never a newer one of the same alert). */
function recordOrWarn(
  db: DbClient,
  alert: AlertRow,
  delegationId: number | undefined,
  taskId: string,
  outcome: DelegationOutcome,
  summary: string,
  onOutcome: DispatchOptions["onOutcome"],
): void {
  const matched = recordDelegationOutcome(db, alert.id, outcome, summary, delegationId);
  if (!matched) {
    // The agent reported its own outcome while the task ran: that stands, and
    // was already notified when it came in.
    if (finishReportedDelegation(db, alert.id, delegationId)) return;
    console.warn(`delegate: no running row found to resolve for ${alert.fingerprint} (task_id=${taskId}, likely already swept or cancelled)`);
    return;
  }
  onOutcome?.(alert, outcome, summary);
}

export interface SweeperOptions {
  pendingGraceMs?: number;
  intervalMs?: number;
  /** Overrides how a delegation's agent client is built (tests). */
  clientFor?: (delegation: DelegationRow) => A2aClientLike | null;
  /** Overrides what happens to each outcome the sweeper records (tests); defaults to the Pushover notification. */
  onOutcome?: DispatchOptions["onOutcome"];
}

/**
 * What a swept delegation still needs, since the SQL sweep only records the
 * outcome: the one notification for it (the tracker finds the row already
 * finished and stays quiet) and, for a task that is still live, a
 * best-effort cancel on the agent. An outcome the agent reported itself was
 * notified when it came in, so it isn't notified again.
 */
async function afterSweep(db: DbClient, config: Config, row: DelegationRow, opts: SweeperOptions): Promise<void> {
  const alert = db.select().from(alerts).where(eq(alerts.id, row.alertId)).get();
  if (alert && row.outcome && (row.outcome === "timed_out" || row.outcome === "dispatch_failed")) {
    const onOutcome = opts.onOutcome ?? effectiveDispatchOptions(db, config).onOutcome;
    onOutcome?.(alert, row.outcome, row.summary ?? "");
  }
  if (usesProfile(row)) stopRun(row.id);
  if (row.runId) {
    const client = opts.clientFor ? opts.clientFor(row) : clientForDelegation(db, row);
    if (client) await cancelTaskBestEffort(client, row.runId);
  }
}

/**
 * Periodically marks A2A delegations stuck "pending" (past pendingGrace) as dispatch_failed,
 * and delegations stuck "running" (past dispatchTimeout, not counting time awaiting input or a slot) or "awaiting_input" (past the awaiting-input timeout) as timed_out. In
 * normal operation the dispatch worker resolves its own row directly once
 * its task finishes; this only matters as a restart-recovery net if the
 * server itself crashes/restarts mid-poll. The timeouts are resolved
 * fresh (env override, else Settings-page value, else default) on every
 * tick, so a Settings-page change is picked up within one interval, not
 * just at boot. Returns a stop function.
 */
export function startSweeper(db: DbClient, config: Config, opts: SweeperOptions = {}): () => void {
  const pendingGraceMs = opts.pendingGraceMs ?? PENDING_GRACE_MS;
  const intervalMs = opts.intervalMs ?? SWEEP_INTERVAL_MS;

  const timer = setInterval(() => {
    const { dispatchTimeoutMs, awaitingInputTimeoutMs } = effectiveDispatchConfig(config, getSettingsRow(db));
    const { failed, timedOut } = sweepStaleDelegations(db, pendingGraceMs, { dispatchTimeoutMs, awaitingInputTimeoutMs }, (row) => {
      void afterSweep(db, config, row, opts).catch((err) => console.error(`delegate: handling swept delegation ${row.id} failed`, err));
    });
    if (failed > 0 || timedOut > 0) {
      console.info(`delegate: swept stale delegations (failed=${failed}, timed_out=${timedOut})`);
    }
  }, intervalMs);
  timer.unref();

  return () => clearInterval(timer);
}
