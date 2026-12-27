import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import type { DelegationOutcome, OverviewStats } from "@hermano/shared";
import { createTestDb } from "../../db/test-helpers.js";
import { alerts, delegations } from "../../db/schema.js";
import { registerOverviewRoute } from "./overview.js";

describe("the overview's stats", () => {
  it.each<[DelegationOutcome, number, number]>([
    ["resolved", 0, 1],
    ["mitigated", 0, 1],
    ["no_action_needed", 0, 1],
    ["needs_human", 1, 0],
    ["failed", 1, 0],
    ["timed_out", 1, 0],
    ["limit_exceeded", 1, 0],
    ["cancelled", 1, 0],
    ["dispatch_failed", 1, 0],
    ["unreported", 1, 0],
  ])("count an active alert whose delegation ended as %s %i times as needing attention", async (outcome, failedActive, successRate) => {
    const db = createTestDb();
    const now = new Date();
    const alert = db
      .insert(alerts)
      .values({ fingerprint: "fp", alertName: "Disk", severity: "", labels: {}, annotations: {}, generatorUrl: "", startsAt: now, createdAt: now, updatedAt: now })
      .returning()
      .get();
    db.insert(delegations).values({ alertId: alert.id, ruleSnapshot: { name: "manual" }, state: "finished", outcome, delegatedAt: now, createdAt: now }).run();
    const app = Fastify();
    registerOverviewRoute(app, db);

    const stats = (await app.inject({ url: "/api/overview" })).json<OverviewStats>();

    expect(stats).toMatchObject({ failedActive, successRate });
    expect(stats.outcomeCounts[outcome]).toBe(1);
  });
});
