import { isNotNull } from "drizzle-orm";
import type { RuleUsage, RunUsage, UsageStats } from "@hermano/shared";
import type { DbClient } from "../db/client.js";
import { delegationRules, delegations, type DelegationRow } from "../db/schema.js";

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

const average = (values: number[]) => (values.length === 0 ? null : Math.round(values.reduce((a, b) => a + b, 0) / values.length));
const sum = (values: Array<number | null>) => values.reduce<number | null>((total, value) => (value == null ? total : (total ?? 0) + value), null);

function summarize(runs: DelegationRow[]): RunUsage {
  // Averages are over finished runs only, so that one that has just started doesn't pull them down.
  const finished = runs.filter((run) => run.state === "finished");
  const runTimes = finished.map(activeRunTimeMs).filter((ms) => ms != null);
  return {
    runs: runs.length,
    inputTokens: sum(runs.map((run) => run.inputTokens)),
    outputTokens: sum(runs.map((run) => run.outputTokens)),
    totalTokens: sum(runs.map((run) => run.totalTokens)),
    avgTokensPerRun: average(finished.map((run) => run.totalTokens).filter((tokens) => tokens != null)),
    tokensIncomplete: runs.some((run) => run.tokensIncomplete),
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
    ...summarize(group),
  }));
  byRule.sort((a, b) => (b.totalTokens ?? 0) - (a.totalTokens ?? 0) || b.runs - a.runs);

  return { total: summarize(runs), byRule };
}
