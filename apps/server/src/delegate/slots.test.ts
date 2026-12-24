import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { delegations } from "../db/schema.js";
import { deleteRule, updateRule } from "../rules/queries.js";
import type { FakeLlm } from "../run/fake-llm.js";
import { updateSettingsRow } from "../settings/queries.js";
import { partsOf, passTime, report, running, setup, started, startGatedLlm, startLlm, startMcp, stopTime, text, tool } from "./builtin.test-helpers.js";
import { startSweeper } from "./delegate.js";

const HOUR = 3_600_000;
const askWhere = { calls: [{ name: "ask_user", args: { questions: [{ question: "Where?" }] } }] };

type SetupArgs = Parameters<typeof setup>[1] & { global?: number; perRule?: number };

/** The app, with a rule for the alert names "Disk" and "Node" each, and a gated LLM. */
async function start({ global = 3, perRule = 1, env, ...options }: SetupArgs = {}) {
  const gate = await startGatedLlm();
  const app = setup(gate.llm, { ...options, env: { HERMANO_GLOBAL_MAX_PARALLEL_RUNS: String(global), HERMANO_PER_RULE_MAX_PARALLEL_RUNS: String(perRule), ...env } });
  const disks = app.addRule();
  const nodes = app.addRule({ name: "nodes", matchers: { alertname: "Node" } });
  /** Fires an alert that no rule matches, and delegates it by hand. */
  const delegateNew = async (fingerprint: string) => {
    const alertId = await app.fire(fingerprint, "firing", "Other");
    await app.delegate(alertId);
    return alertId;
  };
  /** Fires an alert whose run then waits for an answer. */
  const waiting = async (fingerprint: string) => {
    const alertId = await app.fire(fingerprint);
    await gate.asking(fingerprint);
    gate.answer(fingerprint, askWhere);
    await app.awaitingInput(alertId);
    return alertId;
  };
  const answerWhere = async (alertId: number) => app.answer(alertId, (await app.questions(alertId))[0]!.id, [["here"]]);
  return { ...app, llm: gate.llm, asking: gate.asking, answerTurn: gate.answer, disks, nodes, delegateNew, waiting, answerWhere };
}

describe("the limits on parallel runs", () => {
  it("allow a few runs in total and one per rule, starting the oldest that isn't held back by its rule", async () => {
    const s = await start({ global: 2 });
    await s.fire("disk-1");
    await s.fire("disk-2");
    await s.fire("disk-3");
    await s.fire("node-1", "firing", "Node");
    await s.fire("node-2", "firing", "Node");

    await s.asking("disk-1", "node-1");
    expect(await s.statuses()).toEqual({ "disk-1": "running", "disk-2": "pending (waits: rule)", "disk-3": "pending (waits: rule)", "node-1": "running", "node-2": "pending (waits: rule)" });

    // Of the two that could take its place, neither is of the other rule.
    s.answerTurn("node-1", report());
    await s.asking("disk-1", "node-2");
    s.answerTurn("disk-1", report());
    await s.asking("disk-2", "node-2");
    s.answerTurn("disk-2", report());
    await s.asking("disk-3", "node-2");
    expect(await s.statuses()).toMatchObject({ "disk-1": "resolved", "disk-2": "resolved", "disk-3": "running", "node-1": "resolved", "node-2": "running" });
  });

  it("apply the value per rule to every rule", async () => {
    const s = await start({ global: 10, perRule: 2 });
    for (const i of [1, 2, 3]) {
      await s.fire(`disk-${i}`);
      await s.fire(`node-${i}`, "firing", "Node");
    }
    await s.asking("disk-1", "disk-2", "node-1", "node-2");
    expect(await s.statuses()).toMatchObject({ "disk-3": "pending (waits: rule)", "node-3": "pending (waits: rule)" });
  });

  it("count manual delegations towards the total only, even of an alert that a rule matches", async () => {
    const s = await start({ global: 3 });
    const retried = await s.fire("a");
    await s.asking("a");
    await s.cancel(retried);
    s.answerTurn("a");
    await s.fire("b");
    await s.delegate(retried);
    await s.delegateNew("c");
    await s.asking("a", "b", "c");

    await s.delegateNew("d");
    await s.fire("e", "firing", "Node");
    expect(await s.statuses()).toMatchObject({ d: "pending (waits: global)", e: "pending (waits: global)" });
    s.answerTurn("b", report());
    await s.asking("a", "c", "d");
  });

  it("still tell a rule's runs apart when it was deleted, but not from those of a new rule like it", async () => {
    const s = await start();
    await s.fire("a");
    await s.fire("b");
    await s.asking("a");
    deleteRule(s.db, s.disks.id);
    s.addRule();
    await s.fire("c");
    await s.fire("d");

    await s.asking("a", "c");
    expect(await s.statuses()).toMatchObject({ b: "pending (waits: rule)", d: "pending (waits: rule)" });
    s.answerTurn("a", report());
    await s.asking("b", "c");
  });

  it("free the slot of a run however it ends", async () => {
    const s = await start({ global: 1 });
    const cancelled = await s.fire("a-cancelled");
    const failed = await s.fire("b-failed", "firing", "Node");
    const crashed = await s.fire("c-crashed");
    const swept = await s.fire("d-swept", "firing", "Node");
    const last = await s.fire("e-last");
    await s.asking("a-cancelled");
    // Twice at once: the slot is only freed once.
    expect(await Promise.all([s.cancel(cancelled), s.cancel(cancelled)])).toEqual([200, 409]);
    s.answerTurn("a-cancelled");
    await s.asking("b-failed");
    expect(await s.statuses()).toMatchObject({ "c-crashed": "pending (waits: global)" });
    s.answerTurn("b-failed", { failure: { status: 401, body: { error: { message: "bad key" } } } });
    await s.asking("c-crashed");
    s.db.$client.exec("CREATE TRIGGER crash BEFORE INSERT ON agent_run_messages WHEN NEW.kind = 'turn' BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    s.answerTurn("c-crashed", report());
    await s.asking("d-swept");
    s.db.$client.exec("DROP TRIGGER crash");
    s.db.update(delegations).set({ dispatchedAt: new Date(0) }).where(eq(delegations.id, s.latest(swept).id)).run();
    const stop = startSweeper(s.db, s.config, { intervalMs: 5 });
    await vi.waitFor(() => expect(s.latest(swept).state).toBe("finished"));
    stop();
    s.answerTurn("d-swept");
    await s.asking("e-last");
    s.answerTurn("e-last", report());
    expect((await s.finished(last)).outcome).toBe("resolved");
    expect([s.latest(cancelled), s.latest(failed), s.latest(crashed), s.latest(swept)].map((row) => row.outcome)).toEqual(["cancelled", "failed", "failed", "timed_out"]);
  });

  it("hold at every moment while many runs start, wait for an answer and continue", async () => {
    const active = new Map<string, string>();
    const peak = { total: 0, sameRule: 0 };
    const llm: FakeLlm = await startLlm(
      ...Array.from({ length: 100 }, () => async () => {
        const { messages } = llm.requests.at(-1)!.body;
        const [, fingerprint, rule] = /Fingerprint: ((\w+)-\d+)/.exec(messages[1]!.content as string)!;
        active.set(fingerprint!, rule!);
        peak.total = Math.max(peak.total, active.size);
        peak.sameRule = Math.max(peak.sameRule, ...["Disk", "Node", "Pod"].map((name) => [...active.values()].filter((value) => value === name).length));
        await new Promise((resolve) => setTimeout(resolve, 20));
        active.delete(fingerprint!);
        return messages.length === 2 ? askWhere : report();
      }),
    );
    const s = setup(llm, { env: { HERMANO_GLOBAL_MAX_PARALLEL_RUNS: "4", HERMANO_PER_RULE_MAX_PARALLEL_RUNS: "2" } });
    for (const name of ["Disk", "Node", "Pod"]) s.addRule({ name, matchers: { alertname: name } });
    const ids: number[] = [];
    for (let i = 0; i < 24; i++) {
      const name = ["Disk", "Node", "Pod", "Manual"][Math.floor(i / 3) % 4]!;
      const alertId = await s.fire(`${name}-${i}`, "firing", name);
      if (name === "Manual") await s.delegate(alertId);
      ids.push(alertId);
    }
    await vi.waitFor(
      async () => {
        for (const id of ids) for (const question of await s.questions(id)) await s.answer(id, question.type === "question_request" ? question.id : undefined, [["here"]]);
        expect(ids.map((id) => s.latest(id).outcome)).toEqual(ids.map(() => "resolved"));
      },
      { timeout: 4000, interval: 2 },
    );
    // How close they get to the limits depends on the timing, but not that they never exceed them.
    expect(peak.total).toBeGreaterThan(1);
    expect(peak.total).toBeLessThanOrEqual(4);
    expect(peak.sameRule).toBeLessThanOrEqual(2);
  });

  it("free the slot of a run that couldn't connect, and only count its connecting towards the dispatch timeout", async () => {
    const mcp = await startMcp({ hang: true });
    const s = await start({ global: 1, servers: { k8s: { url: mcp.url } }, env: { HERMANO_DISPATCH_TIMEOUT_MS: "80" } });
    const first = await s.fire("a");
    const second = await s.fire("b", "firing", "Node");
    expect(s.latest(second).queuedSince).not.toBeNull();
    expect((await s.finished(first)).outcome).toBe("dispatch_failed");
    // The time of the second one only starts now, or it would have run out as well.
    await vi.waitFor(() => expect(mcp.requests).toHaveLength(2));
    expect(s.latest(second)).toMatchObject({ state: "pending", queuedSince: null });
    expect((await s.finished(second)).outcome).toBe("dispatch_failed");
  });
});

describe("a queued delegation", () => {
  it("is neither swept nor timed out however long it waits, and gets the full dispatch timeout once it starts", async () => {
    const s = await start({ env: { HERMANO_DISPATCH_TIMEOUT_MS: String(HOUR) } });
    stopTime();
    running.push({ stop: startSweeper(s.db, s.config, { intervalMs: 1000 }) });
    const active = await s.fire("a");
    const queued = await s.fire("b");
    await s.asking("a");
    await passTime(() => s.latest(active).state === "finished", 60_000);
    s.answerTurn("a");
    await s.asking("b");
    expect(s.latest(queued).dispatchPausedMs).toBe(0);

    const took = await passTime(() => s.latest(queued).state === "finished", 60_000);
    expect(s.latest(queued).outcome).toBe("timed_out");
    expect(took).toBeGreaterThan(HOUR - 5 * 60_000);
  });

  it.each(["the alert resolves", "the user cancels"])("is cancelled without starting when %s, and doesn't hold up the rest", async (how) => {
    const s = await start();
    await s.fire("a");
    const queued = await s.fire("b");
    await s.fire("c");
    await s.asking("a");

    if (how === "the alert resolves") await s.fire("b", "resolved");
    else expect(await s.cancel(queued)).toBe(200);

    expect(s.latest(queued)).toMatchObject({ state: "finished", outcome: "cancelled", dispatchedAt: null, summary: how === "the alert resolves" ? "alert resolved before the run started" : "cancelled by user" });
    expect(await s.statuses()).toEqual({ a: "running", b: "cancelled", c: "pending (waits: rule)" });
    s.answerTurn("a", report());
    await s.asking("c");
    expect(s.llm.requests).toHaveLength(2);
    expect(await s.conversation(queued)).toEqual([]);
  });

  it("tells the agent about the alert as it is when the run starts", async () => {
    const s = await start();
    await s.fire("a");
    await s.fire("b");
    await s.fire("b");
    await s.asking("a");
    s.answerTurn("a", report());
    await s.asking("b");
    expect(s.llm.requests.at(-1)!.body.messages[1]!.content).toContain("Times fired: 2");
  });

  it.each([
    ["deleted", "gets its message template as it was when the alert was delegated"],
    ["edited", "gets its message template as it is when the run starts"],
    ["cleared", "gets the default template, if that is what the rule uses now"],
  ])("whose rule is %s %s", async (change) => {
    const s = await start();
    const rule = s.addRule({ name: "pods", matchers: { alertname: "Pod" }, messageTemplate: "Fingerprint: {{fingerprint}} NEVER restart the db", yolo: true });
    await s.fire("a", "firing", "Pod");
    await s.fire("b", "firing", "Pod");
    await s.asking("a");

    if (change === "deleted") deleteRule(s.db, rule.id);
    else updateRule(s.db, rule.id, { messageTemplate: change === "edited" ? "Fingerprint: {{fingerprint}} Be quick" : null });
    s.answerTurn("a", report());
    await s.asking("b");

    const expected = { deleted: "Fingerprint: b NEVER restart the db", edited: "Fingerprint: b Be quick", cleared: expect.stringContaining("Alert: Pod") }[change];
    expect(s.llm.requests.at(-1)!.body.messages[1]!.content).toEqual(expected);
  });

  it("runs under the timeouts that are set when it runs, and as long as they are, like the sweeper", async () => {
    const s = await start();
    updateSettingsRow(s.db, { dispatchTimeoutMs: HOUR });
    stopTime();
    // Its interval is in real time, so that it runs all along.
    running.push({ stop: startSweeper(s.db, s.config, { intervalMs: 1 }) });
    await s.fire("a");
    const queued = await s.fire("b");
    await s.asking("a");
    updateSettingsRow(s.db, { dispatchTimeoutMs: 3 * HOUR });
    s.answerTurn("a", report());
    await s.asking("b");

    // Raised once more while it runs.
    let raised = false;
    const took = await passTime(() => {
      if (!raised && Date.now() - s.latest(queued).dispatchedAt!.getTime() > 2 * HOUR) {
        raised = true;
        updateSettingsRow(s.db, { dispatchTimeoutMs: 5 * HOUR });
      }
      return s.latest(queued).state === "finished";
    }, 5 * 60_000);

    expect(s.latest(queued).outcome).toBe("timed_out");
    expect(took).toBeGreaterThan(5 * HOUR - 10 * 60_000);
  });

  it("is timed out by the sweeper once the timeout is lowered while it runs", async () => {
    const s = await start();
    updateSettingsRow(s.db, { dispatchTimeoutMs: 5 * HOUR });
    stopTime();
    running.push({ stop: startSweeper(s.db, s.config, { intervalMs: 1 }) });
    await s.fire("a");
    const queued = await s.fire("b");
    await s.asking("a");
    s.answerTurn("a", report());
    await s.asking("b");

    const startedAt = s.latest(queued).dispatchedAt!.getTime();
    await passTime(() => Date.now() - startedAt > 2 * HOUR, 5 * 60_000);
    expect(s.latest(queued).state).toBe("running");
    updateSettingsRow(s.db, { dispatchTimeoutMs: 3 * HOUR });
    await passTime(() => s.latest(queued).state === "finished", 5 * 60_000);

    const { outcome, completedAt } = s.latest(queued);
    expect(outcome).toBe("timed_out");
    expect(completedAt!.getTime() - startedAt).toBeGreaterThan(3 * HOUR);
    expect(completedAt!.getTime() - startedAt).toBeLessThan(4 * HOUR);
    await vi.waitFor(() => expect(s.llm.aborted).toBe(1));
  });
});

describe("a run that waits for a person", () => {
  it("gives up its slot, and takes its old place in the queue once it has the answer", async () => {
    const s = await start();
    const asked = await s.waiting("a");
    await s.fire("b");
    await s.fire("c");
    await s.asking("b");

    const response = await s.answerWhere(asked);

    expect(response.json().delegation).toMatchObject({ state: "running", waitingForSlot: "rule" });
    expect(await s.statuses()).toEqual({ a: "running (waits: rule)", b: "running", c: "pending (waits: rule)" });
    s.answerTurn("b", report());
    await s.asking("a");
    expect(await s.statuses()).toEqual({ a: "running", b: "resolved", c: "pending (waits: rule)" });
    s.answerTurn("a", report());
    await s.asking("c");
  });

  it("continues at once if a slot is free, without showing as waiting for one", async () => {
    const s = await start();
    const asked = await s.waiting("a");
    expect((await s.answerWhere(asked)).json().delegation).toMatchObject({ state: "running", waitingForSlot: null });
    await s.asking("a");
    expect(s.latest(asked).queuedSince).toBeNull();
  });

  it("doesn't count the wait for a slot towards the dispatch timeout, which the sweeper agrees with", async () => {
    const s = await start({ env: { HERMANO_DISPATCH_TIMEOUT_MS: String(HOUR) } });
    const mine = await s.waiting("a");
    // Three others with more time, so that all slots are taken.
    for (const fingerprint of ["b", "c", "d"]) await s.delegateNew(fingerprint);
    await s.asking("b", "c", "d");
    s.db.$client.exec(`UPDATE delegations SET rule_snapshot = json_set(rule_snapshot, '$.dispatchTimeoutMs', ${5 * HOUR}) WHERE id > 1`);
    await s.answerWhere(mine);
    expect(await s.statuses()).toMatchObject({ a: "running (waits: global)" });
    s.db.$client.exec(`UPDATE delegations SET dispatched_at = dispatched_at - ${2 * HOUR}, queued_since = queued_since - ${2 * HOUR}`);
    running.push({ stop: startSweeper(s.db, s.config, { intervalMs: 2 }) });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(s.latest(mine)).toMatchObject({ state: "running", outcome: null });

    s.answerTurn("b", report());
    await s.asking("a", "c", "d");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(s.latest(mine)).toMatchObject({ state: "running", outcome: null, queuedSince: null });
    expect(s.latest(mine).dispatchPausedMs).toBeGreaterThanOrEqual(2 * HOUR);
    s.answerTurn("a", report());
    expect((await s.finished(mine)).outcome).toBe("resolved");
  });

  it("can be cancelled while it waits for a slot, but goes on if its alert resolves", async () => {
    const s = await start({ perRule: 1 });
    const cancelled = await s.waiting("a");
    const resolved = await s.waiting("b");
    await s.fire("c");
    await s.asking("c");
    await s.answerWhere(cancelled);
    await s.answerWhere(resolved);

    await s.fire("b", "resolved");
    expect(await s.cancel(cancelled)).toBe(200);

    expect(await s.statuses()).toEqual({ a: "cancelled", b: "running (waits: rule)", c: "running" });
    s.answerTurn("c", report());
    await s.asking("b");
  });

  it("only needs a slot when everything is decided, also if yolo mode does part of it, and makes no call without one", async () => {
    const mcp = await startMcp({ tools: [tool("delete")], onCall: () => text("deleted") });
    const s = await start({ servers: { k8s: { url: mcp.url } }, defaultPolicy: "ask" });
    const both = { calls: [{ name: "k8s__delete" }, ...askWhere.calls] };
    const asked = await s.fire("a");
    await s.asking("a");
    s.answerTurn("a", both);
    await s.awaitingInput(asked);
    await s.fire("b");
    await s.asking("b");

    expect((await s.approveAll(asked)).statusCode).toBe(200);
    expect(await s.statuses()).toEqual({ a: "awaiting_input", b: "running" });
    await s.answerWhere(asked);
    expect(await s.statuses()).toEqual({ a: "running (waits: rule)", b: "running" });
    // Turning it on again meanwhile doesn't let the run jump the queue.
    expect((await s.approveAll(asked)).statusCode).toBe(200);
    expect(await s.statuses()).toEqual({ a: "running (waits: rule)", b: "running" });
    expect(mcp.calls).toEqual([]);

    s.answerTurn("b", report());
    await s.asking("a");
    expect(mcp.calls).toHaveLength(1);
    expect(partsOf(await s.conversation(asked), "tool_result")).toHaveLength(2);
  });
});
