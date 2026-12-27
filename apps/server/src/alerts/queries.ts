import { and, asc, count, desc, eq, inArray, isNotNull, isNull, ne, or, sql, type SQL } from "drizzle-orm";
import {
  DELEGATION_OUTCOMES,
  outcomeIs,
  type AlertDetail,
  type AlertHandling,
  type AlertHistoryPage,
  type AlertHistorySort,
  type AlertListItem,
  type AlertTrigger,
  type Delegation,
  type LatestDelegationSummary,
  type PendingInput,
  type RelatedEpisode,
  type TimelineEvent,
} from "@hermano/shared";
import type { Config } from "../config.js";
import type { DbClient } from "../db/client.js";
import { containsText, equalsIgnoringCase } from "../db/search.js";
import { alerts, delegationEntries, delegations, type AlertRow, type AlertTriggerRow, type DelegationEntryRow, type DelegationRow } from "../db/schema.js";
import { delegationDeadline } from "../delegate/lifecycle.js";
import { getAlertTriggers, getDelegationsForAlert, getLastToolName, getLatestDelegation, latestDelegationId, manualRoute } from "../delegate/queries.js";
import { slotShortage } from "../delegate/slots.js";
import { defaultProfileName } from "../profiles/config.js";
import { callsAwaitingInput, explanationOf, toRequests } from "../run/requests.js";
import { settingsInForce } from "../settings/effective.js";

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

function toPendingInput(db: DbClient, config: Config, d: DelegationRow): PendingInput | null {
  if (d.state !== "awaiting_input") return null;
  const calls = callsAwaitingInput(db, d.id);
  return {
    requests: toRequests(calls),
    // They are all of the same turn: the next one is only requested once these are answered.
    explanation: calls[0] ? explanationOf(db, calls[0]) : null,
    // Never Infinity, which JSON doesn't have: only a delegation that waits for a slot or hasn't started has no deadline, and one that awaits input has started and gave up its slot without waiting for another.
    answerBy: delegationDeadline(d, settingsInForce(db, config).timeouts),
  };
}

function toLatestDelegationSummary(db: DbClient, config: Config, d: DelegationRow): LatestDelegationSummary {
  return {
    id: d.id,
    // The database clears it when the rule is deleted.
    ruleId: d.ruleId,
    state: d.state,
    waitingForSlot: slotShortage(db, d),
    outcome: d.outcome,
    ruleName: d.ruleSnapshot.name,
    summary: d.summary,
    followUp: d.followUp,
    lastTool: d.state === "finished" ? null : getLastToolName(db, d.id),
    pendingInput: toPendingInput(db, config, d),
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

function toAlertListItem(db: DbClient, config: Config, alert: AlertRow): AlertListItem {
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
    latestDelegation: latest ? toLatestDelegationSummary(db, config, latest) : null,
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
export function listActiveAlerts(db: DbClient, config: Config): AlertListItem[] {
  const rows = db.select().from(alerts).where(isNull(alerts.resolvedAt)).orderBy(desc(alerts.updatedAt)).all();
  return rows.map((row) => toAlertListItem(db, config, row));
}

const ALERT_HANDLINGS: readonly AlertHandling[] = ["agent", "unsolved", "not_delegated"];

export function isAlertHandling(value: unknown): value is AlertHandling {
  return (ALERT_HANDLINGS as readonly unknown[]).includes(value);
}

/** What a query over alerts, joined with the latest delegation of each, selects as how the alert was handled. */
function handlingOf(): SQL<AlertHandling> {
  const successful = DELEGATION_OUTCOMES.filter((outcome) => outcomeIs("successful", outcome));
  return sql`case when ${delegations.id} is null then 'not_delegated' when ${inArray(delegations.outcome, successful)} then 'agent' else 'unsolved' end`;
}

/** The outcomes in the order in which they are listed to people, then delegations that have none yet, then alerts never delegated. */
function outcomeRank(): SQL {
  const ranks = DELEGATION_OUTCOMES.map((outcome, i) => sql`when ${outcome} then ${i}`);
  const unfinished = DELEGATION_OUTCOMES.length;
  return sql`case when ${delegations.id} is null then ${unfinished + 1} else case ${delegations.outcome} ${sql.join(ranks, sql` `)} else ${unfinished} end end`;
}

const summaryAnnotation = sql`json_extract(${alerts.annotations}, '$.summary')`;

/** What each sort goes by, over the same join as handlingOf(). */
const HISTORY_SORTS: Record<AlertHistorySort, SQL> = {
  // As the alert is titled to people: by its summary, if it has one that isn't blank.
  alert: sql`unicode_lower(coalesce(nullif(trim(${summaryAnnotation}, ${" \t\r\n"}), ''), ${alerts.alertName}))`,
  outcome: outcomeRank(),
  resolved: sql`${alerts.resolvedAt}`,
  lasted: sql`coalesce(${alerts.endsAt}, ${alerts.resolvedAt}) - ${alerts.startsAt}`,
};

export function isAlertHistorySort(value: unknown): value is AlertHistorySort {
  return Object.keys(HISTORY_SORTS).some((sort) => sort === value);
}

export interface AlertHistoryFilter {
  severity?: string | undefined;
  /** Part of "<alert name> <label>=<value> <label>=<value>…" or of the summary annotation, whatever the case. */
  search?: string | undefined;
  handling?: AlertHandling | undefined;
  /** When it was resolved, by default. */
  sort?: AlertHistorySort | undefined;
  /** Descending by default. */
  order?: "asc" | "desc" | undefined;
}

/**
 * Resolved alerts (resolvedAt IS NOT NULL) that pass the filter, sorted, paginated. Among equals the newest comes first.
 * `total` counts all that pass it, `handlingCounts` all that would whatever their handling.
 */
export function listResolvedAlerts(
  db: DbClient,
  config: Config,
  page: number,
  { severity, search, handling, sort = "resolved", order = "desc" }: AlertHistoryFilter = {},
): Pick<AlertHistoryPage, "data" | "total" | "handlingCounts"> {
  const labelText = sql`(select coalesce(group_concat(' ' || key || '=' || value, ''), '') from json_each(${alerts.labels}))`;
  const matches = and(
    isNotNull(alerts.resolvedAt),
    severity ? equalsIgnoringCase(alerts.severity, severity) : undefined,
    search ? or(containsText(sql`${alerts.alertName} || ${labelText}`, search), containsText(summaryAnnotation, search)) : undefined,
  );
  const latest = eq(delegations.id, latestDelegationId());

  const handlingCounts: Record<AlertHandling, number> = { agent: 0, unsolved: 0, not_delegated: 0 };
  const counts = db.select({ handling: handlingOf(), value: count() }).from(alerts).leftJoin(delegations, latest).where(matches).groupBy(handlingOf()).all();
  for (const { handling: counted, value } of counts) handlingCounts[counted] = value;
  const total = handling ? handlingCounts[handling] : counts.reduce((sum, { value }) => sum + value, 0);

  const rows = db
    .select({ alert: alerts })
    .from(alerts)
    .leftJoin(delegations, latest)
    .where(and(matches, handling ? eq(handlingOf(), handling) : undefined))
    .orderBy((order === "asc" ? asc : desc)(HISTORY_SORTS[sort]), desc(alerts.id))
    .limit(HISTORY_PAGE_SIZE)
    .offset((page - 1) * HISTORY_PAGE_SIZE)
    .all();
  return { data: rows.map((row) => toAlertListItem(db, config, row.alert)), total, handlingCounts };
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

export function getAlertDetail(db: DbClient, config: Config, id: number): AlertDetail | null {
  const alert = getAlertById(db, id);
  if (!alert) return null;

  const { rule, profile } = manualRoute(db, alert.labels, defaultProfileName(config.profiles));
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
    ...toAlertListItem(db, config, alert),
    triggers: triggers.map(toAlertTrigger),
    delegations: delegationRows.map((row) => toDelegation(db, row)),
    timeline: buildTimeline(triggers, delegationRows, replies),
    relatedEpisodes: getRelatedEpisodes(db, alert),
    manualRoute: { profile, rule: rule && { name: rule.name, enabled: rule.enabled } },
  };
}
