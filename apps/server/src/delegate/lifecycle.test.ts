import { EventEmitter } from "node:events";
import { eq } from "drizzle-orm";
import type { RuleSnapshot } from "@hermano/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DbClient } from "../db/client.js";
import { alerts, delegations, type DelegationRow, type NewDelegationRow } from "../db/schema.js";
import { createTestDb } from "../db/test-helpers.js";
import { watchDelegation } from "../run/live.js";
import { activeRuns } from "./active-runs.js";
import {
  alertResolved,
  cancelByUser,
  cancelIfResolvedMeanwhile,
  delegateManually,
  delegationDeadline,
  DelegationInFlightError,
  endOverdue,
  NoCancellableDelegationError,
  recordInputGiven,
  recordInputRequested,
  recordQueued,
  recordReport,
  recordRunStarted,
  recordSlotAcquired,
  runEnded,
  type OnOutcome,
  type RunEnding,
} from "./lifecycle.js";
import { getDelegation, getLatestDelegation } from "./queries.js";

const HOUR = 3_600_000;
const TIMEOUTS = { dispatchTimeoutMs: 60_000, awaitingInputTimeoutMs: 60_000 };
const ignore = () => {};

afterEach(() => {
  vi.useRealTimers();
  activeRuns.clear();
});

function createAlert(db: DbClient, fingerprint = "fp1") {
  const now = new Date();
  return db
    .insert(alerts)
    .values({ fingerprint, alertName: "TestAlert", severity: "critical", labels: {}, annotations: {}, generatorUrl: "", startsAt: now, createdAt: now, updatedAt: now })
    .returning()
    .get();
}

function startManualDelegation(db: DbClient) {
  const alert = createAlert(db);
  delegateManually(db, alert.id);
  return getLatestDelegation(db, alert.id)!;
}

let fingerprints = 0;
/** A delegation as it is stored, of an alert of its own. By default its run was started just now. */
function stored(db: DbClient, row: Partial<NewDelegationRow> = {}): DelegationRow {
  const now = new Date();
  return db
    .insert(delegations)
    .values({ alertId: createAlert(db, `stored-${fingerprints++}`).id, ruleSnapshot: { name: "rule" }, state: "running", delegatedAt: now, dispatchedAt: now, createdAt: now, ...row })
    .returning()
    .get();
}

/** Collects what is seen of a delegation from outside: whether its watchers were told, its run was stopped, and which outcomes were passed on. */
function observe({ id }: DelegationRow) {
  const controller = new AbortController();
  activeRuns.set(id, { controller, events: new EventEmitter() });
  const seen = { changes: 0, outcomes: [] as string[], stopped: () => controller.signal.aborted, onOutcome: (alert: { id: number }, ended: DelegationRow) => void seen.outcomes.push(`${alert.id === ended.alertId} ${ended.outcome}: ${ended.summary}`) };
  watchDelegation(id, () => seen.changes++);
  return seen;
}

describe("a delegation made by hand", () => {
  it("starts pending with no outcome", () => {
    expect(startManualDelegation(createTestDb())).toMatchObject({ state: "pending", outcome: null, triggerId: null, ruleId: null });
  });

  it("snapshots yolo only when asked", () => {
    const db = createTestDb();
    expect(startManualDelegation(db).ruleSnapshot).toEqual({ name: "manual" });

    const yolo = createAlert(db, "fp2");
    delegateManually(db, yolo.id, { yolo: true });
    expect(getLatestDelegation(db, yolo.id)!.ruleSnapshot).toEqual({ name: "manual", yolo: true });
  });

  it.each(["pending", "running", "awaiting_input"] as const)("isn't possible while another is %s", (state) => {
    const db = createTestDb();
    const { alertId } = stored(db, { state });
    expect(() => delegateManually(db, alertId)).toThrow(DelegationInFlightError);
    db.update(delegations).set({ state: "finished" }).run();
    expect(delegateManually(db, alertId).id).toBe(alertId);
  });
});

describe("delegation state transitions", () => {
  it("pending -> running on dispatch, once", () => {
    const db = createTestDb();
    const { id } = startManualDelegation(db);
    expect(recordRunStarted(db, id)).toBe(true);
    expect(recordRunStarted(db, id)).toBe(false);
    expect(getDelegation(db, id)).toMatchObject({ state: "running", outcome: null, dispatchedAt: expect.any(Date) });
  });

  it("does not record a report for a delegation that isn't running", () => {
    const db = createTestDb();
    const { id } = startManualDelegation(db);
    expect(recordReport(db, id, { outcome: "resolved", summary: "done" })).toBe(false);
    expect(getDelegation(db, id)).toMatchObject({ state: "pending", outcome: null });
  });

  it("moves a running delegation to awaiting_input once, and back to running, adding the wait to the paused time", () => {
    const db = createTestDb();
    const { id } = stored(db);

    expect(recordInputRequested(db, id)).toBe(true);
    expect(recordInputRequested(db, id)).toBe(false);
    expect(getDelegation(db, id)).toMatchObject({ state: "awaiting_input", awaitingSince: expect.any(Date) });

    db.update(delegations).set({ awaitingSince: new Date(Date.now() - 5_000) }).where(eq(delegations.id, id)).run();
    expect(recordInputGiven(db, id)).toBe(true);
    expect(recordInputGiven(db, id)).toBe(false);
    const resumed = getDelegation(db, id)!;
    expect(resumed).toMatchObject({ state: "running", awaitingSince: null, queuedSince: expect.any(Date) });
    expect(resumed.dispatchPausedMs).toBeGreaterThanOrEqual(5_000);
  });

  it("adds a wait for a slot to the paused time, unless the run hadn't started, and keeps when it began", () => {
    const db = createTestDb();
    const queuedSince = new Date(Date.now() - 5_000);
    const running = stored(db, { queuedSince });
    const pending = stored(db, { state: "pending", dispatchedAt: null, queuedSince });
    for (const { id } of [running, pending]) {
      recordQueued(db, id);
      expect(getDelegation(db, id)!.queuedSince).toEqual(queuedSince);
      recordSlotAcquired(db, id);
      expect(getDelegation(db, id)!.queuedSince).toBeNull();
    }
    expect(getDelegation(db, running.id)!.dispatchPausedMs).toBeGreaterThanOrEqual(5_000);
    expect(getDelegation(db, pending.id)!.dispatchPausedMs).toBe(0);
  });
});

const PAST = new Date(0);
const WAITING = { state: "awaiting_input", awaitingSince: new Date() } as const;
const PENDING = { state: "pending", dispatchedAt: null } as const;

describe("the end of a delegation", () => {
  const over = (ending: RunEnding) => (db: DbClient, { id }: DelegationRow, onOutcome: OnOutcome) => runEnded(db, id, ending, onOutcome);
  const report = (db: DbClient, { id }: DelegationRow, onOutcome: OnOutcome) => {
    db.transaction(() => recordReport(db, id, { outcome: "mitigated", summary: "scaled up" }));
    runEnded(db, id, { type: "reported" }, onOutcome);
  };
  const sweep = (db: DbClient, _: DelegationRow, onOutcome: OnOutcome) => endOverdue(db, TIMEOUTS, onOutcome);
  const cancel = (db: DbClient, { alertId }: DelegationRow, onOutcome: OnOutcome) => cancelByUser(db, alertId, onOutcome);
  const resolve = (db: DbClient, { alertId }: DelegationRow, onOutcome: OnOutcome) => alertResolved(db, alertId, onOutcome);
  const resolvedBefore = (db: DbClient, delegation: DelegationRow, onOutcome: OnOutcome) => {
    const alert = db.update(alerts).set({ resolvedAt: new Date() }).where(eq(alerts.id, delegation.alertId)).returning().get();
    cancelIfResolvedMeanwhile(db, alert, delegation, onOutcome);
  };

  it.each([
    ["the agent reports", {}, report, "mitigated", "scaled up"],
    ["the run ends without a report", {}, over({ type: "unreported", summary: "bye" }), "unreported", "bye"],
    ["the run reaches a limit", {}, over({ type: "limit_exceeded", summary: "3 turns" }), "limit_exceeded", "3 turns"],
    ["the run fails", {}, over({ type: "failed", summary: "boom" }), "failed", "boom"],
    ["the run can't be resumed while it waits for a person", WAITING, over({ type: "failed", summary: "boom" }), "failed", "boom"],
    ["the run can't start", PENDING, over({ type: "failed", summary: "boom" }), "dispatch_failed", "boom"],
    ["the run times out", {}, over({ type: "timed_out", problem: null }), "timed_out", "gave up waiting for the agent to finish"],
    ["the run times out with a problem", {}, over({ type: "timed_out", problem: "down" }), "timed_out", "gave up waiting for the agent to finish. Last problem: down"],
    ["the run times out while it waits for a person", WAITING, over({ type: "timed_out", problem: "down" }), "timed_out", "gave up waiting for input: no reply was given in time"],
    ["the run times out before it starts", PENDING, over({ type: "timed_out", problem: "down" }), "dispatch_failed", "gave up connecting to the MCP servers: the dispatch timeout passed. Last problem: down"],
    ["the sweeper finds it running", { dispatchedAt: PAST }, sweep, "timed_out", "gave up waiting for the agent to finish"],
    ["the sweeper finds it waiting", { ...WAITING, awaitingSince: PAST }, sweep, "timed_out", "gave up waiting for input"],
    ["a person cancels it", {}, cancel, "cancelled", "cancelled by user"],
    ["a person cancels it before it starts", PENDING, cancel, "cancelled", "cancelled by user"],
    ["its alert resolves before it starts", PENDING, resolve, "cancelled", "alert resolved before the run started"],
    ["its alert resolves while it waits for a person", WAITING, resolve, "cancelled", "alert resolved before input was given"],
    ["its alert had resolved before it started", PENDING, resolvedBefore, "cancelled", "alert resolved before the run started"],
    ["its alert had resolved while it waited for a person", WAITING, resolvedBefore, "cancelled", "alert resolved before input was given"],
  ] as const)("is stored, shown to watchers, stops the run and is passed on, once, when %s", (_when, row, happens, outcome, summary) => {
    const db = createTestDb();
    const delegation = stored(db, row);
    const seen = observe(delegation);

    happens(db, delegation, seen.onOutcome);

    expect(getDelegation(db, delegation.id)).toMatchObject({ state: "finished", outcome, summary, completedAt: expect.any(Date) });
    expect({ ...seen, stopped: seen.stopped() }).toMatchObject({ changes: 1, stopped: true, outcomes: [`true ${outcome}: ${summary}`] });
  });

  it("is only its first outcome: whatever happens later changes nothing and is told to nobody", () => {
    const db = createTestDb();
    const delegation = stored(db, { dispatchedAt: PAST });
    const { id, alertId } = delegation;
    expect(recordReport(db, id, { outcome: "mitigated", summary: "scaled up", actionsTaken: [] })).toBe(true);
    const before = getDelegation(db, id);
    const seen = observe(delegation);

    expect(recordReport(db, id, { outcome: "failed", summary: "no" })).toBe(false);
    runEnded(db, id, { type: "unreported", summary: "no report" }, seen.onOutcome);
    runEnded(db, id, { type: "timed_out", problem: null }, seen.onOutcome);
    expect(() => cancelByUser(db, alertId, seen.onOutcome)).toThrow(NoCancellableDelegationError);
    alertResolved(db, alertId, seen.onOutcome);
    endOverdue(db, TIMEOUTS, seen.onOutcome);

    expect(before).toMatchObject({ outcome: "mitigated", summary: "scaled up", actionsTaken: null });
    expect(getDelegation(db, id)).toEqual(before);
    expect({ ...seen, stopped: seen.stopped() }).toMatchObject({ changes: 0, stopped: false, outcomes: [] });
  });

  it("doesn't come from its alert resolving while the run is at work or waits for a slot, or if the run only asked after that", () => {
    const db = createTestDb();
    const resolvedAt = new Date(Date.now() - 1000);
    for (const row of [{}, { queuedSince: new Date() }]) {
      const delegation = stored(db, row);
      alertResolved(db, delegation.alertId, ignore);
      expect(getDelegation(db, delegation.id)).toEqual(delegation);
    }
    const askedLater = stored(db, { ...WAITING, awaitingSince: new Date() });
    const alert = db.update(alerts).set({ resolvedAt }).where(eq(alerts.id, askedLater.alertId)).returning().get();
    expect(cancelIfResolvedMeanwhile(db, alert, askedLater, ignore)).toBe(false);
    expect(getDelegation(db, askedLater.id)).toEqual(askedLater);
  });

  it("can't be part of a transaction, which could still be rolled back after the run was stopped and the outcome passed on", () => {
    const db = createTestDb();
    const delegation = stored(db);
    const seen = observe(delegation);
    expect(() => db.transaction(() => cancelByUser(db, delegation.alertId, seen.onOutcome))).toThrow("within a transaction");
    expect(getDelegation(db, delegation.id)).toEqual(delegation);
    expect([seen.stopped(), seen.outcomes]).toEqual([false, []]);
  });
});

describe("the sweeper", () => {
  it("ends a delegation right after its deadline, and not before, whatever that depends on", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const at = (ms: number) => new Date(1_700_000_000_000 + ms);
    const globals = { dispatchTimeoutMs: HOUR, awaitingInputTimeoutMs: 2 * HOUR };
    const own: RuleSnapshot = { name: "rule", dispatchTimeoutMs: 3 * HOUR, awaitingInputTimeoutMs: 4 * HOUR };
    const cases: [Partial<NewDelegationRow>, number][] = [
      [{}, HOUR],
      [{ dispatchPausedMs: 5000 }, HOUR + 5000],
      [{ ruleSnapshot: own }, 3 * HOUR],
      [{ state: "awaiting_input", awaitingSince: at(7000), dispatchPausedMs: 5000 }, 2 * HOUR + 7000],
      [{ state: "awaiting_input", awaitingSince: at(7000), ruleSnapshot: own }, 4 * HOUR + 7000],
      [{ queuedSince: at(0) }, Infinity],
      [{ state: "pending", dispatchedAt: null }, Infinity],
      [{ state: "pending", dispatchedAt: null, queuedSince: at(0) }, Infinity],
    ];
    for (const [row, expected] of cases) {
      const db = createTestDb();
      const delegation = stored(db, { delegatedAt: at(0), dispatchedAt: at(0), ...row });
      const deadline = delegationDeadline(delegation, globals);
      expect(deadline).toBe(expected === Infinity ? Infinity : at(expected).getTime());
      vi.setSystemTime(Math.min(deadline, at(1000 * HOUR).getTime()));
      endOverdue(db, globals, ignore);
      expect(getDelegation(db, delegation.id)).toEqual(delegation);
      if (deadline === Infinity) continue;
      vi.setSystemTime(deadline + 1);
      endOverdue(db, globals, ignore);
      expect(getDelegation(db, delegation.id)).toMatchObject({ state: "finished", outcome: "timed_out" });
    }
  });

  it("counts the dispatch timeout of a run that is still connecting from when it began to", () => {
    const pending = stored(createTestDb(), { state: "pending", dispatchedAt: null, delegatedAt: PAST });
    expect(delegationDeadline(pending, TIMEOUTS, 5_000)).toBe(65_000);
  });

  it("honours a delegation's own timeouts over the global ones", () => {
    const db = createTestDb();
    const old = new Date(Date.now() - HOUR);
    const running = (ruleSnapshot: RuleSnapshot) => stored(db, { ruleSnapshot, dispatchedAt: old });
    const waiting = (ruleSnapshot: RuleSnapshot) => stored(db, { ruleSnapshot, state: "awaiting_input", dispatchedAt: old, awaitingSince: old });
    const longRun = running({ name: "slow", dispatchTimeoutMs: 7_200_000 });
    const shortRun = running({ name: "fast", dispatchTimeoutMs: 1_000 });
    const globalRun = running({ name: "plain" });
    const longWait = waiting({ name: "slow", awaitingInputTimeoutMs: 7_200_000 });
    const globalWait = waiting({ name: "plain" });

    // The global timeouts (30m) have passed for everything but what a rule gave more time.
    const swept: number[] = [];
    endOverdue(db, { dispatchTimeoutMs: 1_800_000, awaitingInputTimeoutMs: 1_800_000 }, (alert) => swept.push(alert.id));

    expect(swept).toEqual([shortRun.alertId, globalRun.alertId, globalWait.alertId]);
    expect(getDelegation(db, longRun.id)!.state).toBe("running");
    expect(getDelegation(db, longWait.id)!.state).toBe("awaiting_input");
    for (const { id } of [shortRun, globalRun, globalWait]) expect(getDelegation(db, id)).toMatchObject({ state: "finished", outcome: "timed_out" });
  });

  it("leaves delegations alone while they are pending or wait for a slot", () => {
    const db = createTestDb();
    const old = new Date(Date.now() - HOUR);
    stored(db, { state: "pending", delegatedAt: old, dispatchedAt: null });
    stored(db, { delegatedAt: old, dispatchedAt: old, queuedSince: new Date() });
    const running = stored(db, { delegatedAt: old, dispatchedAt: old });

    const swept: DelegationRow[] = [];
    endOverdue(db, TIMEOUTS, (_alert, ended) => swept.push(ended));
    expect(swept).toMatchObject([{ id: running.id, outcome: "timed_out", summary: "gave up waiting for the agent to finish" }]);
  });

  it("doesn't count the waiting time against the dispatch timeout, but does time out a long wait", () => {
    const db = createTestDb();
    const hourAgo = new Date(Date.now() - HOUR);
    // Dispatched an hour ago, but spent 59 of its minutes waiting: one minute of running time.
    const fresh = stored(db, { dispatchedAt: hourAgo, dispatchPausedMs: 59 * 60_000 });
    const stale = stored(db, { dispatchedAt: hourAgo });
    const waited = stored(db);
    recordInputRequested(db, waited.id);
    db.update(delegations).set({ awaitingSince: hourAgo }).where(eq(delegations.id, waited.id)).run();
    const waiting = stored(db);
    recordInputRequested(db, waiting.id);

    const swept: number[] = [];
    endOverdue(db, { dispatchTimeoutMs: 30 * 60_000, awaitingInputTimeoutMs: 30 * 60_000 }, (_alert, ended) => swept.push(ended.id));

    expect(swept).toEqual([stale.id, waited.id]);
    expect(getDelegation(db, fresh.id)?.state).toBe("running");
    expect(getDelegation(db, waiting.id)?.state).toBe("awaiting_input");
  });
});
