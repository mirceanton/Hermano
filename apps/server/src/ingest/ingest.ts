import { and, count, desc, eq, isNotNull, isNull, lte } from "drizzle-orm";
import { outcomeIs, type WebhookIngestResult } from "@hermano/shared";
import type { Config } from "../config.js";
import type { DbClient } from "../db/client.js";
import {
  alertTriggers,
  alerts,
  delegationRules,
  delegations,
  type AlertRow,
} from "../db/schema.js";
import { cancelWaitingForResolvedAlert, dispatch } from "../delegate/delegate.js";
import { delegateByRule } from "../delegate/lifecycle.js";
import { getLatestDelegation } from "../delegate/queries.js";
import { defaultProfileName } from "../profiles/config.js";
import { notifyRecurrence, notifyUnmanagedFiring, notifyUnmanagedResolved } from "../pushover/notify.js";
import { matchRule } from "../rules/matcher.js";
import { isZeroTimestamp, type WebhookAlert, type WebhookPayload } from "./payload.js";

/**
 * Takes in what happens to alerts, whether Alertmanager's webhook says so (processWebhook) or
 * the reconciler finds out (resolveMissingAlerts). Each change is stored first, and then sets off
 * what follows from it: the run of a new delegation, the end of one that waits for nothing
 * anymore, and notifications. Those can't be undone, so they never happen within the transaction,
 * and they go on by themselves, so nobody has to wait for them.
 *
 * Every alert is on its own: if one fails, that is logged, and the others are still handled.
 */

export interface IngestResult extends WebhookIngestResult {
  /** The alerts that something went wrong with. They are in none of the other counts. */
  failed: number;
}

// The transaction callback's own parameter type, derived structurally so
// this file doesn't need to know drizzle's internal transaction class name.
type IngestTx = Parameters<Parameters<DbClient["transaction"]>[0]>[0];

/**
 * Handles every alert in payload, in its order: firing alerts are
 * deduplicated by fingerprint among currently-active episodes (each
 * notification also logs an alert_triggers row instead of just
 * incrementing a counter), and resolved alerts are marked resolved in
 * place. The same payload may come again, as Alertmanager retries one that had a failure.
 * Then nothing is delegated or resolved twice, but a firing alert is counted once more, like with any repeated notification.
 */
export function processWebhook(db: DbClient, config: Config, payload: WebhookPayload): IngestResult {
  const result: IngestResult = { created: 0, updated: 0, resolved: 0, failed: 0 };

  // Nothing is awaited here, so a run started for one alert only gets to do anything once all are
  // handled. If a later one resolves it, the model is never asked.
  for (const wa of payload.alerts) {
    if (!wa.fingerprint) {
      console.warn("ingest: skipping alert with empty fingerprint", wa.labels);
      continue;
    }

    try {
      result[wa.status === "firing" ? takeFiring(db, config, wa) : takeResolved(db, config, wa)]++;
    } catch (err) {
      console.error(`ingest: handling the ${wa.status} alert ${wa.fingerprint} failed`, err);
      result.failed++;
    }
  }

  return result;
}

/**
 * Marks the given alerts resolved, as Alertmanager doesn't list them anymore. It gives no better
 * timestamp for that than "now" (see issue #20). One that a webhook has touched since `asOf`, when
 * Alertmanager was asked, is left alone, so a legitimate concurrent webhook always wins: it'll be
 * reconsidered on the next reconciliation tick instead of being resolved on stale information. Nobody
 * is notified, unlike when Alertmanager itself says that an alert resolved. Returns the alerts that this call resolved.
 */
export function resolveMissingAlerts(db: DbClient, config: Config, missing: AlertRow[], asOf: Date): AlertRow[] {
  return missing.flatMap(({ id, fingerprint }) => {
    try {
      return resolveEpisode(db, config, id, { untouchedSince: asOf }) ?? [];
    } catch (err) {
      console.error(`ingest: resolving the missing alert ${fingerprint} failed`, err);
      return [];
    }
  });
}

/** An alert is firing, for the first time or still. */
function takeFiring(db: DbClient, config: Config, wa: WebhookAlert): "created" | "updated" {
  const { alert, created, newlyPending, newlyUnmanaged, recurrence } = db.transaction((tx) => applyFiring(tx, wa, defaultProfileName(config.profiles)));

  if (newlyPending) dispatch(db, config, [alert]);
  if (newlyUnmanaged) push(db, config, alert, notifyUnmanagedFiring);
  if (recurrence) push(db, config, alert, notifyRecurrence);
  return created ? "created" : "updated";
}

/** Alertmanager says that an alert resolved. */
function takeResolved(db: DbClient, config: Config, wa: WebhookAlert): "resolved" {
  const endsAt = isZeroTimestamp(wa.endsAt) ? new Date() : new Date(wa.endsAt);
  const active = findActiveEpisode(db, wa.fingerprint);

  // Told again about an episode that has already resolved, by a retry or because the reconciler was
  // first. If there is an active episode with another start, that one is newer, and hasn't resolved.
  if (active?.startsAt.getTime() !== new Date(wa.startsAt).getTime() && hasResolvedEpisode(db, wa)) return "resolved";

  if (!active) {
    recordAlreadyResolved(db, wa, endsAt);
    return "resolved";
  }

  const unmanaged = !getLatestDelegation(db, active.id);
  const resolved = resolveEpisode(db, config, active.id, { endsAt });
  // Matches Alertmanager's own resolved notification, for anything that no rule covers.
  if (resolved && unmanaged) push(db, config, resolved, notifyUnmanagedResolved);
  return "resolved";
}

/**
 * Resolves an active episode, whoever found out, and cancels its delegation if that waits for a person
 * or for its turn. This is a simple in-place update: alert_triggers/delegations reference
 * the row by id and need no copying. Returns null, doing nothing, if it isn't active, or was touched after `untouchedSince`.
 */
function resolveEpisode(db: DbClient, config: Config, alertId: number, { endsAt, untouchedSince }: { endsAt?: Date; untouchedSince?: Date }): AlertRow | null {
  const now = new Date();
  const alert = db
    .update(alerts)
    .set({ endsAt: endsAt ?? now, resolvedAt: now, updatedAt: now })
    .where(and(eq(alerts.id, alertId), isNull(alerts.resolvedAt), untouchedSince && lte(alerts.updatedAt, untouchedSince)))
    .returning()
    .get();
  if (!alert) return null;
  cancelWaitingForResolvedAlert(db, config, alert);
  return alert;
}

function push(db: DbClient, config: Config, alert: AlertRow, notify: (db: DbClient, config: Config, alert: AlertRow) => Promise<void>): void {
  void notify(db, config, alert).catch((err) => {
    console.error(`pushover: notifying for alert ${alert.fingerprint} failed`, err);
  });
}

function findActiveEpisode(tx: Pick<DbClient, "select">, fingerprint: string): AlertRow | undefined {
  return tx
    .select()
    .from(alerts)
    .where(and(eq(alerts.fingerprint, fingerprint), isNull(alerts.resolvedAt)))
    .get();
}

/** The fingerprint's most recent episode, active or not — used to look at a resolved episode's history when a brand-new one is about to be created. */
function findMostRecentEpisode(tx: IngestTx, fingerprint: string): AlertRow | undefined {
  return tx.select().from(alerts).where(eq(alerts.fingerprint, fingerprint)).orderBy(desc(alerts.id)).limit(1).get();
}

/** Whether the episode that a notification is about is known to have resolved: it has the same start. */
function hasResolvedEpisode(db: DbClient, wa: WebhookAlert): boolean {
  const episode = db
    .select({ id: alerts.id })
    .from(alerts)
    .where(and(eq(alerts.fingerprint, wa.fingerprint), eq(alerts.startsAt, new Date(wa.startsAt)), isNotNull(alerts.resolvedAt)))
    .get();
  return episode !== undefined;
}

function applyFiring(
  tx: IngestTx,
  wa: WebhookAlert,
  defaultProfile: string | null,
): { alert: AlertRow; created: boolean; newlyPending: boolean; newlyUnmanaged: boolean; recurrence: boolean } {
  const now = new Date();
  const labels = wa.labels;
  const annotations = wa.annotations;

  const enabledRules = tx.select().from(delegationRules).where(eq(delegationRules.enabled, true)).all();

  const existing = findActiveEpisode(tx, wa.fingerprint);
  // Only looked up when !existing (a brand-new episode is about to be
  // created) — this is the fingerprint's last episode, which must already
  // be resolved since we just confirmed there's no active one.
  const priorEpisode = existing ? undefined : findMostRecentEpisode(tx, wa.fingerprint);

  let alert: AlertRow;
  let created: boolean;
  if (!existing) {
    alert = tx
      .insert(alerts)
      .values({
        fingerprint: wa.fingerprint,
        alertName: labels["alertname"] ?? "",
        severity: labels["severity"] ?? "",
        labels,
        annotations,
        generatorUrl: wa.generatorURL,
        startsAt: new Date(wa.startsAt),
        createdAt: now,
        updatedAt: now,
      })
      .returning()
      .get();
    created = true;
  } else {
    alert = tx
      .update(alerts)
      .set({
        labels,
        annotations,
        severity: labels["severity"] ?? "",
        // Alertmanager can move it, and takeResolved() tells episodes apart by it.
        startsAt: new Date(wa.startsAt),
        updatedAt: now,
      })
      .where(eq(alerts.id, existing.id))
      .returning()
      .get();
    created = false;
  }

  const trigger = tx
    .insert(alertTriggers)
    .values({ alertId: alert.id, firedAt: now, createdAt: now })
    .returning()
    .get();

  const { value: delegationCount } = tx
    .select({ value: count() })
    .from(delegations)
    .where(eq(delegations.alertId, alert.id))
    .get()!;

  let newlyPending = false;
  if (delegationCount === 0) {
    const rule = matchRule(labels, enabledRules);
    if (rule) {
      delegateByRule(tx, trigger, rule, defaultProfile);
      newlyPending = true;
    }
  }

  const newlyUnmanaged = created && delegationCount === 0 && !newlyPending;

  // Recurrence: this firing notification arrives even though the most
  // relevant prior delegation (this episode's own, if it's still active
  // and already resolved or mitigated by the agent; otherwise the immediately-preceding
  // episode's, if this is a brand-new one) already reads "resolved" or "mitigated" —
  // the fix apparently didn't hold.
  const relevantPriorDelegation = created
    ? priorEpisode
      ? getLatestDelegation(tx, priorEpisode.id)
      : undefined
    : getLatestDelegation(tx, alert.id);
  const recurrence = outcomeIs("claimsFix", relevantPriorDelegation?.outcome);

  return { alert, created, newlyPending, newlyUnmanaged, recurrence };
}

/**
 * We never saw this alert firing (e.g. a restart in between): still
 * record it as an already-resolved episode on a best-effort basis
 * instead of dropping it. There's nothing left to delegate, and no
 * meaningful "was it managed?" story to tell, so nothing follows from it.
 */
function recordAlreadyResolved(db: DbClient, { fingerprint, labels, annotations, generatorURL, startsAt }: WebhookAlert, endsAt: Date): void {
  const now = new Date();
  db.insert(alerts)
    .values({
      fingerprint,
      alertName: labels["alertname"] ?? "",
      severity: labels["severity"] ?? "",
      labels,
      annotations,
      generatorUrl: generatorURL,
      startsAt: new Date(startsAt),
      endsAt,
      resolvedAt: now,
      createdAt: now,
      updatedAt: now,
    })
    .run();
}
