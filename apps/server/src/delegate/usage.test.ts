import { describe, expect, it } from "vitest";
import { createTestDb } from "../db/test-helpers.js";
import { agentRunMessages, agentRuns, alerts, delegationRules, delegations, type NewDelegationRow } from "../db/schema.js";
import { deleteRule } from "../rules/queries.js";
import { getUsageStats } from "./usage.js";

const at = (seconds: number) => new Date(1_700_000_000_000 + seconds * 1000);

function setup() {
  const db = createTestDb();
  const alert = db
    .insert(alerts)
    .values({ fingerprint: "fp", alertName: "Disk", severity: "", labels: {}, annotations: {}, generatorUrl: "", startsAt: at(0), createdAt: at(0), updatedAt: at(0) })
    .returning()
    .get();
  const add = (row: Partial<NewDelegationRow>) =>
    db
      .insert(delegations)
      .values({ alertId: alert.id, ruleSnapshot: { name: "manual", profile: "default" }, state: "finished", outcome: "resolved", delegatedAt: at(0), dispatchedAt: at(0), completedAt: at(60), createdAt: at(0), ...row })
      .returning()
      .get();
  return { db, add };
}

describe("usage stats", () => {
  it("are empty without runs, and ignore delegations that never ran", () => {
    const { db, add } = setup();
    add({ dispatchedAt: null, outcome: "dispatch_failed" });

    expect(getUsageStats(db)).toEqual({
      total: { runs: 0, inputTokens: null, outputTokens: null, totalTokens: null, avgTokensPerRun: null, tokensIncomplete: false, avgTokensIncomplete: false, totalRunTimeMs: 0, avgRunTimeMs: null },
      byRule: [],
    });
  });

  it("add up tokens and run time, averaging over finished runs only", () => {
    const { db, add } = setup();
    add({ inputTokens: 80, outputTokens: 20, totalTokens: 100 });
    add({ inputTokens: 250, outputTokens: 50, totalTokens: 300, completedAt: at(120) });
    add({ state: "running", outcome: null, completedAt: null, inputTokens: 5, outputTokens: 5, totalTokens: 10 });
    // Reported no usage: counts as none towards the token average, which is then a lower bound.
    add({ tokensIncomplete: true, completedAt: at(30) });

    expect(getUsageStats(db).total).toEqual({
      runs: 4,
      inputTokens: 335,
      outputTokens: 75,
      totalTokens: 410,
      avgTokensPerRun: 133,
      tokensIncomplete: true,
      avgTokensIncomplete: true,
      totalRunTimeMs: 210_000,
      avgRunTimeMs: 70_000,
    });
  });

  it.each([
    ["earlier waits", { dispatchPausedMs: 20_000 }],
    ["a wait for input that was never answered", { awaitingSince: at(40) }],
    ["a wait for a slot that never came", { queuedSince: at(40) }],
  ])("leave %s out of the run time", (_name, row) => {
    const { db, add } = setup();
    add(row);

    expect(getUsageStats(db).total.totalRunTimeMs).toBe(40_000);
  });

  it("don't mark the average as incomplete for a run that is still going", () => {
    const { db, add } = setup();
    add({ totalTokens: 100 });
    add({ state: "running", outcome: null, completedAt: null, totalTokens: 10, tokensIncomplete: true });

    expect(getUsageStats(db).total).toMatchObject({ avgTokensPerRun: 100, tokensIncomplete: true, avgTokensIncomplete: false });
  });

  it.each([
    ["that went to an A2A agent", { ruleSnapshot: { name: "manual", agent: "sre-bot" } }, false, true],
    ["that took a turn", {}, true, true],
    ["that never got a turn", {}, false, false],
  ])("treat the usage of a run without token counts %s accordingly", (_name, row, tookTurn, unknown) => {
    const { db, add } = setup();
    const { id } = add(row);
    if (tookTurn) {
      db.insert(agentRuns).values({ delegationId: id, systemPrompt: "p", model: "m", createdAt: at(0) }).run();
      db.insert(agentRunMessages).values({ delegationId: id, kind: "turn", message: { role: "assistant" }, createdAt: at(0) }).run();
    }

    expect(getUsageStats(db).total.tokensIncomplete).toBe(unknown);
  });

  it("leave the run time of runs that an upgrade ended unknown", () => {
    const { db, add } = setup();
    const a2a = { ruleSnapshot: { name: "manual", agent: "sre-bot" }, completedAt: at(300_000) };
    add({ ...a2a, outcome: "cancelled", summary: "cancelled by the upgrade of Hermano, which no longer supports A2A agents; its agent may still be working on it" });
    // Had reported its outcome already, so it kept its summary.
    add({ ...a2a, outcome: "mitigated", summary: "cleaned up" });
    add({ outcome: "cancelled", summary: "abandoned during the move to A2A", ruleSnapshot: { name: "manual" }, completedAt: at(200_000) });
    add({});

    expect(getUsageStats(db).total).toMatchObject({ runs: 4, totalRunTimeMs: 60_000, avgRunTimeMs: 60_000 });
  });

  it("keep the history of a deleted rule together, also from before snapshots had its ID", () => {
    const { db, add } = setup();
    const rule = db.insert(delegationRules).values({ name: "b", matchers: {}, enabled: true, createdAt: at(0), updatedAt: at(0) }).returning().get();
    add({ ruleId: rule.id, ruleSnapshot: { name: "a" } });
    add({ ruleId: rule.id, ruleSnapshot: { id: rule.id, name: "b" } });

    expect(deleteRule(db, rule.id)).toBe(true);

    expect(getUsageStats(db).byRule.map(({ ruleName, runs }) => [ruleName, runs])).toEqual([["b", 2]]);
  });

  it("group by rule across renames and deletion, biggest token user first", () => {
    const { db, add } = setup();
    const rule = db.insert(delegationRules).values({ name: "new name", matchers: {}, enabled: true, createdAt: at(0), updatedAt: at(0) }).returning().get();
    add({ ruleId: rule.id, ruleSnapshot: { id: rule.id, name: "old name" }, totalTokens: 50 });
    add({ ruleId: rule.id, ruleSnapshot: { id: rule.id, name: "new name" }, totalTokens: 50 });
    add({ ruleSnapshot: { id: 99, name: "deleted" }, totalTokens: 500 });
    add({ totalTokens: 1 });

    expect(getUsageStats(db).byRule.map(({ ruleName, runs, totalTokens }) => [ruleName, runs, totalTokens])).toEqual([
      ["deleted", 1, 500],
      ["new name", 2, 100],
      ["manual", 1, 1],
    ]);
  });
});
