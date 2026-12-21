import { describe, expect, it } from "vitest";
import { alerts, delegations } from "../db/schema.js";
import { createTestDb } from "../db/test-helpers.js";
import {
  cancelRunningDelegation,
  getLatestDelegation,
  markDispatchFailed,
  markDispatched,
  markManualDelegation,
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
    expect(recordDelegationOutcome(db, alert.id, outcome, "done", null)).toBe(true);
    expect(getLatestDelegation(db, alert.id)).toMatchObject({ state: "finished", outcome, summary: "done" });
  });

  it("does not record an outcome for a delegation that isn't running", () => {
    const db = createTestDb();
    const alert = startManualDelegation(db);
    expect(recordDelegationOutcome(db, alert.id, "resolved", "done", null)).toBe(false);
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
