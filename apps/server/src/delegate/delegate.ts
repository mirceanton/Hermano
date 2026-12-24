import { asc, eq, inArray } from "drizzle-orm";
import type { Config } from "../config.js";
import type { DbClient } from "../db/client.js";
import { alerts, delegations, type AlertRow, type DelegationRow } from "../db/schema.js";
import { getAlertById } from "../alerts/queries.js";
import { getRule } from "../rules/queries.js";
import { notifyAwaitingInput, notifyDelegationOutcome } from "../pushover/notify.js";
import { effectiveDispatchConfig, effectivePublicUrl } from "../settings/effective.js";
import { getSettingsRow } from "../settings/queries.js";
import { runDelegation, stopRun, type BuiltinRunOptions } from "./builtin.js";
import { countAlertTriggers, markCancelled, getLatestDelegation, NoCancellableDelegationError, sweepStaleDelegations } from "./queries.js";
import { effectiveMessageTemplate, renderMessageTemplate, templateVariables } from "./template.js";

/** The summary of a delegation cancelled because its alert resolved before the run started. */
const UNSTARTED_SUMMARY = "alert resolved before the run started";
/** The summary of one cancelled because its alert resolved while it waited for a person. */
const UNANSWERED_SUMMARY = "alert resolved before input was given";
/** How often the stale-delegation sweeper runs. */
const SWEEP_INTERVAL_MS = 60_000;

/** What runs are started with. The timeouts come from the env override, else the Settings page, with a Pushover notification on every outcome and every question. */
function runOptions(db: DbClient, config: Config): Omit<BuiltinRunOptions, "renderPrompt" | "resumed"> & Required<Pick<BuiltinRunOptions, "onOutcome">> {
  return {
    timeouts: () => effectiveDispatchConfig(config, getSettingsRow(db)),
    limits: config.limits,
    parallelRuns: config.parallelRuns,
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

/** Starts a run for the pending delegation of each alert, as soon as there is a slot for it. Returns immediately. */
export function dispatch(db: DbClient, config: Config, alertsToDispatch: AlertRow[]): void {
  for (const alert of alertsToDispatch) {
    const delegation = getLatestDelegation(db, alert.id);
    if (delegation) startDelegation(db, config, alert, delegation);
  }
}

/** Starts, or after a restart resumes, the run of a delegation, which goes on by itself. */
function startDelegation(db: DbClient, config: Config, alert: AlertRow, delegation: DelegationRow, resumed = false): void {
  // Only rendered once the run starts: the alert and the settings may change while it waits for its turn.
  const renderPrompt = () => renderDelegationBody(db, config, getAlertById(db, alert.id) ?? alert, delegation);
  void runDelegation(db, config.profiles, alert, delegation, { ...runOptions(db, config), renderPrompt, resumed }).catch((err) => {
    console.error(`delegate: unexpected error running alert ${alert.fingerprint}`, err);
  });
}

/** Renders the message body from the effective template: the matching rule's override (as it was at match time if the rule is gone), else the Settings-page default, else the built-in. */
function renderDelegationBody(db: DbClient, config: Config, alert: AlertRow, delegation: DelegationRow): string {
  const settings = getSettingsRow(db);
  const rule = delegation.ruleId != null ? getRule(db, delegation.ruleId) : null;
  const template = effectiveMessageTemplate(rule ? rule.messageTemplate : delegation.ruleSnapshot.messageTemplate, settings.messageTemplate);
  const vars = templateVariables(alert, {
    timesFired: countAlertTriggers(db, alert.id),
    ruleName: delegation.ruleSnapshot.name,
    publicUrl: effectivePublicUrl(config, settings),
  });
  return renderMessageTemplate(template, vars);
}

/**
 * Cancels an alert's delegation and stops its run, with whatever request it has
 * in flight, even if it is still waiting for a slot or connecting to its MCP
 * servers. Throws NoCancellableDelegationError if the alert's latest delegation
 * has finished or there is none (nothing to cancel): callers map that to a 409.
 */
export function cancelDelegation(db: DbClient, alertId: number): void {
  const delegation = getLatestDelegation(db, alertId);
  if (!delegation || !markCancelled(db, delegation.id, "cancelled by user")) throw new NoCancellableDelegationError();
  stopRun(delegation.id);
}

/**
 * Continues the delegations that hadn't finished when the server last stopped:
 * runs from their last saved step, with their original deadline (dispatch time + dispatch
 * timeout + time spent waiting, or when it started waiting + the awaiting-input
 * timeout; not restarted), and those that hadn't started yet from the beginning, as far as there are slots: the runs that had
 * one when the server stopped get theirs back first, then the oldest delegations. Like dispatch(), it
 * returns immediately and the runs go on by themselves.
 */
export function resumeRunningDelegations(db: DbClient, config: Config): void {
  const rows = db
    .select({ delegation: delegations, alert: alerts })
    .from(delegations)
    .innerJoin(alerts, eq(delegations.alertId, alerts.id))
    .where(inArray(delegations.state, ["pending", "running", "awaiting_input"]))
    .orderBy(asc(delegations.delegatedAt), asc(delegations.id))
    .all();
  const hadSlot = ({ delegation }: (typeof rows)[number]) => delegation.state === "running" && !delegation.queuedSince;

  for (const { delegation, alert } of [...rows.filter(hadSlot), ...rows.filter((row) => !hadSlot(row))]) {
    if (cancelIfResolvedMeanwhile(db, alert, delegation)) continue;
    console.info(`delegate: resuming the ${delegation.state} run for ${alert.fingerprint}`);
    startDelegation(db, config, alert, delegation, true);
  }
}

/**
 * Cancels a delegation if its alert resolved before the run started, or
 * while it waited for input but Hermano stopped before cancelling it (see
 * cancelWaitingForResolvedAlerts). A run that only asked after its alert resolved keeps waiting.
 */
function cancelIfResolvedMeanwhile(db: DbClient, alert: AlertRow, { id, state, awaitingSince }: DelegationRow): boolean {
  if (!alert.resolvedAt) return false;
  if (state === "pending") markCancelled(db, id, UNSTARTED_SUMMARY);
  else if (state === "awaiting_input" && awaitingSince && alert.resolvedAt >= awaitingSince) markCancelled(db, id, UNANSWERED_SUMMARY);
  else return false;
  console.info(`delegate: cancelled delegation ${id}, its alert ${alert.fingerprint} resolved`);
  return true;
}

/**
 * Cancels the delegations of resolved alerts that were waiting for input: with
 * the alert gone there's nothing left to act on, so the answer is moot. Each
 * becomes `cancelled` ("alert resolved before input was given") and its run is
 * stopped. So do those whose run hasn't started, most likely because it is queued. Delegations that are still running
 * are left alone — the agent keeps working on a resolved alert. That includes a run
 * that waits for a slot after an answer: a person has just told it to go on.
 */
export function cancelWaitingForResolvedAlerts(db: DbClient, config: Config, resolvedAlerts: AlertRow[]): void {
  const { onOutcome } = runOptions(db, config);
  for (const alert of resolvedAlerts) {
    const delegation = getLatestDelegation(db, alert.id);
    if (delegation?.state !== "pending" && delegation?.state !== "awaiting_input") continue;
    const summary = delegation.state === "pending" ? UNSTARTED_SUMMARY : UNANSWERED_SUMMARY;
    markCancelled(db, delegation.id, summary);
    stopRun(delegation.id);
    console.info(`delegate: cancelled ${delegation.state} delegation ${delegation.id}, its alert ${alert.fingerprint} resolved`);
    onOutcome(alert, "cancelled", summary);
  }
}

/**
 * Periodically marks delegations stuck "running" (past dispatchTimeout, not counting time awaiting input or a slot)
 * or "awaiting_input" (past the awaiting-input timeout) as timed_out, notifies about them and stops
 * their runs. In normal operation a run keeps to its own deadline; this matters as
 * a safety net, and when a timeout is shortened meanwhile: the timeouts are resolved
 * fresh (env override, else Settings-page value, else default) on every
 * tick, so a Settings-page change is picked up within one interval, not
 * just at boot. Returns a stop function.
 */
export function startSweeper(db: DbClient, config: Config, { intervalMs = SWEEP_INTERVAL_MS }: { intervalMs?: number } = {}): () => void {
  const timer = setInterval(() => {
    const { timeouts, onOutcome } = runOptions(db, config);
    const swept = sweepStaleDelegations(db, timeouts());
    for (const row of swept) {
      stopRun(row.id);
      const alert = getAlertById(db, row.alertId);
      if (alert) onOutcome(alert, "timed_out", row.summary ?? "");
    }
    if (swept.length > 0) console.info(`delegate: swept stale delegations (timed_out=${swept.length})`);
  }, intervalMs);
  timer.unref();

  return () => clearInterval(timer);
}
