import type { Config, PushoverConfig } from "../config.js";
import type { DbClient } from "../db/client.js";
import type { AlertRow } from "../db/schema.js";
import type { DelegationOutcome } from "@hermano/shared";
import { effectivePublicUrl, effectivePushoverConfig } from "../settings/effective.js";
import { getSettingsRow } from "../settings/queries.js";
import { PushoverClient } from "./client.js";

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

function resolvePushover(db: DbClient, config: Config): { pushover: PushoverConfig; client: PushoverClient; publicUrl: string } {
  const settings = getSettingsRow(db);
  const pushover = effectivePushoverConfig(config, settings);
  return {
    pushover,
    client: new PushoverClient({ apiToken: pushover.apiToken, userKey: pushover.userKey }),
    publicUrl: effectivePublicUrl(config, settings),
  };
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

/**
 * A delegation reached an outcome — reported by the agent, or set by Hermano
 * when the task ended. "cancelled" is never notified; "resolved" and
 * "no_action_needed" are skipped unless notifyOnCompleted is on (default off).
 */
export async function notifyDelegationOutcome(
  db: DbClient,
  config: Config,
  alert: AlertRow,
  outcome: DelegationOutcome,
  summary: string,
  details: OutcomeDetails = {},
): Promise<void> {
  const { pushover, client, publicUrl } = resolvePushover(db, config);
  if (outcome === "cancelled") return;
  const quiet = outcome === "resolved" || outcome === "no_action_needed";
  if (quiet && !pushover.notifyOnCompleted) return;
  if (!client.enabled()) return;

  const message = outcomeMessage(summary, details);
  if (quiet) {
    await client.send({
      title: outcome === "resolved" ? `🤖 ${alert.alertName} fixed` : `🤖 ${alert.alertName} needs no action`,
      message,
      priority: -1,
      url: alertUrl(publicUrl, alert),
      urlTitle: "View in Hermano",
    });
    return;
  }

  if (outcome === "mitigated") {
    await client.send({
      title: `🩹 ${alert.alertName} mitigated`,
      message,
      priority: 0,
      url: alertUrl(publicUrl, alert),
      urlTitle: "View in Hermano",
    });
    return;
  }

  const label = {
    needs_human: "needs a human to deal with this alert",
    timed_out: "timed out trying to fix this alert",
    limit_exceeded: "was stopped at a limit before it could fix this alert",
    unreported: "finished without reporting an outcome for this alert",
  }[outcome as string] ?? "failed to fix this alert";
  await client.send({
    title: `🚨 ${alert.alertName} needs you`,
    message: `The agent ${label}.\n\n${message}`,
    priority: 1,
    url: alertUrl(publicUrl, alert),
    urlTitle: "View in Hermano",
  });
}

/** Longer questions are cut. */
export const AWAITING_INPUT_MAX_LENGTH = 500;

/**
 * The agent paused a delegation to ask a question. Always pushed at high priority,
 * linking to the delegation's chat view, which has the reply box. Called when a delegation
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
