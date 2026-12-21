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
 * An alert fired again after previously being resolved by the agent
 * — either the same episode never actually stopped firing, or it resolved
 * and a brand-new episode started later. Either way, the fix didn't hold.
 */
export async function notifyRecurrence(db: DbClient, config: Config, alert: AlertRow): Promise<void> {
  const { client, publicUrl } = resolvePushover(db, config);
  if (!client.enabled()) return;

  await client.send({
    title: `⚠️ ${alert.alertName} fired again`,
    message: "This alert was previously marked fixed by the agent and has started firing again. See Hermano for the full history.",
    priority: 1,
    url: alertUrl(publicUrl, alert),
    urlTitle: "View in Hermano",
  });
}

/** A delegation reached a terminal outcome. "cancelled" is never notified, and "resolved" is skipped unless notifyOnCompleted is on (default off). */
export async function notifyDelegationOutcome(
  db: DbClient,
  config: Config,
  alert: AlertRow,
  outcome: DelegationOutcome,
  summary: string,
): Promise<void> {
  const { pushover, client, publicUrl } = resolvePushover(db, config);
  if (outcome === "cancelled") return;
  if (outcome === "resolved" && !pushover.notifyOnCompleted) return;
  if (!client.enabled()) return;

  if (outcome === "resolved") {
    await client.send({
      title: `🤖 ${alert.alertName} fixed`,
      message: truncate(summary, 800),
      priority: -1,
      url: alertUrl(publicUrl, alert),
      urlTitle: "View in Hermano",
    });
    return;
  }

  const label = {
    timed_out: "timed out trying to fix this alert",
    unreported: "finished without reporting an outcome for this alert",
  }[outcome as string] ?? "failed to fix this alert";
  await client.send({
    title: `🚨 ${alert.alertName} needs you`,
    message: `The agent ${label}.\n\n${truncate(summary, 800)}`,
    priority: 1,
    url: alertUrl(publicUrl, alert),
    urlTitle: "View in Hermano",
  });
}
