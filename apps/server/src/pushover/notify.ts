import type { Config } from "../config.js";
import type { DbClient } from "../db/client.js";
import type { AlertRow } from "../db/schema.js";
import type { DelegationOutcome } from "@hermano/shared";
import { settingsInForce, type SettingsInForce } from "../settings/effective.js";
import { PushoverClient, type PushoverPriority } from "./client.js";

function truncate(s: string, max: number): string {
  const trimmed = s.trim();
  return trimmed.length > max ? trimmed.slice(0, max - 1) + "…" : trimmed;
}

function alertUrl(publicUrl: string, alert: AlertRow): string {
  return `${publicUrl}/alerts/${alert.id}`;
}

function delegationUrl(publicUrl: string, delegationId: number): string {
  return `${publicUrl}/delegations/${delegationId}`;
}

function resolvePushover(db: DbClient, config: Config): Pick<SettingsInForce, "pushover" | "publicUrl"> & { client: PushoverClient } {
  const { pushover, publicUrl } = settingsInForce(db, config);
  return { pushover, publicUrl, client: new PushoverClient({ apiToken: pushover.apiToken, userKey: pushover.userKey }) };
}

/** An alert just started firing and matches no delegation rule — nobody (human or agent) is on it. */
export async function notifyUnmanagedFiring(db: DbClient, config: Config, alert: AlertRow): Promise<void> {
  const { client, publicUrl } = resolvePushover(db, config);
  if (!client.enabled()) return;

  const summary = alert.annotations.summary;
  await client.send({
    title: `🔥 ${alert.alertName}`,
    message: [
      `Severity: ${alert.severity || "unknown"}`,
      summary ? truncate(summary, 400) : null,
      "No delegation rule matches this alert — nobody's watching it.",
    ]
      .filter((line): line is string => Boolean(line))
      .join("\n"),
    priority: 0,
    url: alertUrl(publicUrl, alert),
    urlTitle: "View in Hermano",
  });
}

/** An unmanaged alert (see above) has resolved — mirrors AlertManager's own resolved notification. */
export async function notifyUnmanagedResolved(db: DbClient, config: Config, alert: AlertRow): Promise<void> {
  const { client, publicUrl } = resolvePushover(db, config);
  if (!client.enabled()) return;

  await client.send({
    title: `✅ ${alert.alertName} resolved`,
    message: `Severity: ${alert.severity || "unknown"}`,
    priority: -1,
    url: alertUrl(publicUrl, alert),
    urlTitle: "View in Hermano",
  });
}

/**
 * An alert fired again after the agent resolved or mitigated it
 * — either the same episode never actually stopped firing, or it resolved
 * and a brand-new episode started later. Either way, the fix didn't hold.
 */
export async function notifyRecurrence(db: DbClient, config: Config, alert: AlertRow): Promise<void> {
  const { client, publicUrl } = resolvePushover(db, config);
  if (!client.enabled()) return;

  await client.send({
    title: `⚠️ ${alert.alertName} fired again`,
    message: "The agent resolved or mitigated this alert earlier, and it has started firing again. See Hermano for the full history.",
    priority: 1,
    url: alertUrl(publicUrl, alert),
    urlTitle: "View in Hermano",
  });
}

/** The optional sections of an outcome the agent reported, shown in the notification next to the summary. */
export interface OutcomeDetails {
  rootCause?: string | null | undefined;
  actionsTaken?: string[] | null | undefined;
  followUp?: string | null | undefined;
}

function outcomeMessage(summary: string, details: OutcomeDetails): string {
  const sections = [
    truncate(summary, 500),
    details.rootCause ? `Root cause: ${truncate(details.rootCause, 200)}` : null,
    details.actionsTaken?.length ? `Actions taken:\n${details.actionsTaken.map((a) => `- ${truncate(a, 100)}`).join("\n")}` : null,
    details.followUp ? `Follow-up: ${truncate(details.followUp, 200)}` : null,
  ];
  return truncate(sections.filter((section): section is string => Boolean(section)).join("\n\n"), 1000);
}

interface OutcomePush {
  title: (alertName: string) => string;
  /** Low-priority ones are only sent if notifyOnCompleted is on (default off). */
  priority: PushoverPriority;
  /** What the outcome means, shown before the summary. */
  meaning?: string;
}

function needsYou(meaning: string): OutcomePush {
  return { title: (alertName) => `🚨 ${alertName} needs you`, priority: 1, meaning };
}

/** How each outcome is pushed; null for never. */
const OUTCOME_PUSHES: Record<DelegationOutcome, OutcomePush | null> = {
  resolved: { title: (alertName) => `🤖 ${alertName} fixed`, priority: -1 },
  mitigated: { title: (alertName) => `🩹 ${alertName} mitigated`, priority: 0 },
  no_action_needed: { title: (alertName) => `🤖 ${alertName} needs no action`, priority: -1 },
  needs_human: needsYou("The agent needs a human to deal with this alert."),
  failed: needsYou("The agent failed to fix this alert."),
  timed_out: needsYou("The agent timed out trying to fix this alert."),
  limit_exceeded: needsYou("The agent was stopped at a limit before it could fix this alert."),
  // Either you did it yourself, or the alert resolved.
  cancelled: null,
  dispatch_failed: needsYou("The agent couldn't be started, so it did nothing about this alert."),
  unreported: needsYou("The agent finished without reporting an outcome for this alert."),
};

/** A delegation reached an outcome — reported by the agent, or set by Hermano when the task ended. */
export async function notifyDelegationOutcome(
  db: DbClient,
  config: Config,
  alert: AlertRow,
  outcome: DelegationOutcome,
  summary: string,
  details: OutcomeDetails = {},
): Promise<void> {
  const { pushover, client, publicUrl } = resolvePushover(db, config);
  const push = OUTCOME_PUSHES[outcome];
  if (!push || (push.priority < 0 && !pushover.notifyOnCompleted)) return;
  if (!client.enabled()) return;

  const message = outcomeMessage(summary, details);
  await client.send({
    title: push.title(alert.alertName),
    message: push.meaning ? `${push.meaning}\n\n${message}` : message,
    priority: push.priority,
    url: alertUrl(publicUrl, alert),
    urlTitle: "View in Hermano",
  });
}

/** Longer questions are cut. */
export const AWAITING_INPUT_MAX_LENGTH = 500;

/**
 * The agent paused a delegation to ask a question. Always pushed at high priority,
 * linking to the delegation's page, where it can be answered. Called when a delegation
 * moves into the `awaiting_input` state.
 */
export async function notifyAwaitingInput(db: DbClient, config: Config, alert: AlertRow, delegationId: number, question: string): Promise<void> {
  const { client, publicUrl } = resolvePushover(db, config);
  if (!client.enabled()) return;

  await client.send({
    title: `❓ ${alert.alertName} needs your input`,
    message: `The agent is waiting for your reply.\n\n${truncate(question, AWAITING_INPUT_MAX_LENGTH)}`,
    priority: 1,
    url: delegationUrl(publicUrl, delegationId),
    urlTitle: "Reply in Hermano",
  });
}
