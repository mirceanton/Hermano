import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DelegationConversation } from "@hermano/shared";
import type { DbClient } from "../db/client.js";
import { alerts, delegations } from "../db/schema.js";
import { createTestDb } from "../db/test-helpers.js";
import type { FakeLlm, ScriptedTurn } from "../run/fake-llm.js";
import { INTERRUPTED_WAIT_RESULT, REPORT_REMINDER, UNKNOWN_RESULT } from "../run/prompt.js";
import { partsOf, passTime, PUSHOVER_ENV, report, running, setup, startGatedLlm, startLlm, startMcp, stopTime, stubPushover, text, tool, toolResults, type SetupOptions } from "./builtin.test-helpers.js";
import { suspendRuns } from "./builtin.js";
import { resumeRunningDelegations, startSweeper } from "./delegate.js";

const HOUR = 3_600_000;
type App = ReturnType<typeof setup>;

const directories: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true });
});

function databaseFile(content?: Buffer): string {
  const directory = mkdtempSync(join(tmpdir(), "hermano-restart-"));
  directories.push(directory);
  const path = join(directory, "hermano.sqlite3");
  if (content) writeFileSync(path, content);
  return path;
}

/** An app that can be stopped and started again on the same database file, possibly with another config file. */
function restartable(llm: FakeLlm, options: SetupOptions = {}) {
  const databasePath = databaseFile();
  const first = setup(llm, { ...options, databasePath });
  const start = (changes: SetupOptions = {}) => {
    const next = setup(llm, { ...options, ...changes, databasePath });
    resumeRunningDelegations(next.db, next.config);
    return next;
  };
  /** Abandons the app as if its process was killed: without its database, whatever it still does has no effect. */
  const kill = (app: App = first) => void app.db.$client.close();
  return { first, start, kill };
}

/** Moves the times of all delegations back, as if this much time had passed since. */
function pass(ms: number, { db }: App): void {
  const times = ["delegated_at", "dispatched_at", "awaiting_since", "queued_since"];
  db.$client.prepare(`UPDATE delegations SET ${times.map((column) => `${column} = ${column} - @ms`).join(", ")}`).run({ ms });
}

const askUser = (question: string, id?: string) => ({ name: "ask_user", args: { questions: [{ question }] }, id });
const hang: ScriptedTurn = { hang: true };
const never = () => new Promise<never>(() => {});
const inputPushes = (pushes: URLSearchParams[]) => pushes.filter((push) => push.get("title")!.includes("needs your input")).length;

/** Calls `onSave` whenever the database has changed, i.e. at each point where a process may stop and the next one continue. */
function onEverySave({ $client: client }: DbClient, onSave: (database: Buffer) => void): void {
  const changes = client.prepare("SELECT total_changes()").pluck();
  let seen = changes.get();
  const check = <T>(result: T): T => {
    const now = client.inTransaction ? seen : changes.get();
    if (now !== seen) onSave(client.serialize());
    seen = now;
    return result;
  };
  const prepare = client.prepare.bind(client);
  const transaction = client.transaction.bind(client);
  Object.assign(client, {
    prepare: (sql: string) => {
      const statement = prepare(sql);
      const { run, get, all } = statement;
      return Object.assign(statement, {
        run: (...args: unknown[]) => check(run.apply(statement, args)),
        get: (...args: unknown[]) => check(get.apply(statement, args)),
        all: (...args: unknown[]) => check(all.apply(statement, args)),
      });
    },
    transaction: (fn: (...args: unknown[]) => unknown) => {
      const { deferred } = transaction(fn);
      return { deferred: (...args: unknown[]) => check(deferred(...args)) };
    },
  });
}

describe("a stop at any point where a run is saved", () => {
  // Answers by how far the conversation is, so that it doesn't matter which process asks.
  const script: ScriptedTurn[] = [
    {
      content: "Let me see.",
      calls: [
        { name: "k8s__delete", args: { ns: "a" }, id: "delete" },
        { name: "k8s__allowed", id: "allowed" },
        { ...askUser("Where?", "ask") },
        { name: "k8s__denied", id: "denied" },
        { name: "k8s__restart", id: "restart" },
      ],
    },
    { content: "I think that was it." },
    { calls: [{ name: "k8s__scale", id: "scale" }] },
    { calls: [{ name: "k8s__delete", args: { ns: "b" }, id: "delete-2" }] },
    { calls: [{ ...report({ outcome: "mitigated" }).calls[0]!, id: "report" }] },
  ];

  /** Plays the person until the run has ended: always gives the same answers, one request at a time. */
  async function attend(app: App, alertId: number) {
    while (app.latest(alertId).state !== "finished") {
      const [request] = await app.pending(alertId);
      if (request?.type === "question_request") await app.answer(alertId, request.id, [["here"]]);
      else if (request?.type === "approval_request" && request.tools[0]!.name === "k8s__scale") await app.approveAll(alertId);
      else if (request?.type === "approval_request") {
        await app.decide(alertId, request.tools.map(({ id, name }) => (name === "k8s__restart" ? { id, approved: false, reason: "not now" } : { id, approved: true })));
      } else await new Promise((resolve) => setTimeout(resolve, 1));
    }
  }

  const calls = (app: App) => app.db.$client.prepare("SELECT call_id, name, state, decision, message_id FROM agent_run_tool_calls ORDER BY id").all() as { call_id: string; name: string; state: string; decision: string | null; message_id: number }[];
  const messages = (app: App) => app.db.$client.prepare("SELECT id, kind FROM agent_run_messages ORDER BY id").all() as { id: number; kind: string }[];

  /** What is saved, in short: the delegation's state, the last message, and its calls. */
  function describePoint(app: App): string {
    const last = messages(app).at(-1);
    const lastCalls = calls(app).filter((call) => call.message_id === last?.id);
    const { state, queuedSince } = app.latest(1);
    return [state, queuedSince && "queued", last?.kind, ...lastCalls.map((call) => `${call.call_id}:${call.decision && call.state === "pending" ? call.decision : call.state}`)].filter(Boolean).join(" ");
  }

  it("leads to the same conversation and calls as without it, with nothing done or asked twice", { timeout: 20_000 }, async () => {
    const pushes = stubPushover();
    const mcp = await startMcp({ tools: ["allowed", "denied", "delete", "restart", "scale"].map(tool), onCall: (name) => text(`${name} done`) });
    const llm = await startLlm(...Array.from({ length: 500 }, () => () => script[llm.requests.at(-1)!.body.messages.filter((message) => message.role === "assistant").length]!));
    const options: SetupOptions = { servers: { k8s: { url: mcp.url, tools: "allowed: allow, denied: deny" } }, defaultPolicy: "ask", env: PUSHOVER_ENV };

    const uninterrupted = setup(llm, { ...options, databasePath: databaseFile() });
    uninterrupted.addRule();
    const saves: Buffer[] = [];
    onEverySave(uninterrupted.db, (database) => saves.push(database));
    const alertId = await uninterrupted.fire();
    await attend(uninterrupted, alertId);
    const contents = async (app: App) => (await app.conversation(alertId)).map(({ kind, role, author, parts }) => ({ kind, role, author, parts }));
    const expected = await contents(uninterrupted);
    expect(mcp.calls.map((call) => call.name)).toEqual(["allowed", "delete", "scale", "delete"]);

    // Each turn counts once, whichever process it was saved by.
    const tokens = { inputTokens: 10 * script.length, outputTokens: 5 * script.length, totalTokens: 15 * script.length, tokensIncomplete: false };
    expect(uninterrupted.latest(alertId)).toMatchObject(tokens);

    const points: string[] = [];
    for (const database of saves) {
      const app = setup(llm, { ...options, databasePath: databaseFile(database) });
      const point = describePoint(app);
      points.push(point);
      const callsBefore = calls(app);
      const turnsBefore = messages(app).filter(({ kind }) => kind === "turn").length;
      const requestsBefore = partsOf(await app.conversation(alertId), "approval_request").length;
      const finishedBefore = app.latest(alertId).state === "finished";
      mcp.calls.length = llm.requests.length = pushes.length = 0;

      resumeRunningDelegations(app.db, app.config);
      await attend(app, alertId);

      const interrupted = callsBefore.find((call) => call.state === "started")?.call_id;
      expect(await contents(app), point).toEqual(
        expected.map((entry) => ({ ...entry, parts: entry.parts.map((part) => (part.type === "tool_result" && part.id === interrupted ? { ...part, result: UNKNOWN_RESULT } : part)) })),
      );
      expect(app.latest(alertId), point).toMatchObject({ outcome: "mitigated", summary: "Fixed it", ...tokens });
      expect(llm.requests, point).toHaveLength(script.length - turnsBefore);
      const madeBefore = callsBefore.filter((call) => call.state !== "pending").map((call) => call.call_id);
      const made = ["allowed", "delete", "scale", "delete-2"].filter((id) => !madeBefore.includes(id));
      expect(mcp.calls.map((call) => call.name), point).toEqual(made.map((id) => id.replace("-2", "")));
      // One for each time the run starts waiting, and one for the outcome.
      await vi.waitFor(() => expect(pushes, point).toHaveLength(2 - requestsBefore + (finishedBefore ? 0 : 1)));
      app.db.$client.close();
    }
    // Every step of a run is among them.
    expect([...new Set(points)]).toEqual([
      "pending",
      "running prompt",
      "running turn delete:pending allowed:pending ask:pending denied:pending restart:pending",
      "running turn delete:pending allowed:started ask:pending denied:pending restart:pending",
      "running turn delete:pending allowed:done ask:pending denied:pending restart:pending",
      "running turn delete:pending allowed:done ask:pending denied:done restart:pending",
      "awaiting_input turn delete:pending allowed:done ask:pending denied:done restart:pending",
      "awaiting_input turn delete:pending allowed:done ask:done denied:done restart:pending",
      "running queued turn delete:approved allowed:done ask:done denied:done restart:rejected",
      "running turn delete:approved allowed:done ask:done denied:done restart:rejected",
      "running turn delete:started allowed:done ask:done denied:done restart:rejected",
      "running turn delete:done allowed:done ask:done denied:done restart:rejected",
      "running turn delete:done allowed:done ask:done denied:done restart:done",
      "running turn",
      "running reminder",
      "running turn scale:pending",
      "awaiting_input turn scale:pending",
      "running queued turn scale:approved",
      "running turn scale:approved",
      "running turn scale:started",
      "running turn scale:done",
      "running turn delete-2:pending",
      "running turn delete-2:approved",
      "running turn delete-2:started",
      "running turn delete-2:done",
      "running turn report:pending",
      "finished turn report:done",
    ]);
  });
});

describe("a run interrupted by a restart", () => {
  it("requests a turn that wasn't saved again, with the prompt and model of the start and the current credentials", async () => {
    const llm = await startLlm(hang, report());
    const { first, start, kill } = restartable(llm);
    first.addRule();
    const alertId = await first.fire();
    await vi.waitFor(() => expect(llm.requests).toHaveLength(1));
    const { dispatchedAt } = first.latest(alertId);
    kill();

    const app = start({ profile: { model: "new-model", systemPrompt: "New prompt" }, secrets: { LLM_KEY: "new-secret" } });

    expect(await app.finished(alertId)).toMatchObject({ outcome: "resolved", dispatchedAt });
    const [before, after] = llm.requests;
    expect(after!.body).toEqual(before!.body);
    expect(after!.body.model).toBe("test-model");
    expect(after!.headers.authorization).toBe("Bearer new-secret");
  });

  it("sends the same request again, with the same old results left out, even if the context limit was changed since", async () => {
    const mcp = await startMcp({ tools: [tool("read")], onCall: () => text("x".repeat(9_000)) });
    const read = { calls: [{ name: "k8s__read" }] };
    const llm = await startLlm(read, read, { ...read, usage: { prompt_tokens: 12_000, completion_tokens: 5 } }, hang, report());
    const { first, start, kill } = restartable(llm, { servers: { k8s: { url: mcp.url } }, profile: { contextLimit: 20_000 } });
    first.addRule();
    const alertId = await first.fire();
    await vi.waitFor(() => expect(llm.requests).toHaveLength(4));
    kill();

    const app = start({ profile: { contextLimit: 100_000 } });

    expect((await app.finished(alertId)).outcome).toBe("resolved");
    const [before, after] = llm.requests.slice(-2);
    expect(after!.body).toEqual(before!.body);
    expect(toolResults(after!.body.messages)[0]).toContain("left out by Hermano");
  });

  it("never repeats a tool call that was in progress, whose result it says is unknown", async () => {
    const mcp = await startMcp({ tools: ["restart", "list"].map(tool), onCall: (name) => (name === "restart" ? never() : text("ok")) });
    const llm = await startLlm({ calls: [{ name: "k8s__restart" }, { name: "k8s__list" }] }, report());
    const { first, start, kill } = restartable(llm, { servers: { k8s: { url: mcp.url } } });
    first.addRule();
    const alertId = await first.fire();
    await vi.waitFor(() => expect(mcp.calls).toHaveLength(1));
    kill();

    // Not even a policy that denies the tool now makes it look as if it wasn't called.
    const app = start({ servers: { k8s: { url: mcp.url, tools: "restart: deny" } } });

    expect((await app.finished(alertId)).outcome).toBe("resolved");
    expect(mcp.calls.map((call) => call.name)).toEqual(["restart", "list"]);
    expect(toolResults(llm.requests[1]!.body.messages)).toEqual([expect.stringMatching(/unknown[^]*may or may not have taken effect[^]*Check the current state/), "ok"]);
  });

  it.each(["is killed", "shuts down"])("says that a wait was cut short when Hermano %s during it, and doesn't wait again", async (how) => {
    const llm = await startLlm({ calls: [{ name: "wait", args: { seconds: 300, reason: "the rollout" } }] }, report());
    const { first, start, kill } = restartable(llm);
    first.addRule();
    const alertId = await first.fire();
    await vi.waitFor(() => expect(first.db.$client.prepare("SELECT state FROM agent_run_tool_calls").pluck().all()).toEqual(["started"]));
    if (how === "shuts down") await suspendRuns(first.db);
    kill();

    expect((await start().finished(alertId)).outcome).toBe("resolved");
    expect(toolResults(llm.requests[1]!.body.messages)).toEqual([INTERRUPTED_WAIT_RESULT]);
  });

  it("starts a delegation that was still connecting", async () => {
    const mcp = await startMcp({ hang: true });
    const llm = await startLlm(report());
    const { first, start, kill } = restartable(llm, { servers: { k8s: { url: mcp.url } } });
    first.addRule();
    const alertId = await first.fire();
    await vi.waitFor(() => expect(mcp.requests).toHaveLength(1));
    pass(HOUR, first);
    kill();

    expect((await start({ servers: {} }).finished(alertId)).outcome).toBe("resolved");
    expect(llm.requests).toHaveLength(1);
  });

  it.each([
    ["was running", "failed"],
    ["was waiting for a person", "failed"],
    ["hadn't started", "dispatch_failed"],
  ])("ends when its profile no longer exists and it %s", async (when, outcome) => {
    const pushes = stubPushover();
    const llm = await startLlm(when === "was running" ? hang : { calls: [askUser("Where?")] });
    const { first, start, kill } = restartable(llm, { env: PUSHOVER_ENV });
    first.addRule();
    const alertId = await first.fire();
    if (when === "was waiting for a person") await first.awaitingInput(alertId);
    else await vi.waitFor(() => expect(llm.requests).toHaveLength(1));
    if (when === "hadn't started") {
      await first.awaitingInput(alertId);
      first.db.update(delegations).set({ state: "pending", dispatchedAt: null, awaitingSince: null }).run();
    }
    kill();
    pushes.length = 0;

    const app = start({ profile: { name: "other" } });

    expect(await app.finished(alertId)).toMatchObject({ outcome, summary: 'profile "sre" doesn\'t exist in the config file' });
    await vi.waitFor(() => expect(pushes).toHaveLength(1));
    expect(llm.requests).toHaveLength(1);
  });

  it("keeps yolo mode turned on during the run", async () => {
    const mcp = await startMcp({ tools: ["list", "delete"].map(tool), onCall: (name) => (name === "list" ? never() : text("ok")) });
    const llm = await startLlm({ calls: [{ name: "k8s__delete" }, { name: "k8s__list" }] }, report());
    const { first, start, kill } = restartable(llm, { servers: { k8s: { url: mcp.url, tools: "list: allow" } }, defaultPolicy: "ask" });
    first.addRule();
    const alertId = await first.fire();
    await vi.waitFor(() => expect(mcp.calls).toHaveLength(1));
    expect((await first.approveAll(alertId)).statusCode).toBe(200);
    kill();

    const app = start();

    expect(await app.finished(alertId)).toMatchObject({ outcome: "resolved", dispatchPausedMs: 0 });
    expect(mcp.calls.map((call) => call.name)).toEqual(["list", "delete"]);
    expect(await app.decisions(alertId)).toEqual([["auto-approve (turned on by Ada)", "Approved: `k8s__delete {}`"]]);
  });

  it("can be restarted more than once, and is reminded to report only once", async () => {
    const llm = await startLlm({ content: "Done, I think." }, hang, hang, { content: "Really done." });
    const { first, start, kill } = restartable(llm);
    first.addRule();
    const alertId = await first.fire();
    await vi.waitFor(() => expect(llm.requests).toHaveLength(2));
    kill();
    const second = start();
    await vi.waitFor(() => expect(llm.requests).toHaveLength(3));
    kill(second);

    const app = start();

    expect(await app.finished(alertId)).toMatchObject({ outcome: "unreported", summary: "Really done." });
    expect(llm.requests[3]!.body.messages.filter((message) => message.content === REPORT_REMINDER)).toHaveLength(1);
  });
});

describe("a run that another process continues too", () => {
  it("leaves a call to the process that made it first, and stops without an outcome", async () => {
    const pushes = stubPushover();
    const mcp = await startMcp({ tools: [tool("delete")], onCall: () => text("ok") });
    const llm = await startLlm({ calls: [{ name: "k8s__delete" }] });
    const { first } = restartable(llm, { servers: { k8s: { url: mcp.url } }, env: PUSHOVER_ENV });
    first.addRule();
    // Stands in for the other process: it takes the call as soon as this one has read it.
    first.db.$client.exec("CREATE TRIGGER other AFTER INSERT ON agent_run_tool_calls BEGIN UPDATE agent_run_tool_calls SET state = 'started' WHERE id = NEW.id; END");
    const prepare = first.db.$client.prepare.bind(first.db.$client);
    let hidden = false;
    first.db.$client.prepare = ((sql: string) => {
      const statement = prepare(sql);
      if (!/^select .* from "agent_run_tool_calls"/.test(sql)) return statement;
      const all = statement.all.bind(statement);
      hidden = true;
      return Object.assign(statement, { all: (...args: unknown[]) => (all(...args) as unknown[][]).map((row) => row.map((value) => (value === "started" ? "pending" : value))) });
    }) as typeof prepare;

    const alertId = await first.fire();

    await vi.waitFor(() => expect(mcp.requests.at(-1)?.method).toBe("DELETE"));
    expect(hidden).toBe(true);
    expect(mcp.calls).toEqual([]);
    expect(first.latest(alertId)).toMatchObject({ state: "running", outcome: null });
    expect(llm.requests).toHaveLength(1);
    expect(pushes).toEqual([]);
  });
});

describe("the limits of a run that was restarted", () => {
  it("count the turns and tokens from before, but not the turn that wasn't saved", async () => {
    const mcp = await startMcp({ tools: [tool("list")], onCall: () => text("ok") });
    const list = { calls: [{ name: "k8s__list" }] };
    for (const [env, limit] of [[{ HERMANO_MAX_TURNS: "3" }, "3 turns"], [{ HERMANO_MAX_TOKENS: "45" }, "45 tokens"]] as const) {
      const llm = await startLlm(list, list, hang, list, list);
      const { first, start, kill } = restartable(llm, { servers: { k8s: { url: mcp.url } }, env });
      first.addRule();
      const alertId = await first.fire();
      await vi.waitFor(() => expect(llm.requests).toHaveLength(3));
      kill();

      expect(await start().finished(alertId)).toMatchObject({ outcome: "limit_exceeded", summary: expect.stringContaining(limit), totalTokens: 45 });
      expect(llm.requests).toHaveLength(4);
    }
  });

  it("apply before another turn is requested when they were lowered meanwhile, though not to what a rule set", async () => {
    for (const maxTurns of [undefined, 10]) {
      const llm = await startLlm({ content: "Done, I think." }, hang, report());
      const { first, start, kill } = restartable(llm);
      first.addRule({ maxTurns });
      const alertId = await first.fire();
      await vi.waitFor(() => expect(llm.requests).toHaveLength(2));
      kill();

      expect((await start({ env: { HERMANO_MAX_TURNS: "1" } }).finished(alertId)).outcome).toBe(maxTurns ? "resolved" : "limit_exceeded");
      expect(llm.requests).toHaveLength(maxTurns ? 3 : 2);
    }
  });
});

describe("a stop at any point of a run whose first turn reaches the limit", () => {
  it.each([
    ["without a report", [{ name: "k8s__list", id: "a" }, { name: "k8s__restart", id: "b" }], "limit_exceeded", []],
    ["with a valid report", [{ name: "k8s__list", id: "a" }, { name: "k8s__restart", id: "b" }, { ...report().calls[0]!, id: "c" }], "resolved", ["list", "restart"]],
  ])("ends it as without the stop, %s", async (_, calls, outcome, expectedCalls) => {
    const mcp = await startMcp({ tools: ["list", "restart"].map(tool), onCall: () => text("ok") });
    const llm = await startLlm(...Array.from({ length: 50 }, () => ({ calls })));
    const options: SetupOptions = { servers: { k8s: { url: mcp.url, tools: "list: allow, restart: ask" } }, env: { HERMANO_MAX_TURNS: "1" } };
    const attend = async (app: App) => {
      while (app.latest(1).state !== "finished") {
        const [request] = await app.pending(1);
        if (request?.type === "approval_request") await app.decide(1, request.tools.map(({ id }) => ({ id, approved: true })));
        else await new Promise((resolve) => setTimeout(resolve, 1));
      }
    };
    const results = async (app: App) => partsOf(await app.conversation(1), "tool_result").map((part) => part.type === "tool_result" && part.result);
    const states = (app: App) => app.db.$client.prepare("SELECT state FROM agent_run_tool_calls ORDER BY id").pluck().all() as string[];

    const uninterrupted = setup(llm, { ...options, databasePath: databaseFile() });
    uninterrupted.addRule();
    const saves: Buffer[] = [];
    onEverySave(uninterrupted.db, (database) => saves.push(database));
    await uninterrupted.fire();
    await attend(uninterrupted);
    const expected = await results(uninterrupted);
    const { summary } = uninterrupted.latest(1);

    const points: string[] = [];
    for (const database of saves) {
      const app = setup(llm, { ...options, databasePath: databaseFile(database) });
      const before = states(app);
      const point = `${app.latest(1).state} ${before.join()}`;
      points.push(point);
      mcp.calls.length = 0;

      resumeRunningDelegations(app.db, app.config);
      await attend(app);

      expect(app.latest(1), point).toMatchObject({ outcome, summary, totalTokens: 15 });
      expect(await results(app), point).toEqual(expected.map((result, i) => (before[i] === "started" ? UNKNOWN_RESULT : result)));
      expect(mcp.calls.map((call) => call.name), point).toEqual(expectedCalls.filter((_name, i) => (before[i] ?? "pending") === "pending"));
      app.db.$client.close();
    }
    // The last stop before the outcome, and those while the turn is being processed.
    const reached = outcome === "resolved" ? ["running started,pending,pending", "awaiting_input done,pending,pending", "running done,started,pending", "running done,done,pending"] : ["running done,pending", "running done,done"];
    expect(points).toEqual(expect.arrayContaining(reached));
  });
});

describe("a run waiting for a person during a restart", () => {
  /** An app stopped while it waits for the approval of `k8s__delete` and an answer to "Where?". */
  async function waiting(options: SetupOptions = {}, ...rest: ScriptedTurn[]) {
    const pushes = stubPushover();
    const mcp = await startMcp({ tools: [tool("delete")], onCall: () => text("deleted") });
    const llm = await startLlm({ calls: [{ name: "k8s__delete" }, askUser("Where?")] }, ...rest, report());
    const servers = { k8s: { url: mcp.url } };
    const stopped = restartable(llm, { servers, defaultPolicy: "ask", env: PUSHOVER_ENV, ...options });
    const { first } = stopped;
    first.addRule();
    const alertId = await first.fire();
    await first.awaitingInput(alertId);
    await vi.waitFor(() => expect(pushes).toHaveLength(1));
    return { ...stopped, pushes, mcp, llm, servers, alertId, answerAll: async (app: App) => {
      for (const request of await app.pending(alertId)) {
        const response = request.type === "question_request" ? await app.answer(alertId, request.id, [["here"]]) : await app.decide(alertId, request.type === "approval_request" ? request.tools.map(({ id }) => ({ id, approved: true })) : []);
        expect(response.statusCode).toBe(200);
      }
    } };
  }

  it("keeps its requests and deadline without notifying again, and continues once they are answered", async () => {
    const { first, start, kill, pushes, mcp, llm, alertId, answerAll } = await waiting();
    // Longer than the dispatch timeout, which doesn't count this.
    pass(2 * HOUR, first);
    const { awaitingSince } = first.latest(alertId);
    const requests = await first.pending(alertId);
    kill();

    const app = start();

    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(app.latest(alertId)).toMatchObject({ state: "awaiting_input", awaitingSince });
    expect(await app.pending(alertId)).toEqual(requests);
    expect(mcp.calls).toEqual([]);
    await answerAll(app);
    const delegation = await app.finished(alertId);
    expect(delegation.outcome).toBe("resolved");
    expect(delegation.dispatchPausedMs).toBeGreaterThanOrEqual(2 * HOUR);
    expect(mcp.calls).toHaveLength(1);
    expect(toolResults(llm.requests[1]!.body.messages)).toEqual(["deleted", '{"answers":[{"question":"Where?","answer":"here"}]}']);
    expect(inputPushes(pushes)).toBe(1);
  });

  it.each([
    ["honours an approval given before the restart", "", "deleted"],
    ["doesn't make a call approved before the restart if the policy now denies it", "delete: deny", "not allowed by policy"],
  ])("%s", async (_name, tools, result) => {
    const { first, start, kill, mcp, llm, servers, alertId, answerAll } = await waiting();
    await answerAll(first);
    expect(first.db.$client.prepare("SELECT state, decision FROM agent_run_tool_calls WHERE name = 'k8s__delete'").get()).toEqual({ state: "pending", decision: "approved" });
    kill();

    const app = start({ servers: { k8s: { ...servers.k8s, tools } } });

    expect((await app.finished(alertId)).outcome).toBe("resolved");
    expect(mcp.calls).toHaveLength(tools ? 0 : 1);
    expect(toolResults(llm.requests[1]!.body.messages)[0]).toContain(result);
    expect(partsOf(await app.conversation(alertId), "approval_request")).toHaveLength(1);
  });

  it.each([
    ["after the restart", 400],
    ["while Hermano was down", -HOUR],
  ])("ends when the original awaiting-input deadline passes %s", async (_when, remaining) => {
    const { first, start, kill, pushes, mcp, alertId } = await waiting({ env: { ...PUSHOVER_ENV, HERMANO_AWAITING_INPUT_TIMEOUT_MS: String(3 * HOUR) } });
    pass(3 * HOUR - remaining, first);
    kill();

    const app = start();

    if (remaining > 0) expect(app.latest(alertId).state).toBe("awaiting_input");
    expect(await app.finished(alertId)).toMatchObject({ outcome: "timed_out", summary: "gave up waiting for input: no reply was given in time" });
    expect(await app.pending(alertId)).toEqual([]);
    expect(mcp.calls).toEqual([]);
    await vi.waitFor(() => expect(pushes).toHaveLength(2));
  });

  it("is cancelled when its alert turns out to have resolved", async () => {
    const { start, kill, llm, alertId } = await waiting();
    kill();

    const app = start();
    await app.fire("fp", "resolved");

    expect(await app.finished(alertId)).toMatchObject({ outcome: "cancelled", summary: "alert resolved before input was given" });
    expect(llm.requests).toHaveLength(1);
  });

  it.each(["awaiting_input", "pending"] as const)("is cancelled when Hermano stopped right after its alert resolved (%s)", async (state) => {
    const { first, start, kill, llm, alertId } = await waiting();
    first.db.update(alerts).set({ resolvedAt: new Date() }).where(eq(alerts.id, alertId)).run();
    if (state === "pending") first.db.update(delegations).set({ state, dispatchedAt: null, awaitingSince: null }).run();
    kill();

    const app = start();

    expect(app.latest(alertId)).toMatchObject({ state: "finished", outcome: "cancelled", summary: `alert resolved before ${state === "pending" ? "the run started" : "input was given"}` });
    expect(llm.requests).toHaveLength(1);
  });
});

describe("the dispatch timeout after a restart", () => {
  it.each([
    ["soon after the restart", 400, 0],
    ["later by the time spent waiting for a person", 400, HOUR],
    ["at once if it passed while Hermano was down", -HOUR, 0],
  ])("still counts from the original start: the run ends %s", async (_when, remaining, paused) => {
    const pushes = stubPushover();
    const llm = await startLlm(hang, hang);
    const { first, start, kill } = restartable(llm, { env: { ...PUSHOVER_ENV, HERMANO_DISPATCH_TIMEOUT_MS: String(3 * HOUR) } });
    first.addRule();
    const alertId = await first.fire();
    await vi.waitFor(() => expect(llm.requests).toHaveLength(1));
    first.db.update(delegations).set({ dispatchPausedMs: paused }).run();
    pass(3 * HOUR + paused - remaining, first);
    kill();

    const app = start();

    if (remaining > 0) await vi.waitFor(() => expect(llm.requests).toHaveLength(2));
    expect(await app.finished(alertId)).toMatchObject({ outcome: "timed_out", summary: "gave up waiting for the agent to finish" });
    expect(llm.requests).toHaveLength(remaining > 0 ? 2 : 1);
    await vi.waitFor(() => expect(pushes).toHaveLength(1));
  });
});

describe("a run whose MCP servers are slow to come back after a restart", () => {
  const LIST = { calls: [{ name: "k8s__list" }] };
  const status = (app: App) => JSON.parse(app.db.$client.prepare("SELECT unreachable_servers FROM agent_runs").pluck().get() as string) as string[];
  const outcome = (app: App) => app.latest(1).state === "finished" && app.latest(1).outcome;

  /** A run with servers k8s and grafana that was interrupted while it requested its second turn, and now has neither. */
  async function interrupted(latencyMs = 0) {
    const k8s = await startMcp({ tools: [tool("list")], onCall: () => text("pods"), latencyMs });
    const grafana = await startMcp({ tools: [tool("get")], latencyMs: latencyMs / 2 });
    const llm = await startLlm(LIST, hang, LIST, report());
    const { first, start, kill } = restartable(llm, { servers: { k8s: { url: k8s.url }, grafana: { url: grafana.url } } });
    first.addRule();
    await first.fire();
    await vi.waitFor(() => expect(llm.requests).toHaveLength(2));
    kill();
    await k8s.stop();
    await grafana.stop();
    stopTime();
    return { k8s, grafana, llm, start };
  }
  const tools = (llm: FakeLlm) => llm.requests[2]!.body.tools!.map((t) => (t.type === "function" ? t.function.name : ""));

  it("waits for them, and doesn't go on with only the first one that is back", async () => {
    const { k8s, grafana, llm, start } = await interrupted();
    const app = start();
    const begin = Date.now();
    await passTime(() => Date.now() > begin + 20_000);
    await grafana.start();
    await passTime(() => Date.now() > begin + 45_000);
    expect(llm.requests).toHaveLength(2);
    await k8s.start();
    await passTime(() => !!outcome(app));

    expect(outcome(app)).toBe("resolved");
    expect(tools(llm)).toEqual(["report_outcome", "ask_user", "wait", "k8s__list", "grafana__get"]);
    expect(k8s.calls).toHaveLength(2);
    expect((await app.conversation(1)).filter((entry) => entry.kind === "note")).toEqual([]);
  });

  // The servers take a moment to answer here, and the attempts to connect come as late as they can: after 1, 3, 7, 15, 30, 45, ... seconds.
  it.each([
    ["before the minute is over, but after an attempt that was meant to be the last but one", 5_000, 52_000],
    ["together, when the minute is over already", 70_000, 70_000],
  ])("doesn't leave out one that is back in time but takes a moment to connect to: %s", async (_when, grafanaBack, k8sBack) => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    const { k8s, grafana, llm, start } = await interrupted(100);
    const app = start();
    const begin = Date.now();
    await passTime(() => Date.now() - begin >= grafanaBack);
    await grafana.start();
    await passTime(() => Date.now() - begin >= k8sBack);
    await k8s.start();
    await passTime(() => llm.requests.length >= 3, 50);
    await passTime(() => !!outcome(app));

    expect(tools(llm)).toEqual(["report_outcome", "ask_user", "wait", "k8s__list", "grafana__get"]);
  });

  it("goes on without the ones that aren't back after a minute, but only then", async () => {
    const { k8s, llm, start } = await interrupted();
    await k8s.start();
    const app = start();

    expect(await passTime(() => llm.requests.length >= 3)).toBeGreaterThanOrEqual(60_000);
    await passTime(() => !!outcome(app));

    expect(outcome(app)).toBe("resolved");
    expect(status(app)).toEqual(["grafana"]);
    expect(tools(llm)).toEqual(["report_outcome", "ask_user", "wait", "k8s__list"]);
  });

  it("isn't held up beyond that minute by one that accepts connections but never answers", async () => {
    const { k8s, grafana, llm, start } = await interrupted();
    await k8s.start();
    const silent = await startMcp({ hang: true });
    const app = start({ servers: { k8s: { url: k8s.url }, grafana: { url: silent.url } } });

    expect(await passTime(() => llm.requests.length >= 3)).toBeLessThanOrEqual(62_000);
    await passTime(() => !!outcome(app));
    expect(status(app)).toEqual(["grafana"]);
    expect(grafana.calls).toEqual([]);
  });

  it("doesn't wait for one that it was already doing without", async () => {
    const { k8s, llm, start } = await interrupted();
    await k8s.start();
    const app = start();
    app.db.$client.prepare("UPDATE agent_runs SET unreachable_servers = '[\"grafana\"]'").run();
    // The run has begun to wait by now, with what was saved before.
    await suspendRuns(app.db);
    app.db.$client.close();

    const next = start();
    expect(await passTime(() => llm.requests.length >= 3)).toBeLessThan(30_000);
    await passTime(() => !!outcome(next));
    expect((await next.conversation(1)).filter((entry) => entry.kind === "note")).toEqual([]);
  });

  it("keeps trying when none is back until the run's time is up, and says so once", async () => {
    const { llm, start } = await interrupted();
    const app = start({ env: { HERMANO_DISPATCH_TIMEOUT_MS: "600000" } });
    expect(await passTime(() => !!outcome(app), 2000)).toBeGreaterThan(590_000);

    expect(app.latest(1)).toMatchObject({ outcome: "timed_out", summary: expect.stringMatching(/Last problem: MCP server "k8s" is unreachable: .*; MCP server "grafana" is unreachable: /) });
    expect(llm.requests).toHaveLength(2);
    expect((await app.conversation(1)).filter((entry) => entry.kind === "note")).toHaveLength(2);
  });

  it("stops waiting for them the moment Hermano shuts down again", async () => {
    const { start } = await interrupted();
    const app = start();
    const begin = Date.now();
    await passTime(() => Date.now() > begin + 10_000);
    await suspendRuns(app.db);
    expect(app.latest(1).state).toBe("running");
  });

  it("starts a delegation that hadn't started yet as soon as they are back", async () => {
    const k8s = await startMcp({ hang: true });
    const llm = await startLlm(report());
    const { first, start, kill } = restartable(llm, { servers: { k8s: { url: k8s.url } } });
    first.addRule();
    await first.fire();
    kill();
    const back = await startMcp({ tools: [tool("list")] });
    await back.stop();
    stopTime();

    const app = start({ servers: { k8s: { url: back.url } } });
    const begin = Date.now();
    await passTime(() => Date.now() > begin + 10_000);
    expect(app.latest(1).state).toBe("pending");
    await back.start();
    await passTime(() => !!outcome(app));
    expect(outcome(app)).toBe("resolved");
  });

  it("says when the gateway answers again after an outage that began before the restart", async () => {
    const down: ScriptedTurn = { failure: { status: 503, body: { error: { message: "down" } }, headers: { "retry-after": "600" } } };
    const llm = await startLlm(down, report());
    const { first, start, kill } = restartable(llm);
    first.addRule();
    const alertId = await first.fire();
    const texts = async (app: App) => partsOf((await app.conversation(alertId)).filter((entry) => entry.kind === "note"), "text").map((part) => part.type === "text" && part.text);
    await vi.waitFor(async () => expect(await texts(first)).toHaveLength(1));
    first.db.$client.prepare("UPDATE delegation_entries SET at = at - 300000 WHERE kind = 'note'").run();
    kill();

    const app = start();
    expect((await app.finished(alertId)).outcome).toBe("resolved");
    expect(await texts(app)).toEqual([expect.stringMatching(/^The agent is waiting/), "The LLM gateway answered again after 5 minutes."]);
  });

  it("times out as timed_out naming the LLM's last error when it is the gateway that isn't back", async () => {
    const llm = await startLlm(hang, ...Array.from({ length: 100 }, () => ({ failure: { status: 502, body: { error: { message: "no upstream" } } } })));
    const { first, start, kill } = restartable(llm, { env: { HERMANO_DISPATCH_TIMEOUT_MS: "300000" } });
    first.addRule();
    await first.fire();
    await vi.waitFor(() => expect(llm.requests).toHaveLength(1));
    kill();
    stopTime();

    const app = start();
    await passTime(() => !!outcome(app), 2000);
    expect(app.latest(1)).toMatchObject({ outcome: "timed_out", summary: expect.stringContaining("HTTP 502 no upstream") });
  });
});

describe("runs that wait for a slot during a restart", () => {
  const OVER = { HERMANO_DISPATCH_TIMEOUT_MS: String(HOUR) };
  const askWhere = { calls: [askUser("Where?")] };
  const answerWhere = async (app: App, alertId: number) => expect((await app.answer(alertId, (await app.questions(alertId))[0]!.id, [["here"]])).statusCode).toBe(200);

  it("continue those that were active first, then start the oldest, and never more than the limits allow", async () => {
    const { llm, asking, answer } = await startGatedLlm();
    const { first, start, kill } = restartable(llm, { env: { HERMANO_GLOBAL_MAX_PARALLEL_RUNS: "2" } });
    first.addRule();
    first.addRule({ name: "nodes", matchers: { alertname: "Node" } });
    const asked = await first.fire("a-asked");
    await asking("a-asked");
    answer("a-asked", askWhere);
    await first.awaitingInput(asked);
    await first.fire("b-active");
    await first.fire("c-active", "firing", "Node");
    await first.fire("d-queued");
    await first.fire("e-queued", "firing", "Node");
    await asking("b-active", "c-active");
    // Older than the active ones, but it has no slot.
    await answerWhere(first, asked);
    const statuses = { "a-asked": "running (waits: rule)", "b-active": "running", "c-active": "running", "d-queued": "pending (waits: rule)", "e-queued": "pending (waits: rule)" };
    expect(await first.statuses()).toEqual(statuses);
    kill();
    answer("b-active");
    answer("c-active");

    const app = start();

    expect(await app.statuses()).toEqual(statuses);
    await asking("b-active", "c-active");
    answer("b-active", report());
    await asking("a-asked", "c-active");
    answer("a-asked", report());
    await asking("c-active", "d-queued");
    answer("c-active", report());
    await asking("d-queued", "e-queued");
    expect(llm.requests).toHaveLength(8);
  });

  it("make those that were active wait too when the limits were lowered, without counting that towards the dispatch timeout", async () => {
    const { llm, asking, answer } = await startGatedLlm();
    const { first, start, kill } = restartable(llm, { env: { ...OVER, HERMANO_PER_RULE_MAX_PARALLEL_RUNS: "3" } });
    first.addRule();
    const ids = [await first.fire("a"), await first.fire("b"), await first.fire("c")];
    await asking("a", "b", "c");
    kill();
    for (const fingerprint of ["a", "b", "c"]) answer(fingerprint);

    const app = start({ env: { ...OVER, HERMANO_GLOBAL_MAX_PARALLEL_RUNS: "1", HERMANO_PER_RULE_MAX_PARALLEL_RUNS: "3" } });

    expect(await app.statuses()).toEqual({ a: "running", b: "running (waits: global)", c: "running (waits: global)" });
    await asking("a");
    answer("a", report());
    await asking("b");
    pass(2 * HOUR, app);
    // Only the time with a slot counts, so b is over its timeout, unlike c.
    running.push({ stop: startSweeper(app.db, app.config, { intervalMs: 5 }) });
    expect((await app.finished(ids[1]!)).outcome).toBe("timed_out");
    answer("b");
    await asking("c");
    expect(app.latest(ids[2]!).dispatchPausedMs).toBeGreaterThanOrEqual(2 * HOUR);
    answer("c", report());
    expect((await app.finished(ids[2]!)).outcome).toBe("resolved");
  });

  it.each(["pending", "answered"])("doesn't count the wait towards the dispatch timeout, before, during and after the stop (%s)", async (kind) => {
    const { llm, asking, answer } = await startGatedLlm();
    const { first, start, kill } = restartable(llm, { env: OVER });
    first.addRule();
    const waiting = await first.fire("a");
    if (kind === "answered") {
      await asking("a");
      answer("a", askWhere);
      await first.awaitingInput(waiting);
      const active = await first.fire("b");
      await asking("b");
      await answerWhere(first, waiting);
      expect(await first.statuses()).toEqual({ a: "running (waits: rule)", b: "running" });
      pass(2 * HOUR, first);
      kill();
      answer("b");
      // Over its own timeout, so the slot is free at once.
      const app = start();
      expect((await app.finished(active)).outcome).toBe("timed_out");
      await asking("a");
      expect(app.latest(waiting)).toMatchObject({ state: "running", queuedSince: null });
      expect(app.latest(waiting).dispatchPausedMs).toBeGreaterThanOrEqual(2 * HOUR);
      answer("a", report());
      expect((await app.finished(waiting)).outcome).toBe("resolved");
      return;
    }
    const queued = await first.fire("b");
    await asking("a");
    pass(2 * HOUR, first);
    kill();
    answer("a");
    const app = start();
    expect((await app.finished(waiting)).outcome).toBe("timed_out");
    await asking("b");
    expect(app.latest(queued)).toMatchObject({ state: "running", queuedSince: null, dispatchPausedMs: 0 });
    answer("b", report());
    expect((await app.finished(queued)).outcome).toBe("resolved");
  });

  it("are cancelled when their alert resolved right before the stop, and the next one starts", async () => {
    const { llm, asking, answer } = await startGatedLlm();
    const { first, start, kill } = restartable(llm);
    first.addRule();
    await first.fire("a");
    const resolved = await first.fire("b");
    await first.fire("c");
    await asking("a");
    first.db.update(alerts).set({ resolvedAt: new Date() }).where(eq(alerts.id, resolved)).run();
    kill();
    answer("a");

    const app = start();

    expect(await app.statuses()).toEqual({ a: "running", b: "cancelled", c: "pending (waits: rule)" });
    await asking("a");
    answer("a", report());
    await asking("c");
  });

  it("stay as they are when Hermano shuts down, which starts none of them", async () => {
    const { llm, asking, answer } = await startGatedLlm();
    const { first, start, kill } = restartable(llm);
    first.addRule();
    const asked = await first.fire("a");
    await asking("a");
    answer("a", askWhere);
    await first.awaitingInput(asked);
    await first.fire("b");
    await first.fire("c");
    await asking("b");
    await answerWhere(first, asked);
    const rows = first.db.select().from(delegations).all();

    await suspendRuns(first.db);

    expect(first.db.select().from(delegations).all()).toEqual(rows);
    expect(llm.requests).toHaveLength(2);
    kill();
    answer("b");
    const app = start();
    for (const fingerprint of ["b", "a", "c"]) {
      await asking(fingerprint);
      answer(fingerprint, report());
    }
    await vi.waitFor(async () => expect(await app.statuses()).toEqual({ a: "resolved", b: "resolved", c: "resolved" }));
  });
});

describe("a graceful shutdown", () => {
  it.each(["connecting", "requesting a turn", "calling a tool", "waiting for a person"])("stops a run that is %s without an outcome, for the next start to resume", async (doing) => {
    const pushes = stubPushover();
    let cancelled = 0;
    const mcp = await startMcp({
      tools: [tool("slow")],
      hang: doing === "connecting",
      onCall: (_name, _args, signal) => new Promise((resolve) => signal.addEventListener("abort", () => resolve((cancelled++, text("late"))))),
    });
    const before: Record<string, ScriptedTurn[]> = {
      "requesting a turn": [hang],
      "calling a tool": [{ calls: [{ name: "k8s__slow" }] }],
      "waiting for a person": [{ calls: [askUser("Where?")] }],
    };
    const llm = await startLlm(...(before[doing] ?? []), report({ outcome: "mitigated" }));
    const { first, start, kill } = restartable(llm, { servers: { k8s: { url: mcp.url } }, env: PUSHOVER_ENV });
    first.addRule();
    const alertId = await first.fire();
    if (doing === "connecting") await vi.waitFor(() => expect(mcp.requests).toHaveLength(1));
    if (doing === "requesting a turn") await vi.waitFor(() => expect(llm.requests).toHaveLength(1));
    if (doing === "calling a tool") await vi.waitFor(() => expect(mcp.calls).toHaveLength(1));
    if (doing === "waiting for a person") {
      await first.awaitingInput(alertId);
      await vi.waitFor(() => expect(pushes).toHaveLength(1));
    }
    const state = { connecting: "pending", "waiting for a person": "awaiting_input" }[doing] ?? "running";
    const conversation = await first.conversation(alertId);

    await suspendRuns(first.db);

    // It has really stopped: the servers know, and there is nothing left to happen.
    if (doing === "calling a tool") expect([cancelled, mcp.sessions.size]).toEqual([1, 0]);
    if (doing === "requesting a turn") await vi.waitFor(() => expect(llm.aborted).toBe(1));
    expect(first.latest(alertId)).toMatchObject({ state, outcome: null, summary: null, completedAt: null });
    expect(await first.conversation(alertId)).toEqual(conversation);
    expect(pushes).toHaveLength(inputPushes(pushes));
    kill();

    const app = start(doing === "connecting" ? { servers: {} } : {});
    if (doing === "waiting for a person") await app.answer(alertId, (await app.questions(alertId))[0]!.id, [["here"]]);

    expect((await app.finished(alertId)).outcome).toBe("mitigated");
    expect(mcp.calls).toHaveLength(doing === "calling a tool" ? 1 : 0);
    await vi.waitFor(() => expect(pushes).toHaveLength(inputPushes(pushes) + 1));
    expect(inputPushes(pushes)).toBe(doing === "waiting for a person" ? 1 : 0);
  });

  it("resolves when there is nothing to stop", async () => {
    await expect(suspendRuns(createTestDb())).resolves.toBeUndefined();
  });
});
