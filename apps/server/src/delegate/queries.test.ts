import type { DelegationOutcome, DelegationState } from "@hermano/shared";
import { describe, expect, it } from "vitest";
import { alerts, delegations } from "../db/schema.js";
import { createTestDb } from "../db/test-helpers.js";
import { getDelegationStats } from "./queries.js";

function createAlert(db: ReturnType<typeof createTestDb>, fingerprint = "fp1") {
  const now = new Date();
  return db
    .insert(alerts)
    .values({
      fingerprint,
      alertName: "TestAlert",
      severity: "critical",
      labels: {},
      annotations: {},
      generatorUrl: "",
      startsAt: now,
      createdAt: now,
      updatedAt: now,
    })
    .returning()
    .get();
}

describe("getDelegationStats", () => {
  function addDelegation(
    db: ReturnType<typeof createTestDb>,
    alertId: number,
    state: DelegationState,
    outcome: DelegationOutcome | null = null,
  ) {
    const now = new Date();
    db.insert(delegations)
      .values({ alertId, ruleSnapshot: { name: "manual" }, state, outcome, delegatedAt: now, createdAt: now })
      .run();
  }

  it("is all zero with no success rate when nothing has finished", () => {
    const db = createTestDb();
    expect(getDelegationStats(db)).toEqual({
      outcomeCounts: {
        resolved: 0,
        mitigated: 0,
        no_action_needed: 0,
        needs_human: 0,
        failed: 0,
        timed_out: 0,
        limit_exceeded: 0,
        cancelled: 0,
        dispatch_failed: 0,
        unreported: 0,
      },
      successRate: null,
      awaitingInput: 0,
    });
  });

  it("counts finished delegations per outcome and computes the success rate", () => {
    const db = createTestDb();
    const { id } = createAlert(db);
    for (const outcome of ["resolved", "resolved", "mitigated", "no_action_needed", "failed", "timed_out", "limit_exceeded", "cancelled"] as const) {
      addDelegation(db, id, "finished", outcome);
    }

    const stats = getDelegationStats(db);
    expect(stats.outcomeCounts).toMatchObject({ resolved: 2, mitigated: 1, no_action_needed: 1, failed: 1, timed_out: 1, limit_exceeded: 1, cancelled: 1 });
    expect(stats.successRate).toBeCloseTo(4 / 8);
  });

  it("counts delegations awaiting input", () => {
    const db = createTestDb();
    const { id } = createAlert(db);
    addDelegation(db, id, "awaiting_input");
    addDelegation(db, id, "awaiting_input");
    addDelegation(db, id, "running");
    addDelegation(db, id, "finished", "resolved");

    expect(getDelegationStats(db).awaitingInput).toBe(2);
  });
});
