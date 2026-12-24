import { eq, isNotNull } from "drizzle-orm";
import type { RuleUsage, RunUsage, UsageStats } from "@hermano/shared";
import type { DbClient } from "../db/client.js";
import { agentRunMessages, delegationRules, delegations, type DelegationRow } from "../db/schema.js";

/**
 * How long the agent worked on a finished run: from dispatch to completion, without the waits for
 * a person or a slot. Null while it is running.
 */
export function activeRunTimeMs({ dispatchedAt, completedAt, dispatchPausedMs, awaitingSince, queuedSince }: DelegationRow): number | null {
  if (!dispatchedAt || !completedAt) return null;
  // A wait that was still open when the delegation ended isn't in dispatchPausedMs: finishing leaves its start in place.
  const openSince = awaitingSince ?? queuedSince;
  const openWaitMs = openSince ? Math.max(0, completedAt.getTime() - openSince.getTime()) : 0;
  return Math.max(0, completedAt.getTime() - dispatchedAt.getTime() - dispatchPausedMs - openWaitMs);
}

// The summaries of the delegations that an upgrade ended (migrations 0006 and 0024).
const ENDED_BY_UPGRADE = [
  "abandoned during the move to A2A",
  "cancelled by the upgrade of Hermano, which no longer supports A2A agents; its agent may still be working on it",
];

/**
 * Finds the runs that an upgrade ended. They were completed at the time of the upgrade, so how long they ran is unknown.
 * One whose agent had already reported an outcome kept its summary, but was completed at the same moment as the others.
 */
function endedByUpgrade(runs: DelegationRow[]): (run: DelegationRow) => boolean {
  const noted = (run: DelegationRow) => !run.ruleSnapshot.profile && ENDED_BY_UPGRADE.includes(run.summary ?? "");
  const upgrades = new Set(runs.filter(noted).map((run) => run.completedAt?.getTime()));
  return (run) => !run.ruleSnapshot.profile && upgrades.has(run.completedAt?.getTime());
}

/**
 * Finds the runs that used tokens that aren't counted: the gateway left some out, or the run is from before they were
 * recorded. The latter went to an A2A agent (no profile), or took a turn of the model and still have no count.
 */
function unknownUsage(db: DbClient): (run: DelegationRow) => boolean {
  const turns = db.selectDistinct({ id: agentRunMessages.delegationId }).from(agentRunMessages).where(eq(agentRunMessages.kind, "turn")).all();
  const tookTurns = new Set(turns.map((turn) => turn.id));
  return (run) => run.tokensIncomplete || (run.totalTokens == null && (tookTurns.has(run.id) || (!run.ruleSnapshot.profile && run.outcome !== "dispatch_failed")));
}

const average = (values: number[]) => (values.length === 0 ? null : Math.round(values.reduce((a, b) => a + b, 0) / values.length));
const sum = (values: Array<number | null>) => values.reduce<number | null>((total, value) => (value == null ? total : (total ?? 0) + value), null);

type RunCheck = (run: DelegationRow) => boolean;

function summarize(runs: DelegationRow[], isEndedByUpgrade: RunCheck, hasUnknownUsage: RunCheck): RunUsage {
  // Averages are over finished runs only, so that one that has just started doesn't pull them down.
  const finished = runs.filter((run) => run.state === "finished");
  const runTimes = finished.filter((run) => !isEndedByUpgrade(run)).map(activeRunTimeMs).filter((ms) => ms != null);
  const finishedTokens = sum(finished.map((run) => run.totalTokens));
  return {
    runs: runs.length,
    inputTokens: sum(runs.map((run) => run.inputTokens)),
    outputTokens: sum(runs.map((run) => run.outputTokens)),
    totalTokens: sum(runs.map((run) => run.totalTokens)),
    // Unknown usage counts as none, so that an average marked as incomplete is still a lower bound.
    avgTokensPerRun: finishedTokens == null ? null : Math.round(finishedTokens / finished.length),
    tokensIncomplete: runs.some(hasUnknownUsage),
    avgTokensIncomplete: finished.some(hasUnknownUsage),
    totalRunTimeMs: runTimes.reduce((a, b) => a + b, 0),
    avgRunTimeMs: average(runTimes),
  };
}

/** The rule a run belongs to, which may have been renamed or deleted since. All manual delegations are one group. */
function groupKey({ ruleSnapshot, ruleId }: DelegationRow): string {
  const id = ruleSnapshot.id ?? ruleId;
  return id == null ? `name:${ruleSnapshot.name}` : `id:${id}`;
}

/** Tokens and run time of every run that was started, in total and per rule, the rule that used the most tokens first. */
export function getUsageStats(db: DbClient): UsageStats {
  // A delegation that was never dispatched never ran.
  const runs = db.select().from(delegations).where(isNotNull(delegations.dispatchedAt)).orderBy(delegations.id).all();
  const ruleNames = new Map(db.select({ id: delegationRules.id, name: delegationRules.name }).from(delegationRules).all().map((rule) => [`id:${rule.id}`, rule.name]));

  const checks = [endedByUpgrade(runs), unknownUsage(db)] as const;

  const groups = new Map<string, DelegationRow[]>();
  for (const run of runs) {
    const key = groupKey(run);
    const group = groups.get(key);
    if (group) group.push(run);
    else groups.set(key, [run]);
  }

  const byRule: RuleUsage[] = [...groups].map(([key, group]) => ({
    key,
    // The rule's current name; for one that is gone, the name it had on its latest run.
    ruleName: ruleNames.get(key) ?? group.at(-1)!.ruleSnapshot.name,
    ...summarize(group, ...checks),
  }));
  byRule.sort((a, b) => (b.totalTokens ?? 0) - (a.totalTokens ?? 0) || b.runs - a.runs);

  return { total: summarize(runs, ...checks), byRule };
}
