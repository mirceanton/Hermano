import { and, count, desc, eq, inArray, isNotNull, isNull, ne, sql } from "drizzle-orm";
import type {
  AlertDetail,
  AlertListItem,
  AlertTrigger,
  Delegation,
  LatestDelegationSummary,
  RelatedEpisode,
  TimelineEvent,
} from "@hermano/shared";
import type { DbClient } from "../db/client.js";
import { containsText, equalsIgnoringCase } from "../db/search.js";
import { alerts, delegationEntries, type AlertRow, type AlertTriggerRow, type DelegationEntryRow, type DelegationRow } from "../db/schema.js";
import { slotShortage } from "../delegate/slots.js";
import { getAlertTriggers, getDelegationsForAlert, getLatestDelegation, manualRoute } from "../delegate/queries.js";

export const HISTORY_PAGE_SIZE = 25;

export function toDelegation(db: DbClient, d: DelegationRow): Delegation {
  return {
    id: d.id,
    alertId: d.alertId,
    triggerId: d.triggerId,
    ruleId: d.ruleId,
    rule: d.ruleSnapshot,
    yolo: d.ruleSnapshot.yolo === true || d.yoloBy != null,
    state: d.state,
    waitingForSlot: slotShortage(db, d),
    outcome: d.outcome,
    runId: d.runId,
    delegatedAt: d.delegatedAt.getTime(),
    dispatchedAt: d.dispatchedAt ? d.dispatchedAt.getTime() : null,
    completedAt: d.completedAt ? d.completedAt.getTime() : null,
    summary: d.summary,
    rootCause: d.rootCause,
    actionsTaken: d.actionsTaken,
    followUp: d.followUp,
    inputTokens: d.inputTokens,
    outputTokens: d.outputTokens,
    totalTokens: d.totalTokens,
    tokensIncomplete: d.tokensIncomplete,
    createdAt: d.createdAt.getTime(),
  };
}

function toLatestDelegationSummary(db: DbClient, d: DelegationRow): LatestDelegationSummary {
  return {
    id: d.id,
    state: d.state,
    waitingForSlot: slotShortage(db, d),
    outcome: d.outcome,
    ruleName: d.ruleSnapshot.name,
    summary: d.summary,
    runId: d.runId,
    delegatedAt: d.delegatedAt.getTime(),
    dispatchedAt: d.dispatchedAt ? d.dispatchedAt.getTime() : null,
    completedAt: d.completedAt ? d.completedAt.getTime() : null,
  };
}

function toAlertTrigger(t: AlertTriggerRow): AlertTrigger {
  return { id: t.id, alertId: t.alertId, firedAt: t.firedAt.getTime(), createdAt: t.createdAt.getTime() };
}

/** How many episodes (active or resolved) share this fingerprint — 1 for an alert that has never recurred. */
function countEpisodesForFingerprint(db: DbClient, fingerprint: string): number {
  return db.select({ value: count() }).from(alerts).where(eq(alerts.fingerprint, fingerprint)).get()!.value;
}

export function toAlertListItem(db: DbClient, alert: AlertRow): AlertListItem {
  const triggers = getAlertTriggers(db, alert.id);
  const latest = getLatestDelegation(db, alert.id);

  return {
    id: alert.id,
    fingerprint: alert.fingerprint,
    alertName: alert.alertName,
    severity: alert.severity,
    labels: alert.labels,
    annotations: alert.annotations,
    generatorUrl: alert.generatorUrl,
    startsAt: alert.startsAt.getTime(),
    endsAt: alert.endsAt ? alert.endsAt.getTime() : null,
    resolvedAt: alert.resolvedAt ? alert.resolvedAt.getTime() : null,
    createdAt: alert.createdAt.getTime(),
    updatedAt: alert.updatedAt.getTime(),
    timesFired: triggers.length,
    firstFiredAt: triggers.length > 0 ? triggers[0]!.firedAt.getTime() : null,
    lastFiredAt: triggers.length > 0 ? triggers[triggers.length - 1]!.firedAt.getTime() : null,
    latestDelegation: latest ? toLatestDelegationSummary(db, latest) : null,
    episodeCount: countEpisodesForFingerprint(db, alert.fingerprint),
  };
}

/** Every other episode sharing this alert's fingerprint, most recent first — lets the detail page link recurrences of the same underlying alert together. */
function getRelatedEpisodes(db: DbClient, alert: AlertRow): RelatedEpisode[] {
  const rows = db
    .select()
    .from(alerts)
    .where(and(eq(alerts.fingerprint, alert.fingerprint), ne(alerts.id, alert.id)))
    .orderBy(desc(alerts.startsAt))
    .all();

  return rows.map((row) => {
    const latest = getLatestDelegation(db, row.id);
    return {
      id: row.id,
      startsAt: row.startsAt.getTime(),
      resolvedAt: row.resolvedAt ? row.resolvedAt.getTime() : null,
      timesFired: getAlertTriggers(db, row.id).length,
      latestDelegationState: latest ? latest.state : null,
      latestDelegationWaitingForSlot: latest ? slotShortage(db, latest) : null,
      latestDelegationOutcome: latest ? latest.outcome : null,
    };
  });
}

/** Every currently-firing alert, most recently updated first. Unpaginated — the active-alert count is always small at this app's scale. */
export function listActiveAlerts(db: DbClient): AlertListItem[] {
  const rows = db.select().from(alerts).where(isNull(alerts.resolvedAt)).orderBy(desc(alerts.updatedAt)).all();
  return rows.map((row) => toAlertListItem(db, row));
}

export interface AlertHistoryFilter {
  severity?: string | undefined;
  /** Part of "<alert name> <label>=<value> <label>=<value>…", whatever the case. */
  search?: string | undefined;
}

/** Resolved alerts (resolvedAt IS NOT NULL) that pass the filter, most recently resolved first, paginated. `total` counts all that pass it. */
export function listResolvedAlerts(db: DbClient, page: number, { severity, search }: AlertHistoryFilter = {}): { data: AlertListItem[]; total: number } {
  const labelText = sql`(select coalesce(group_concat(' ' || key || '=' || value, ''), '') from json_each(${alerts.labels}))`;
  const matches = and(
    isNotNull(alerts.resolvedAt),
    severity ? equalsIgnoringCase(alerts.severity, severity) : undefined,
    search ? containsText(sql`${alerts.alertName} || ${labelText}`, search) : undefined,
  );
  const total = db.select({ value: count() }).from(alerts).where(matches).get()!.value;
  const rows = db
    .select()
    .from(alerts)
    .where(matches)
    .orderBy(desc(alerts.resolvedAt))
    .limit(HISTORY_PAGE_SIZE)
    .offset((page - 1) * HISTORY_PAGE_SIZE)
    .all();
  return { data: rows.map((row) => toAlertListItem(db, row)), total };
}

/** Merges an alert's firing history with its delegation lifecycle events into one chronological list. */
function buildTimeline(triggers: AlertTriggerRow[], delegations: DelegationRow[], replies: DelegationEntryRow[]): TimelineEvent[] {
  const events: TimelineEvent[] = [];

  triggers.forEach((t, i) => {
    events.push({ at: t.firedAt.getTime(), label: i === 0 ? "First fired" : "Fired again" });
  });

  for (const d of delegations) {
    const rule = d.ruleSnapshot.name === "manual" ? "a manual delegation" : d.ruleSnapshot.name;
    const agentName = d.ruleSnapshot.agent ?? d.ruleSnapshot.profile;
    const agent = agentName ? ` → ${agentName}` : "";
    if (d.delegatedAt) events.push({ at: d.delegatedAt.getTime(), label: `Delegated to ${rule}${agent}` });
    if (d.dispatchedAt) events.push({ at: d.dispatchedAt.getTime(), label: "Dispatched to agent" });
    if (d.completedAt) events.push({ at: d.completedAt.getTime(), label: `Agent ${delegationLabel(d.outcome)}` });
  }

  for (const reply of replies) {
    events.push({ at: reply.at.getTime(), label: `Reply to the agent from ${reply.author ?? "unknown"}` });
  }

  return events.sort((a, b) => a.at - b.at);
}

function delegationLabel(outcome: DelegationRow["outcome"]): string {
  return outcome ? outcome.replaceAll("_", " ") : "finished";
}

export function getAlertById(db: DbClient, id: number): AlertRow | null {
  return db.select().from(alerts).where(eq(alerts.id, id)).get() ?? null;
}

/** The most recently updated alert, firing or resolved. */
export function getLatestAlert(db: DbClient): AlertRow | null {
  return db.select().from(alerts).orderBy(desc(alerts.updatedAt), desc(alerts.id)).limit(1).get() ?? null;
}

/** `defaultProfile` names the config file's default profile, if any. */
export function getAlertDetail(db: DbClient, id: number, defaultProfile: string | null = null): AlertDetail | null {
  const alert = getAlertById(db, id);
  if (!alert) return null;

  const { rule, profile } = manualRoute(db, alert.labels, defaultProfile);
  const triggers = getAlertTriggers(db, alert.id);
  const delegationRows = getDelegationsForAlert(db, alert.id);
  const replies = delegationRows.length
    ? db
        .select()
        .from(delegationEntries)
        .where(and(inArray(delegationEntries.delegationId, delegationRows.map((d) => d.id)), eq(delegationEntries.kind, "reply")))
        .all()
    : [];

  return {
    ...toAlertListItem(db, alert),
    triggers: triggers.map(toAlertTrigger),
    delegations: delegationRows.map((row) => toDelegation(db, row)),
    timeline: buildTimeline(triggers, delegationRows, replies),
    relatedEpisodes: getRelatedEpisodes(db, alert),
    manualRoute: { profile, rule: rule && { name: rule.name, enabled: rule.enabled } },
  };
}
