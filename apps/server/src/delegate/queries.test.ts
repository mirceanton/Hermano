import { eq } from "drizzle-orm";
import type { DelegationOutcome, DelegationState } from "@hermano/shared";
import { describe, expect, it } from "vitest";
import { alerts, delegations } from "../db/schema.js";
import { createTestDb } from "../db/test-helpers.js";
import {
  getDelegationStats,
  getLatestDelegation,
  finishWithReport,
  markDispatchFailed,
  markCancelled,
  markRunStarted,
  markManualDelegation,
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
  return getLatestDelegation(db, alert.id)!;
}

const TIMEOUTS = { dispatchTimeoutMs: 60_000, awaitingInputTimeoutMs: 60_000 };

describe("delegation state transitions", () => {
  it("starts pending with no outcome", () => {
    const db = createTestDb();
    expect(startManualDelegation(db)).toMatchObject({ state: "pending", outcome: null });
  });

  it("snapshots yolo on a manual delegation only when asked", () => {
    const db = createTestDb();
    const plain = startManualDelegation(db);
    expect(plain.ruleSnapshot).toEqual({ name: "manual" });

    const otherDb = createTestDb();
    const yolo = createAlert(otherDb);
    markManualDelegation(otherDb, yolo.id, { yolo: true });
    expect(getLatestDelegation(otherDb, yolo.id)!.ruleSnapshot).toEqual({ name: "manual", yolo: true });
  });

  it("pending -> running on dispatch", () => {
    const db = createTestDb();
    const { id, alertId } = startManualDelegation(db);
    markRunStarted(db, id);
    expect(getLatestDelegation(db, alertId)).toMatchObject({ state: "running", outcome: null });
  });

  it("pending -> finished/dispatch_failed when dispatch fails", () => {
    const db = createTestDb();
    const { id, alertId } = startManualDelegation(db);
    markDispatchFailed(db, id, "boom");
    expect(getLatestDelegation(db, alertId)).toMatchObject({ state: "finished", outcome: "dispatch_failed", summary: "boom" });
  });

  it.each(["resolved", "failed", "timed_out"] as const)("running -> finished/%s when the run ends", (outcome) => {
    const db = createTestDb();
    const { id, alertId } = startManualDelegation(db);
    markRunStarted(db, id);
    expect(recordDelegationOutcome(db, id, outcome, "done")).toBe(true);
    expect(getLatestDelegation(db, alertId)).toMatchObject({ state: "finished", outcome, summary: "done" });
  });

  it("does not record an outcome for a delegation that isn't running", () => {
    const db = createTestDb();
    const { id, alertId } = startManualDelegation(db);
    expect(recordDelegationOutcome(db, id, "resolved", "done")).toBe(false);
    expect(getLatestDelegation(db, alertId)).toMatchObject({ state: "pending", outcome: null });
  });

  it("running -> finished/cancelled on cancel, and a second cancel has nothing to cancel", () => {
    const db = createTestDb();
    const { id, alertId } = startManualDelegation(db);
    markRunStarted(db, id);
    expect(markCancelled(db, id, "cancelled by user")).toBe(true);
    expect(getLatestDelegation(db, alertId)).toMatchObject({ state: "finished", outcome: "cancelled" });
    expect(markCancelled(db, id, "again")).toBe(false);
  });

  it("the first outcome of a delegation stands", () => {
    const db = createTestDb();
    const { id, alertId } = startManualDelegation(db);
    markRunStarted(db, id);
    expect(finishWithReport(db, id, { outcome: "mitigated", summary: "scaled up", actionsTaken: [] })).toBe(true);

    expect(finishWithReport(db, id, { outcome: "failed", summary: "no" })).toBe(false);
    expect(recordDelegationOutcome(db, id, "unreported", "no report")).toBe(false);
    expect(markDispatchFailed(db, id, "boom")).toBe(false);
    expect(markCancelled(db, id, "cancelled by user")).toBe(false);
    expect(getLatestDelegation(db, alertId)).toMatchObject({ outcome: "mitigated", summary: "scaled up", actionsTaken: null });
  });

  it("the sweeper honours a delegation's own timeouts over the global ones", () => {
    const db = createTestDb();
    const old = new Date(Date.now() - 3_600_000);
    const base = { delegatedAt: old, createdAt: old };
    const running = (fp: string, ruleSnapshot: { name: string; dispatchTimeoutMs?: number }) => {
      const alert = createAlert(db, fp);
      db.insert(delegations).values({ ...base, ruleSnapshot, alertId: alert.id, state: "running", dispatchedAt: old }).run();
      return alert;
    };
    const waiting = (fp: string, ruleSnapshot: { name: string; awaitingInputTimeoutMs?: number }) => {
      const alert = createAlert(db, fp);
      db.insert(delegations).values({ ...base, ruleSnapshot, alertId: alert.id, state: "awaiting_input", dispatchedAt: old, awaitingSince: old }).run();
      return alert;
    };
    const longRun = running("fp-long-run", { name: "slow", dispatchTimeoutMs: 7_200_000 });
    const shortRun = running("fp-short-run", { name: "fast", dispatchTimeoutMs: 1_000 });
    const globalRun = running("fp-global-run", { name: "plain" });
    const longWait = waiting("fp-long-wait", { name: "slow", awaitingInputTimeoutMs: 7_200_000 });
    const globalWait = waiting("fp-global-wait", { name: "plain" });

    // The global timeouts (30m) have passed for everything but what a rule gave more time.
    const result = sweepStaleDelegations(db, { dispatchTimeoutMs: 1_800_000, awaitingInputTimeoutMs: 1_800_000 });

    expect(result.map((row) => row.alertId).sort()).toEqual([shortRun.id, globalRun.id, globalWait.id]);
    expect(getLatestDelegation(db, longRun.id)!.state).toBe("running");
    expect(getLatestDelegation(db, shortRun.id)).toMatchObject({ state: "finished", outcome: "timed_out" });
    expect(getLatestDelegation(db, globalRun.id)).toMatchObject({ state: "finished", outcome: "timed_out" });
    expect(getLatestDelegation(db, longWait.id)!.state).toBe("awaiting_input");
    expect(getLatestDelegation(db, globalWait.id)).toMatchObject({ state: "finished", outcome: "timed_out" });
  });

  it("the sweeper leaves delegations alone while they are pending or wait for a slot", () => {
    const db = createTestDb();
    const old = new Date(Date.now() - 3_600_000);
    const base = { ruleSnapshot: { name: "rule", profile: "sre" }, delegatedAt: old, createdAt: old };
    db.insert(delegations).values({ ...base, alertId: createAlert(db, "fp-pending").id, state: "pending" }).run();
    db.insert(delegations).values({ ...base, alertId: createAlert(db, "fp-queued").id, state: "running", dispatchedAt: old, queuedSince: new Date() }).run();
    db.insert(delegations).values({ ...base, alertId: createAlert(db, "fp-running").id, state: "running", dispatchedAt: old }).run();

    expect(sweepStaleDelegations(db, TIMEOUTS)).toMatchObject([{ outcome: "timed_out", summary: "gave up waiting for the agent to finish" }]);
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

describe("awaiting input", () => {
  function runningDelegation(db: ReturnType<typeof createTestDb>, fingerprint: string, dispatchedAgoMs = 0) {
    const alert = createAlert(db, fingerprint);
    const dispatchedAt = new Date(Date.now() - dispatchedAgoMs);
    return db
      .insert(delegations)
      .values({ alertId: alert.id, ruleSnapshot: { name: "manual" }, state: "running", delegatedAt: dispatchedAt, dispatchedAt, createdAt: dispatchedAt })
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

    const result = sweepStaleDelegations(db, { dispatchTimeoutMs: 30 * 60_000, awaitingInputTimeoutMs: 30 * 60_000 });

    expect(result).toHaveLength(2);
    expect(getLatestDelegation(db, fresh.alertId)?.state).toBe("running");
    expect(getLatestDelegation(db, stale.alertId)).toMatchObject({ state: "finished", outcome: "timed_out" });
    expect(getLatestDelegation(db, waited.alertId)).toMatchObject({ state: "finished", outcome: "timed_out" });
    expect(getLatestDelegation(db, waiting.alertId)?.state).toBe("awaiting_input");
  });
});
