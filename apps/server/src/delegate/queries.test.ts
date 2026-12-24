import { eq } from "drizzle-orm";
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
  markAwaitingInput,
  markResumed,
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

const TIMEOUTS = { dispatchTimeoutMs: 60_000, awaitingInputTimeoutMs: 60_000 };

describe("delegation state transitions", () => {
  it("starts pending with no outcome", () => {
    const db = createTestDb();
    const alert = startManualDelegation(db);
    expect(getLatestDelegation(db, alert.id)).toMatchObject({ state: "pending", outcome: null });
  });

  it("snapshots yolo on a manual delegation only when asked", () => {
    const db = createTestDb();
    const plain = startManualDelegation(db);
    expect(getLatestDelegation(db, plain.id)!.ruleSnapshot).toEqual({ name: "manual" });

    const otherDb = createTestDb();
    const yolo = createAlert(otherDb);
    markManualDelegation(otherDb, yolo.id, { yolo: true });
    expect(getLatestDelegation(otherDb, yolo.id)!.ruleSnapshot).toEqual({ name: "manual", yolo: true });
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
    sweepStaleDelegations(db, 60_000, TIMEOUTS);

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

  it("the sweeper honours a delegation's own timeouts over the global ones", () => {
    const db = createTestDb();
    const old = new Date(Date.now() - 3_600_000);
    const base = { delegatedAt: old, createdAt: old };
    const running = (fp: string, ruleSnapshot: { name: string; dispatchTimeoutMs?: number }) => {
      const alert = createAlert(db, fp);
      db.insert(delegations).values({ ...base, ruleSnapshot, alertId: alert.id, state: "running", runId: fp, dispatchedAt: old }).run();
      return alert;
    };
    const waiting = (fp: string, ruleSnapshot: { name: string; awaitingInputTimeoutMs?: number }) => {
      const alert = createAlert(db, fp);
      db.insert(delegations).values({ ...base, ruleSnapshot, alertId: alert.id, state: "awaiting_input", runId: fp, dispatchedAt: old, awaitingSince: old }).run();
      return alert;
    };
    const longRun = running("fp-long-run", { name: "slow", dispatchTimeoutMs: 7_200_000 });
    const shortRun = running("fp-short-run", { name: "fast", dispatchTimeoutMs: 1_000 });
    const globalRun = running("fp-global-run", { name: "plain" });
    const longWait = waiting("fp-long-wait", { name: "slow", awaitingInputTimeoutMs: 7_200_000 });
    const globalWait = waiting("fp-global-wait", { name: "plain" });

    // The global timeouts (30m) have passed for everything but what a rule gave more time.
    const result = sweepStaleDelegations(db, 60_000, { dispatchTimeoutMs: 1_800_000, awaitingInputTimeoutMs: 1_800_000 });

    expect(result).toEqual({ failed: 0, timedOut: 3 });
    expect(getLatestDelegation(db, longRun.id)!.state).toBe("running");
    expect(getLatestDelegation(db, shortRun.id)).toMatchObject({ state: "finished", outcome: "timed_out" });
    expect(getLatestDelegation(db, globalRun.id)).toMatchObject({ state: "finished", outcome: "timed_out" });
    expect(getLatestDelegation(db, longWait.id)!.state).toBe("awaiting_input");
    expect(getLatestDelegation(db, globalWait.id)).toMatchObject({ state: "finished", outcome: "timed_out" });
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

    expect(sweepStaleDelegations(db, 60_000, TIMEOUTS)).toEqual({ failed: 1, timedOut: 1 });
    expect(getLatestDelegation(db, pendingAlert.id)).toMatchObject({ state: "finished", outcome: "dispatch_failed" });
    expect(getLatestDelegation(db, runningAlert.id)).toMatchObject({ state: "finished", outcome: "timed_out" });
  });

  it("the sweeper leaves delegations to the built-in agent alone while they are pending or wait for a slot", () => {
    const db = createTestDb();
    const old = new Date(Date.now() - 3_600_000);
    const base = { ruleSnapshot: { name: "rule", profile: "sre" }, delegatedAt: old, createdAt: old };
    db.insert(delegations).values({ ...base, alertId: createAlert(db, "fp-pending").id, state: "pending" }).run();
    db.insert(delegations).values({ ...base, alertId: createAlert(db, "fp-queued").id, state: "running", dispatchedAt: old, queuedSince: new Date() }).run();
    db.insert(delegations).values({ ...base, alertId: createAlert(db, "fp-running").id, state: "running", dispatchedAt: old }).run();

    expect(sweepStaleDelegations(db, 60_000, TIMEOUTS)).toEqual({ failed: 0, timedOut: 1 });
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

describe("awaiting input", () => {
  function runningDelegation(db: ReturnType<typeof createTestDb>, fingerprint: string, dispatchedAgoMs = 0) {
    const alert = createAlert(db, fingerprint);
    const dispatchedAt = new Date(Date.now() - dispatchedAgoMs);
    return db
      .insert(delegations)
      .values({ alertId: alert.id, ruleSnapshot: { name: "manual" }, state: "running", runId: "run-1", delegatedAt: dispatchedAt, dispatchedAt, createdAt: dispatchedAt })
      .returning()
      .get();
  }

  it("moves a running delegation to awaiting_input once, and back to running, adding the wait to the paused time", () => {
    const db = createTestDb();
    const { id, alertId } = runningDelegation(db, "fp1");

    expect(markAwaitingInput(db, id)).toBe(true);
    expect(markAwaitingInput(db, id)).toBe(false);
    expect(getLatestDelegation(db, alertId)).toMatchObject({ state: "awaiting_input", awaitingSince: expect.any(Date) });

    db.update(delegations).set({ awaitingSince: new Date(Date.now() - 5_000) }).where(eq(delegations.id, id)).run();
    expect(markResumed(db, id)).toBe(true);
    expect(markResumed(db, id)).toBe(false);
    const resumed = getLatestDelegation(db, alertId)!;
    expect(resumed).toMatchObject({ state: "running", awaitingSince: null });
    expect(resumed.dispatchPausedMs).toBeGreaterThanOrEqual(5_000);
  });

  it("the sweeper doesn't count the waiting time against the dispatch timeout, but does time out a long wait", () => {
    const db = createTestDb();
    // Dispatched an hour ago, but spent 59 of its minutes waiting: one minute of running time.
    const fresh = runningDelegation(db, "fp-fresh", 3_600_000);
    db.update(delegations).set({ dispatchPausedMs: 59 * 60_000 }).where(eq(delegations.id, fresh.id)).run();
    const stale = runningDelegation(db, "fp-stale", 3_600_000);
    const waited = runningDelegation(db, "fp-waited");
    markAwaitingInput(db, waited.id);
    db.update(delegations).set({ awaitingSince: new Date(Date.now() - 3_600_000) }).where(eq(delegations.id, waited.id)).run();
    const waiting = runningDelegation(db, "fp-waiting");
    markAwaitingInput(db, waiting.id);

    const result = sweepStaleDelegations(db, 60_000, { dispatchTimeoutMs: 30 * 60_000, awaitingInputTimeoutMs: 30 * 60_000 });

    expect(result.timedOut).toBe(2);
    expect(getLatestDelegation(db, fresh.alertId)?.state).toBe("running");
    expect(getLatestDelegation(db, stale.alertId)).toMatchObject({ state: "finished", outcome: "timed_out" });
    expect(getLatestDelegation(db, waited.alertId)).toMatchObject({ state: "finished", outcome: "timed_out" });
    expect(getLatestDelegation(db, waiting.alertId)?.state).toBe("awaiting_input");
  });
});
