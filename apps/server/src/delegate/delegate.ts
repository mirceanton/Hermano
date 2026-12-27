import { asc, eq, inArray } from "drizzle-orm";
import type { Config } from "../config.js";
import type { DbClient } from "../db/client.js";
import { alerts, delegations, type AlertRow, type DelegationRow } from "../db/schema.js";
import { getAlertById } from "../alerts/queries.js";
import { getRule } from "../rules/queries.js";
import { notifyAwaitingInput, notifyDelegationOutcome } from "../pushover/notify.js";
import { settingsInForce } from "../settings/effective.js";
import { runDelegation, type BuiltinRunOptions } from "./builtin.js";
import { alertResolved, cancelByUser, cancelIfResolvedMeanwhile, endOverdue, UNFINISHED_STATES, type OnOutcome } from "./lifecycle.js";
import { countAlertTriggers, getLatestDelegation } from "./queries.js";
import { renderMessageTemplate, templateVariables } from "./template.js";

/** How often the stale-delegation sweeper runs. */
const SWEEP_INTERVAL_MS = 60_000;

/** Notifies about outcomes through Pushover, whatever ended the delegation. */
function outcomeNotifier(db: DbClient, config: Config): OnOutcome {
  return (alert, ended) => {
    void notifyDelegationOutcome(db, config, alert, ended.outcome!, ended.summary ?? "", ended).catch((err) => {
      console.error(`pushover: notifying delegation outcome failed for ${alert.fingerprint}`, err);
    });
  };
}

/** What runs are started with. The timeouts come from the env override, else the Settings page, with a Pushover notification on every outcome and every question. */
function runOptions(db: DbClient, config: Config): Omit<BuiltinRunOptions, "renderPrompt" | "resumed"> {
  return {
    timeouts: () => settingsInForce(db, config).timeouts,
    limits: config.limits,
    parallelRuns: config.parallelRuns,
    onOutcome: outcomeNotifier(db, config),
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
  const { messageTemplate, publicUrl } = settingsInForce(db, config);
  const rule = delegation.ruleId != null ? getRule(db, delegation.ruleId) : null;
  const ruleTemplate = rule ? rule.messageTemplate : delegation.ruleSnapshot.messageTemplate;
  const vars = templateVariables(alert, {
    timesFired: countAlertTriggers(db, alert.id),
    ruleName: delegation.ruleSnapshot.name,
    publicUrl,
  });
  return renderMessageTemplate(ruleTemplate?.trim() ? ruleTemplate : messageTemplate, vars);
}

/**
 * Cancels an alert's delegation and stops its run, with whatever request it has
 * in flight, even if it is still waiting for a slot or connecting to its MCP
 * servers. Throws NoCancellableDelegationError if the alert's latest delegation
 * has finished or there is none (nothing to cancel): callers map that to a 409.
 */
export function cancelDelegation(db: DbClient, config: Config, alertId: number): void {
  cancelByUser(db, alertId, outcomeNotifier(db, config));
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
    .where(inArray(delegations.state, UNFINISHED_STATES))
    .orderBy(asc(delegations.delegatedAt), asc(delegations.id))
    .all();
  const hadSlot = ({ delegation }: (typeof rows)[number]) => delegation.state === "running" && !delegation.queuedSince;

  for (const { delegation, alert } of [...rows.filter(hadSlot), ...rows.filter((row) => !hadSlot(row))]) {
    if (cancelIfResolvedMeanwhile(db, alert, delegation, outcomeNotifier(db, config))) continue;
    console.info(`delegate: resuming the ${delegation.state} run for ${alert.fingerprint}`);
    startDelegation(db, config, alert, delegation, true);
  }
}

/** Cancels the delegation of an alert that has just resolved, unless its run is at work (see alertResolved). */
export function cancelWaitingForResolvedAlert(db: DbClient, config: Config, alert: AlertRow): void {
  alertResolved(db, alert.id, outcomeNotifier(db, config));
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
    endOverdue(db, timeouts(), onOutcome);
  }, intervalMs);
  timer.unref();

  return () => clearInterval(timer);
}
