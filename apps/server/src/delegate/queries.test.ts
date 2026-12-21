import type { DelegationOutcome, DelegationState } from "@hermano/shared";
import { describe, expect, it } from "vitest";
import { alerts, delegations } from "../db/schema.js";
import { createTestDb } from "../db/test-helpers.js";
import {
  cancelRunningDelegation,
  getDelegationStats,
  getLatestDelegation,
  markDispatchFailed,
  markDispatched,
  markManualDelegation,
  recordAgentReport,
  ReportRejectedError,
  NoCancellableDelegationError,
  recordDelegationOutcome,
  sweepStaleDelegations,
} from "./queries.js";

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

function startManualDelegation(db: ReturnType<typeof createTestDb>) {
  const alert = createAlert(db);
  markManualDelegation(db, alert.id);
  return alert;
}

describe("delegation state transitions", () => {
  it("starts pending with no outcome", () => {
    const db = createTestDb();
    const alert = startManualDelegation(db);
    expect(getLatestDelegation(db, alert.id)).toMatchObject({ state: "pending", outcome: null });
  });

  it("pending -> running on dispatch", () => {
    const db = createTestDb();
    const alert = startManualDelegation(db);
    markDispatched(db, alert.id, "run-1");
    expect(getLatestDelegation(db, alert.id)).toMatchObject({ state: "running", outcome: null, runId: "run-1" });
  });

  it("pending -> finished/dispatch_failed when dispatch fails", () => {
    const db = createTestDb();
    const alert = startManualDelegation(db);
    markDispatchFailed(db, alert.id, "boom");
    expect(getLatestDelegation(db, alert.id)).toMatchObject({ state: "finished", outcome: "dispatch_failed", summary: "boom" });
  });

  it.each(["resolved", "failed", "timed_out"] as const)("running -> finished/%s when the run ends", (outcome) => {
    const db = createTestDb();
    const alert = startManualDelegation(db);
    markDispatched(db, alert.id, "run-1");
    expect(recordDelegationOutcome(db, alert.id, outcome, "done")).toBe(true);
    expect(getLatestDelegation(db, alert.id)).toMatchObject({ state: "finished", outcome, summary: "done" });
  });

  it("does not record an outcome for a delegation that isn't running", () => {
    const db = createTestDb();
    const alert = startManualDelegation(db);
    expect(recordDelegationOutcome(db, alert.id, "resolved", "done")).toBe(false);
    expect(getLatestDelegation(db, alert.id)).toMatchObject({ state: "pending", outcome: null });
  });

  it("running -> finished/cancelled on cancel, and a second cancel has nothing to cancel", () => {
    const db = createTestDb();
    const alert = startManualDelegation(db);
    markDispatched(db, alert.id, "run-1");
    cancelRunningDelegation(db, alert.id, "cancelled by user");
    expect(getLatestDelegation(db, alert.id)).toMatchObject({ state: "finished", outcome: "cancelled" });
    expect(() => cancelRunningDelegation(db, alert.id, "again")).toThrow(NoCancellableDelegationError);
  });

  it("a delegation that already holds an agent report keeps it when cancelled or swept", () => {
    const db = createTestDb();
    const cancelled = createAlert(db, "fp-cancelled");
    const swept = createAlert(db, "fp-swept");
    const old = new Date(Date.now() - 3_600_000);
    const base = { ruleSnapshot: { name: "manual" }, delegatedAt: old, createdAt: old, state: "running" as const, dispatchedAt: old };
    const a = db.insert(delegations).values({ ...base, alertId: cancelled.id, runId: "run-1" }).returning().get();
    const b = db.insert(delegations).values({ ...base, alertId: swept.id, runId: "run-2" }).returning().get();
    recordAgentReport(db, a.delegationToken!, { outcome: "resolved", summary: "fixed" });
    recordAgentReport(db, b.delegationToken!, { outcome: "needs_human", summary: "stuck" });

    cancelRunningDelegation(db, cancelled.id, "cancelled by user");
    sweepStaleDelegations(db, 60_000, 60_000);

    expect(getLatestDelegation(db, cancelled.id)).toMatchObject({ state: "finished", outcome: "resolved", summary: "fixed" });
    expect(getLatestDelegation(db, swept.id)).toMatchObject({ state: "finished", outcome: "needs_human", summary: "stuck" });
  });

  it("refuses to record Hermano's own outcome over an agent report, and refuses a second report", () => {
    const db = createTestDb();
    const alert = startManualDelegation(db);
    markDispatched(db, alert.id, "run-1");
    const token = getLatestDelegation(db, alert.id)!.delegationToken!;
    recordAgentReport(db, token, { outcome: "mitigated", summary: "scaled up", actionsTaken: [] });

    expect(recordDelegationOutcome(db, alert.id, "unreported", "no report")).toBe(false);
    expect(() => recordAgentReport(db, token, { outcome: "failed", summary: "no" })).toThrow(ReportRejectedError);
    expect(getLatestDelegation(db, alert.id)).toMatchObject({ outcome: "mitigated", actionsTaken: null });
  });

  it("the sweeper finishes stale pending rows as dispatch_failed and stale running rows as timed_out", () => {
    const db = createTestDb();
    const pendingAlert = createAlert(db, "fp-pending");
    const runningAlert = createAlert(db, "fp-running");
    const old = new Date(Date.now() - 3_600_000);
    const base = { ruleSnapshot: { name: "manual" }, delegatedAt: old, createdAt: old };
    db.insert(delegations).values({ ...base, alertId: pendingAlert.id, state: "pending" }).run();
    db.insert(delegations)
      .values({ ...base, alertId: runningAlert.id, state: "running", runId: "run-1", dispatchedAt: old })
      .run();

    expect(sweepStaleDelegations(db, 60_000, 60_000)).toEqual({ failed: 1, timedOut: 1 });
    expect(getLatestDelegation(db, pendingAlert.id)).toMatchObject({ state: "finished", outcome: "dispatch_failed" });
    expect(getLatestDelegation(db, runningAlert.id)).toMatchObject({ state: "finished", outcome: "timed_out" });
  });
});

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
    for (const outcome of ["resolved", "resolved", "mitigated", "no_action_needed", "failed", "timed_out", "cancelled"] as const) {
      addDelegation(db, id, "finished", outcome);
    }

    const stats = getDelegationStats(db);
    expect(stats.outcomeCounts).toMatchObject({ resolved: 2, mitigated: 1, no_action_needed: 1, failed: 1, timed_out: 1, cancelled: 1 });
    expect(stats.successRate).toBeCloseTo(4 / 7);
  });

  it("ignores outcomes reported by delegations that haven't finished", () => {
    const db = createTestDb();
    const { id } = createAlert(db);
    addDelegation(db, id, "running", "resolved");
    addDelegation(db, id, "awaiting_input", "needs_human");
    addDelegation(db, id, "finished", "failed");

    const stats = getDelegationStats(db);
    expect(stats.outcomeCounts.resolved).toBe(0);
    expect(stats.outcomeCounts.needs_human).toBe(0);
    expect(stats.successRate).toBe(0);
  });

  it("counts delegations awaiting input, whatever outcome they have reported", () => {
    const db = createTestDb();
    const { id } = createAlert(db);
    addDelegation(db, id, "awaiting_input");
    addDelegation(db, id, "awaiting_input", "mitigated");
    addDelegation(db, id, "running");
    addDelegation(db, id, "finished", "resolved");

    expect(getDelegationStats(db).awaitingInput).toBe(2);
  });
});
