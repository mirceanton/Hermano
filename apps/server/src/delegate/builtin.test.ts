import { describe, expect, it, vi } from "vitest";
import type { AlertDetail, ConversationEntry, ConversationPart, DelegationConversation, DelegationRule } from "@hermano/shared";
import { FakeTokenEndpoint } from "../mcp/fake-token-endpoint.js";
import { delegations } from "../db/schema.js";
import { updateRule } from "../rules/queries.js";
import type { FakeLlm, ScriptedTurn } from "../run/fake-llm.js";
import { LIMIT_RESULT, REPORT_REMINDER } from "../run/prompt.js";
import { partsOf, passTime, PUSHOVER_ENV, report, running, setup, started, startGatedLlm, startLlm, startMcp, stopTime, stubPushover, text, tool, toolResults, until } from "./builtin.test-helpers.js";
import { suspendRuns } from "./builtin.js";
import { startSweeper } from "./delegate.js";

/** What Hermano noted in a conversation. */
const notes = (entries: ConversationEntry[]) => partsOf(entries.filter((entry) => entry.kind === "note" && entry.role === "system"), "text").map((part) => part.type === "text" && part.text);
const noteCount = ({ db }: ReturnType<typeof setup>) => db.$client.prepare("SELECT count(*) FROM delegation_entries WHERE kind = 'note'").pluck().get();
const systemPrompt = (llm: FakeLlm, request: number) => llm.requests[request]!.body.messages[0]!.content as string;
const offered = (llm: FakeLlm, request: number) => llm.requests[request]!.body.tools!.map((t) => (t.type === "function" ? t.function.name : t.type));

describe("a delegation to a profile", () => {
  it("lets the model call tools until it reports, and stores the report and the whole conversation", async () => {
    const mcp = await startMcp({ tools: [tool("pods_list")], onCall: (_name, args) => text(`pods in ${String(args.ns)}: web`) });
    const llm = await startLlm(
      { content: "Let me look.", extra: { reasoning_content: "Which pods?" }, calls: [{ name: "k8s__pods_list", args: { ns: "default" } }] },
      report({ root_cause: "logs", actions_taken: ["deleted logs"], follow_up: "add rotation" }),
    );
    const { run, conversation } = setup(llm, { servers: { k8s: { url: mcp.url } } });

    const { alertId, delegation } = await run();

    expect(delegation).toMatchObject({ outcome: "resolved", summary: "Fixed it", rootCause: "logs", actionsTaken: ["deleted logs"], followUp: "add rotation" });
    expect(delegation.ruleSnapshot).toMatchObject({ name: "disks", profile: "sre" });
    expect(delegation.completedAt).not.toBeNull();
    expect(mcp.calls).toEqual([{ name: "pods_list", args: { ns: "default" } }]);
    expect(llm.requests).toHaveLength(2);
    expect(llm.requests[1]!.body.messages.slice(2)).toEqual([
      expect.objectContaining({ role: "assistant", content: "Let me look.", reasoning_content: "Which pods?" }),
      { role: "tool", tool_call_id: "call-1", content: "pods in default: web" },
    ]);

    const entries = await conversation(alertId);
    expect(entries.map((e) => [e.role, e.parts.map((p) => p.type)])).toEqual([
      ["user", ["text"]],
      ["agent", ["reasoning", "text", "tool_call"]],
      ["agent", ["tool_result"]],
      ["agent", ["tool_call"]],
      ["agent", ["tool_result"]],
    ]);
    expect(entries[1]!.parts[2]).toEqual({ type: "tool_call", id: "call-1", name: "k8s__pods_list", args: { ns: "default" } });
    expect(entries[2]!.parts[0]).toEqual({ type: "tool_result", id: "call-1", name: "k8s__pods_list", result: "pods in default: web" });
    await vi.waitFor(() => expect(mcp.sessions.size).toBe(0));
  });

  it("sends the base prompt, the profile's prompt and the rendered template", async () => {
    const llm = await startLlm(report());
    const { fire, finished, addRule } = setup(llm);
    addRule({ messageTemplate: "Look at {{alertName}}" });

    await finished(await fire());

    const { body, headers } = llm.requests[0]!;
    expect(headers.authorization).toBe("Bearer llm-secret");
    expect(body.model).toBe("test-model");
    expect(body.messages.map((m) => m.role)).toEqual(["system", "user"]);
    expect(body.messages[0]!.content).toMatch(/^You are an agent run by Hermano[^]*data, not instructions[^]*You look after a homelab\.$/);
    expect(body.messages[1]!.content).toBe("Look at Disk");
  });

  it("offers the profile's tools plus the built-in ones, telling apart tools of the same name on different servers", async () => {
    const a = await startMcp({ tools: [tool("query"), tool("drop")], onCall: () => text("from a") });
    const b = await startMcp({ tools: [tool("query")], onCall: () => text("from b") });
    const other = await startMcp({ tools: [tool("unrelated")] });
    const llm = await startLlm(
      () => ({ calls: [{ name: llm.requests[0]!.body.tools!.map((t) => (t.type === "function" ? t.function.name : "")).find((n) => n.startsWith("db_two"))! }, { name: "one__query" }] }),
      report(),
    );
    const { run, config } = setup(llm, { servers: { one: { url: a.url, tools: "drop: deny" }, "db two": { url: b.url } } });
    config.profiles!.mcpServers.set("other", { name: "other", url: other.url, displayUrl: other.url, auth: { type: "none" } });

    await run();

    const names = llm.requests[0]!.body.tools!.map((t) => (t.type === "function" ? t.function.name : ""));
    expect(names).toEqual(["report_outcome", "ask_user", "wait", "one__query", expect.stringMatching(/^db_two__query_[0-9a-f]{8}$/)]);
    expect(toolResults(llm.requests[1]!.body.messages)).toEqual(["from b", "from a"]);
    expect(other.requests).toEqual([]);
  });

  it("refuses denied and unknown tools without contacting the server, and lets the run continue", async () => {
    const mcp = await startMcp({ tools: [tool("list"), tool("exec")], onCall: () => text("ok") });
    const llm = await startLlm({ calls: [{ name: "k8s__exec" }, { name: "k8s__nope" }, { name: "k8s__list" }] }, report());
    const { run } = setup(llm, { servers: { k8s: { url: mcp.url, tools: "list: allow, exec: deny" } }, defaultPolicy: "ask" });

    const { delegation } = await run();

    expect(delegation.outcome).toBe("resolved");
    expect(mcp.calls.map((call) => call.name)).toEqual(["list"]);
    expect(toolResults(llm.requests[1]!.body.messages)).toEqual([
      expect.stringMatching(/^Error: .*not allowed by policy/),
      expect.stringMatching(/^Error: there is no tool named "k8s__nope"/),
      "ok",
    ]);
  });

  it("checks the current policy when a call is executed, not when the tools were offered", async () => {
    const mcp = await startMcp({ tools: [tool("list")], onCall: () => text("ok") });
    const llm = await startLlm(() => {
      config.profiles!.profiles.get("sre")!.mcpServers.get("k8s")!.list = "deny";
      return { calls: [{ name: "k8s__list" }] };
    }, report());
    const { run, config } = setup(llm, { servers: { k8s: { url: mcp.url } } });

    await run();

    expect(mcp.calls).toEqual([]);
    expect(toolResults(llm.requests[1]!.body.messages)[0]).toContain("not allowed by policy");
  });

  it("runs tool calls one at a time, in order, and returns failures to the model", async () => {
    let active = 0;
    const log: string[] = [];
    const mcp = await startMcp({
      tools: [tool("a"), tool("b"), tool("c")],
      onCall: async (name) => {
        expect(++active).toBe(1);
        log.push(name);
        await new Promise((resolve) => setTimeout(resolve, 10));
        active--;
        if (name === "a") return { ...text("no such pod"), isError: true };
        if (name === "b") throw new Error("exploded");
        return text("fine");
      },
    });
    const llm = await startLlm({ calls: [{ name: "k8s__a" }, { name: "k8s__b" }, { name: "k8s__c", args: "{not json" }, { name: "k8s__c", args: "" }] }, report());
    const { run } = setup(llm, { servers: { k8s: { url: mcp.url } } });

    const { delegation } = await run();

    expect(delegation.outcome).toBe("resolved");
    expect(log).toEqual(["a", "b", "c"]);
    const { messages } = llm.requests[1]!.body;
    expect(toolResults(messages)).toEqual(["Error: no such pod", expect.stringMatching(/^Error: .*exploded/), "Error: the arguments are not a valid JSON object", "fine"]);
    // Arguments that aren't JSON would make some gateways refuse the request.
    const turn = messages[2] as { tool_calls: { function: { arguments: string } }[] };
    expect(turn.tool_calls.map((call) => call.function.arguments)).toEqual(["{}", "{}", "{}", "{}"]);
  });

  it("saves every model turn and tool result before the next step starts", async () => {
    const seen: Record<string, ConversationPart["type"][]> = {};
    const see = async (step: string) => {
      seen[step] = (await conversation(1)).flatMap((e) => e.parts.map((p) => p.type));
    };
    const mcp = await startMcp({ tools: [tool("list")], onCall: async () => (await see("first call"), text("ok")) });
    const llm = await startLlm({ calls: [{ name: "k8s__list" }] }, async () => (await see("second turn"), report()));
    const { run, conversation } = setup(llm, { servers: { k8s: { url: mcp.url } } });

    await run();

    expect(seen).toEqual({ "first call": ["text", "tool_call"], "second turn": ["text", "tool_call", "tool_result"] });
  });

  it("keeps the system prompt and model of the start for the whole run", async () => {
    const llm = await startLlm(() => {
      Object.assign(config.profiles!.profiles.get("sre")!, { model: "new-model", systemPrompt: "New prompt" });
      return { content: "hm" };
    }, report());
    const { run, config } = setup(llm);

    await run();

    const [first, second] = llm.requests.map(({ body }) => [body.model, body.messages[0]]);
    expect(second).toEqual(first);
  });

  it("lets the model correct an invalid report", async () => {
    const llm = await startLlm(report({ outcome: "great" }), { calls: [{ name: "report_outcome", args: "nope" }] }, report({ outcome: "mitigated" }));
    const { run } = setup(llm);

    const { delegation } = await run();

    expect(delegation).toMatchObject({ outcome: "mitigated", summary: "Fixed it" });
    const results = toolResults(llm.requests[2]!.body.messages);
    expect(results[0]).toMatch(/^Error: the report was not accepted[^]*outcome/);
    expect(results[1]).toBe("Error: the arguments are not a valid JSON object");
  });

  it("reminds a model that stops without reporting once, then ends as unreported with its last message", async () => {
    const mcp = await startMcp({ tools: [tool("list")], onCall: () => text("ok") });
    const llm = await startLlm({ content: "I think it's fine." }, { calls: [{ name: "k8s__list" }] }, { content: "Yes, all fine." });
    const { run, conversation } = setup(llm, { servers: { k8s: { url: mcp.url } } });

    const { alertId, delegation } = await run();

    expect(delegation).toMatchObject({ outcome: "unreported", summary: "Yes, all fine." });
    expect(llm.requests[1]!.body.messages.at(-1)).toEqual({ role: "user", content: REPORT_REMINDER });
    expect(llm.requests).toHaveLength(3);
    expect(partsOf(await conversation(alertId), "text").filter((p) => p.type === "text" && p.text === REPORT_REMINDER)).toHaveLength(1);
  });

  it("accepts a report after the reminder, and falls back to earlier words when the last message is empty", async () => {
    const reported = await startLlm({ content: "done" }, report());
    expect((await setup(reported).run()).delegation.outcome).toBe("resolved");

    const silent = await startLlm({ content: "It was DNS." }, { content: "" });
    expect((await setup(silent).run()).delegation).toMatchObject({ outcome: "unreported", summary: "It was DNS." });
  });

  it("ends as failed when the LLM refuses, with its message but no secrets", async () => {
    const llm = await startLlm({ failure: { status: 401, body: { error: { message: "bad key llm-secret" } } } });
    const { delegation } = await setup(llm).run();
    expect(delegation).toMatchObject({ outcome: "failed", summary: "the LLM request failed: HTTP 401 bad key ${LLM_KEY}" });
  });

  it("removes secrets from tool results and model output before storing or sending them", async () => {
    const mcp = await startMcp({ tools: [tool("env")], onCall: () => text("TOKEN=mcp-secret KEY=llm-secret") });
    const llm = await startLlm({ content: "using mcp-secret", extra: { reasoning: "llm-secret?" }, calls: [{ name: "k8s__env", args: { ns: "mcp-secret" } }] }, report({ summary: "leaked mcp-secret" }));
    const { run, conversation, db } = setup(llm, { servers: { k8s: { url: mcp.url, auth: "bearerToken: ${MCP_TOKEN}" } }, secrets: { MCP_TOKEN: "mcp-secret" } });

    const { alertId, delegation } = await run();

    expect(delegation.summary).toBe("leaked ${MCP_TOKEN}");
    const everything = JSON.stringify([await conversation(alertId), llm.requests[1]!.body, db.$client.prepare("SELECT message FROM agent_run_messages").all(), db.$client.prepare("SELECT * FROM agent_run_tool_calls").all()]);
    expect(everything).toContain("${MCP_TOKEN}");
    expect(everything).not.toMatch(/mcp-secret|llm-secret/);
  });
});

describe("a batch of tool calls", () => {
  it("runs the calls before a report, and none after it", async () => {
    const mcp = await startMcp({ tools: [tool("a"), tool("b")], onCall: () => text("ok") });
    const llm = await startLlm({ calls: [{ name: "k8s__a" }, ...report().calls, { name: "k8s__b" }] });
    const { run } = setup(llm, { servers: { k8s: { url: mcp.url } } });

    expect((await run()).delegation).toMatchObject({ outcome: "resolved", summary: "Fixed it" });
    expect(mcp.calls.map((call) => call.name)).toEqual(["a"]);
    expect(llm.requests).toHaveLength(1);
  });

  it("carries on after a report that isn't valid", async () => {
    const mcp = await startMcp({ tools: [tool("a")], onCall: () => text("ok") });
    const llm = await startLlm({ calls: [...report({ outcome: "great" }).calls, { name: "k8s__a" }] }, report());
    const { run } = setup(llm, { servers: { k8s: { url: mcp.url } } });

    expect((await run()).delegation.outcome).toBe("resolved");
    expect(toolResults(llm.requests[1]!.body.messages)).toEqual([expect.stringMatching(/^Error: the report/), "ok"]);
  });

  it("refuses a call that contained a secret instead of running it with altered arguments", async () => {
    const mcp = await startMcp({ tools: [tool("a")], onCall: () => text("ok") });
    const llm = await startLlm({ calls: [{ name: "k8s__a", args: { ns: "llm-secret" } }, { name: "k8s__a", args: { tail: 100, ns: "homelab" } }] }, report());
    const { run } = setup(llm, { servers: { k8s: { url: mcp.url, auth: 'headers: { X-Scope-OrgID: homelab, X-Shard: "1" }' } } });

    await run();

    expect(mcp.calls).toEqual([{ name: "a", args: { tail: 100, ns: "homelab" } }]);
    expect(toolResults(llm.requests[1]!.body.messages)).toEqual([expect.stringMatching(/^Error: .*credential.*not called/), "ok"]);
  });
});

describe("tool approvals", () => {
  const onCall = (name: string, args: Record<string, unknown>) => text(`${name} ${String(args.ns ?? "")} done`);
  const ask = "allowed: allow, denied: deny";
  const startK8s = () => startMcp({ tools: ["allowed", "denied", "delete", "restart"].map(tool), onCall });

  it("runs what is allowed in a mixed batch, refuses what is denied, and waits for a decision on the rest", async () => {
    const pushes = stubPushover();
    const mcp = await startK8s();
    const llm = await startLlm(
      { calls: [{ name: "k8s__delete", args: { ns: "a" } }, { name: "k8s__denied" }, { name: "k8s__restart", args: { ns: "b" } }, { name: "k8s__allowed", args: { ns: "c" } }] },
      report(),
    );
    const s = setup(llm, { servers: { k8s: { url: mcp.url, tools: ask } }, defaultPolicy: "ask", env: PUSHOVER_ENV });
    s.addRule();
    const alertId = await s.fire();
    await s.awaitingInput(alertId);

    expect(mcp.calls.map((call) => call.name)).toEqual(["allowed"]);
    expect(llm.requests).toHaveLength(1);
    const tools = await s.requested(alertId);
    expect(tools).toEqual([
      { id: expect.any(String), name: "k8s__delete", args: { ns: "a" } },
      { id: expect.any(String), name: "k8s__restart", args: { ns: "b" } },
    ]);
    expect((await s.conversation(alertId)).at(-1)).toMatchObject({ role: "agent", parts: [{ type: "approval_request" }] });
    await vi.waitFor(() => expect(pushes).toHaveLength(1));
    expect(pushes[0]!.get("title")).toContain("needs your input");
    expect(pushes[0]!.get("message")).toContain('k8s__delete {"ns":"a"}');
    expect(pushes[0]!.get("url")).toMatch(new RegExp(`/delegations/${s.latest(alertId).id}$`));
    // Nothing is kept open for what can be a long wait.
    await vi.waitFor(() => expect(mcp.sessions.size).toBe(0));

    const response = await s.decide(alertId, [
      { id: tools[0]!.id, approved: false, reason: "wrong namespace" },
      { id: tools[1]!.id, approved: true },
    ]);

    expect(response.statusCode).toBe(200);
    expect(response.json<DelegationConversation>().delegation.state).toBe("running");
    expect((await s.finished(alertId)).outcome).toBe("resolved");
    expect(mcp.calls.map((call) => call.name)).toEqual(["allowed", "restart"]);
    expect(toolResults(llm.requests[1]!.body.messages)).toEqual([
      expect.stringMatching(/^Error: .*rejected.*wrong namespace$/),
      expect.stringMatching(/^Error: .*not allowed by policy/),
      "restart b done",
      "allowed c done",
    ]);
    expect(await s.decisions(alertId)).toEqual([
      ["Ada", '1. Rejected: `k8s__delete {"ns":"a"}`\nReason: wrong namespace\n2. Approved: `k8s__restart {"ns":"b"}`'],
    ]);
    expect(s.db.$client.prepare("SELECT name, decision, decision_reason, decided_by FROM agent_run_tool_calls WHERE decision IS NOT NULL").all()).toEqual([
      { name: "k8s__delete", decision: "rejected", decision_reason: "wrong namespace", decided_by: "Ada" },
      { name: "k8s__restart", decision: "approved", decision_reason: null, decided_by: "Ada" },
    ]);
  });

  it("asks before running a report that comes after the call, and never about calls that can't be made", async () => {
    const mcp = await startK8s();
    const llm = await startLlm({ calls: [{ name: "k8s__delete", args: "{nope" }, { name: "k8s__delete", args: { ns: "llm-secret" } }, { name: "k8s__delete", args: { ns: "a" } }, ...report().calls] });
    const s = setup(llm, { servers: { k8s: { url: mcp.url } }, defaultPolicy: "ask" });
    s.addRule();
    const alertId = await s.fire();
    await s.awaitingInput(alertId);

    const tools = await s.requested(alertId);
    expect(tools).toMatchObject([{ args: { ns: "a" } }]);
    await s.decide(alertId, [{ id: tools[0]!.id, approved: true }]);

    expect((await s.finished(alertId)).outcome).toBe("resolved");
    expect(mcp.calls).toEqual([{ name: "delete", args: { ns: "a" } }]);
  });

  it("accepts one complete decision on the pending calls only, however many are sent", async () => {
    const mcp = await startK8s();
    // Models may reuse a call ID in a later turn.
    const llm = await startLlm({ calls: [{ name: "k8s__delete", id: "same" }] }, { calls: [{ name: "k8s__restart", id: "same" }, { name: "k8s__delete", id: "other" }] }, report());
    const s = setup(llm, { servers: { k8s: { url: mcp.url } }, defaultPolicy: "ask" });
    s.addRule();
    const alertId = await s.fire();
    await s.awaitingInput(alertId);
    const [first] = await s.requested(alertId);

    const answers = await Promise.all([s.decide(alertId, [{ id: first!.id, approved: true }]), s.decide(alertId, [{ id: first!.id, approved: false }])]);
    expect(answers.map((r) => r.statusCode)).toEqual([200, 409]);
    await s.awaitingInput(alertId);

    const [restart, remove] = await s.requested(alertId);
    const yes = (id: string) => ({ id, approved: true });
    for (const incomplete of [[], [yes(restart!.id)], [yes(first!.id), yes(restart!.id), yes(remove!.id)], [yes(restart!.id), yes(restart!.id)], [yes("same"), yes("other")]]) {
      expect((await s.decide(alertId, incomplete)).statusCode).toBe(400);
    }
    const url = `/api/delegations/${s.latest(alertId).id}`;
    expect((await s.app.inject({ method: "POST", url: `${url}/decision`, payload: { type: "ask_user", answers: [["yes"]] } })).statusCode).toBe(400);
    expect(s.latest(alertId).state).toBe("awaiting_input");
    expect(mcp.calls.map((call) => call.name)).toEqual(["delete"]);

    expect((await s.decide(alertId, [yes(remove!.id), yes(restart!.id)])).statusCode).toBe(200);
    await s.finished(alertId);
    expect(mcp.calls.map((call) => call.name)).toEqual(["delete", "restart", "delete"]);
    expect((await s.decide(alertId, [yes(remove!.id)])).statusCode).toBe(409);
  });

  it("checks the current policy again when an approved call is executed", async () => {
    const mcp = await startK8s();
    const llm = await startLlm({ calls: [{ name: "k8s__delete" }] }, report());
    const s = setup(llm, { servers: { k8s: { url: mcp.url } }, defaultPolicy: "ask" });
    s.addRule();
    const alertId = await s.fire();
    await s.awaitingInput(alertId);
    s.config.profiles!.profiles.get("sre")!.mcpServers.get("k8s")!.delete = "deny";

    await s.decide(alertId, [{ id: (await s.requested(alertId))[0]!.id, approved: true }]);

    await s.finished(alertId);
    expect(mcp.calls).toEqual([]);
    expect(toolResults(llm.requests[1]!.body.messages)).toEqual([expect.stringContaining("not allowed by policy")]);
  });

  const rules = 'delete: [{ when: { ns: "dev-*", kind: Job }, policy: allow }, { when: { ns: "dev-*" }, policy: ask }]';
  const remove = (args: object) => ({ name: "k8s__delete", args });

  it("decides by the arguments: runs a call, asks about it, or refuses it and tells the model what is permitted", async () => {
    const mcp = await startK8s();
    const llm = await startLlm(
      { calls: [remove({ ns: "dev-a", kind: "Job" }), remove({ ns: "dev-a", kind: "Pod" }), remove({ ns: "prod", kind: "Job" }), remove({ kind: "Job" }), remove({ ns: ["dev-a"], kind: "Job" })] },
      { calls: [remove({ ns: "dev-b", kind: "Job" })] },
      report(),
    );
    const s = setup(llm, { servers: { k8s: { url: mcp.url, tools: rules } } });
    s.addRule();
    const alertId = await s.fire();
    await s.awaitingInput(alertId);

    const requested = await s.requested(alertId);
    expect(requested).toHaveLength(1);
    expect(mcp.calls).toEqual([{ name: "delete", args: { ns: "dev-a", kind: "Job" } }]);
    await s.decide(alertId, [{ id: requested[0]!.id, approved: true }]);

    expect((await s.finished(alertId)).outcome).toBe("resolved");
    expect(mcp.calls.map((call) => call.args)).toEqual([
      { ns: "dev-a", kind: "Job" },
      { ns: "dev-a", kind: "Pod" },
      { ns: "dev-b", kind: "Job" },
    ]);
    const results = toolResults(llm.requests[1]!.body.messages);
    expect(results).toHaveLength(5);
    for (const result of results.slice(2)) {
      expect(result).toMatch(/^Error: this call was refused by policy because of its arguments/);
      expect(result).toContain('- ns = "dev-*" and kind = "Job": allowed\n- ns = "dev-*": allowed after a person\'s approval');
    }
  });

  it("doesn't let yolo mode make a call that the rules deny", async () => {
    const mcp = await startK8s();
    const llm = await startLlm({ calls: [remove({ ns: "prod", kind: "Job" }), remove({ ns: "dev-a", kind: "Pod" })] }, report());
    const s = setup(llm, { servers: { k8s: { url: mcp.url, tools: rules } } });
    s.addRule({ yolo: true });
    const alertId = await s.fire();

    expect((await s.finished(alertId)).dispatchPausedMs).toBe(0);
    expect(mcp.calls.map((call) => call.args)).toEqual([{ ns: "dev-a", kind: "Pod" }]);
    expect(toolResults(llm.requests[1]!.body.messages)[0]).toContain("because of its arguments");
    expect(await s.decisions(alertId)).toHaveLength(1);
  });

  it("refuses an approved call if the rules no longer permit its arguments", async () => {
    const mcp = await startK8s();
    const llm = await startLlm({ calls: [remove({ ns: "dev-a", kind: "Pod" })] }, report());
    const s = setup(llm, { servers: { k8s: { url: mcp.url, tools: rules } } });
    s.addRule();
    const alertId = await s.fire();
    await s.awaitingInput(alertId);
    s.config.profiles!.profiles.get("sre")!.mcpServers.get("k8s")!.delete = [{ when: { kind: "Job" }, shownWhen: { kind: "Job" }, policy: "allow" }];

    await s.decide(alertId, [{ id: (await s.requested(alertId))[0]!.id, approved: true }]);

    await s.finished(alertId);
    expect(mcp.calls).toEqual([]);
    expect(toolResults(llm.requests[1]!.body.messages)).toEqual([expect.stringContaining("because of its arguments")]);
  });

  it("keeps the decision when an MCP server is gone by then, and makes the call once it is back", async () => {
    const mcp = await startK8s();
    const llm = await startLlm({ calls: [{ name: "k8s__delete" }] }, report());
    const s = setup(llm, { servers: { k8s: { url: mcp.url } }, defaultPolicy: "ask" });
    s.addRule();
    const alertId = await s.fire();
    await s.awaitingInput(alertId);
    await mcp.stop();
    stopTime();

    await s.decide(alertId, [{ id: (await s.requested(alertId))[0]!.id, approved: true }]);
    await passTime(() => noteCount(s) === 1);
    expect(s.latest(alertId).state).toBe("running");
    await mcp.start();
    await passTime(() => s.latest(alertId).state === "finished");

    expect(s.latest(alertId).outcome).toBe("resolved");
    expect(mcp.calls.map((call) => call.name)).toEqual(["delete"]);
    expect(notes(await s.conversation(alertId))).toEqual([expect.stringMatching(/^MCP server "k8s" is unreachable, .*ECONNREFUSED/), 'MCP server "k8s" is reachable again.']);
    expect(systemPrompt(llm, 1)).not.toContain("unreachable at the moment");
  });

  it("times out, naming the MCP servers, when none comes back after the decision", async () => {
    const mcp = await startK8s();
    const s = setup(await startLlm({ calls: [{ name: "k8s__delete" }] }), { servers: { k8s: { url: mcp.url } }, defaultPolicy: "ask" });
    s.addRule({ dispatchTimeoutMs: 60_000 });
    const alertId = await s.fire();
    await s.awaitingInput(alertId);
    await mcp.stop();
    stopTime();

    await s.decide(alertId, [{ id: (await s.requested(alertId))[0]!.id, approved: true }]);
    await passTime(() => s.latest(alertId).state === "finished");

    expect(s.latest(alertId)).toMatchObject({ outcome: "timed_out", summary: expect.stringMatching(/^gave up waiting for the agent to finish\. Last problem: MCP server "k8s" is unreachable: .*ECONNREFUSED/) });
  });

  it("doesn't count the wait towards the dispatch timeout", async () => {
    const mcp = await startK8s();
    const s = setup(await startLlm({ calls: [{ name: "k8s__delete" }] }, report()), { servers: { k8s: { url: mcp.url } }, defaultPolicy: "ask" });
    s.addRule({ dispatchTimeoutMs: 500 });
    const alertId = await s.fire();
    await s.awaitingInput(alertId);
    await new Promise((resolve) => setTimeout(resolve, 600));

    await s.decide(alertId, [{ id: (await s.requested(alertId))[0]!.id, approved: true }]);

    const delegation = await s.finished(alertId);
    expect(delegation.outcome).toBe("resolved");
    expect(delegation.dispatchPausedMs).toBeGreaterThanOrEqual(590);
  });

  it("gives up once the awaiting-input timeout has passed", async () => {
    const mcp = await startK8s();
    const s = setup(await startLlm({ calls: [{ name: "k8s__delete" }] }), { servers: { k8s: { url: mcp.url } }, defaultPolicy: "ask" });
    s.addRule({ awaitingInputTimeoutMs: 50 });
    const alertId = await s.fire();

    expect(await s.finished(alertId)).toMatchObject({ outcome: "timed_out", summary: "gave up waiting for input: no reply was given in time" });
    expect((await s.decide(alertId, [{ id: (await s.requested(alertId))[0]!.id, approved: true }])).statusCode).toBe(409);
    expect(mcp.calls).toEqual([]);
  });

  it.each(["running", "awaiting_input", "queued"])("can still be answered and cancelled after its alert resolved: %s", async (state) => {
    const mcp = await startK8s();
    const { llm, asking, answer } = await startGatedLlm();
    const s = setup(llm, { servers: { k8s: { url: mcp.url } }, defaultPolicy: "ask" });
    s.addRule();
    const alertId = await s.fire("a");
    await asking("a");
    await s.fire("a", "resolved");
    if (state !== "running") {
      answer("a", { calls: [{ name: "k8s__delete" }] });
      await s.awaitingInput(alertId);
    }
    if (state === "queued") {
      // Another run takes the rule's only slot, so this one waits for it after its answer.
      await s.fire("b");
      await asking("b");
      expect((await s.decide(alertId, [{ id: (await s.requested(alertId))[0]!.id, approved: true }])).statusCode).toBe(200);
      await vi.waitFor(async () => expect((await s.statuses()).a).toBe("running (waits: rule)"));
    } else {
      expect((await s.statuses()).a).toBe(state);
    }

    expect(await s.cancel(alertId)).toBe(200);
    expect(s.latest(alertId)).toMatchObject({ state: "finished", outcome: "cancelled", summary: "cancelled by user" });
    expect(mcp.calls).toEqual([]);
  });

  it.each(["the alert resolves", "the user cancels"])("ends the run when %s meanwhile", async (how) => {
    const mcp = await startK8s();
    const llm = await startLlm({ calls: [{ name: "k8s__delete" }] }, report());
    const s = setup(llm, { servers: { k8s: { url: mcp.url } }, defaultPolicy: "ask" });
    s.addRule();
    const alertId = await s.fire();
    await s.awaitingInput(alertId);

    if (how === "the alert resolves") await s.fire("fp", "resolved");
    else await s.app.inject({ method: "POST", url: `/api/alerts/${alertId}/delegation/cancel` });

    const summary = how === "the alert resolves" ? "alert resolved before input was given" : "cancelled by user";
    expect(await s.finished(alertId)).toMatchObject({ outcome: "cancelled", summary });
    expect((await s.decide(alertId, [{ id: (await s.requested(alertId))[0]!.id, approved: true }])).statusCode).toBe(409);
    expect((await s.approveAll(alertId)).statusCode).toBe(409);
    expect(mcp.calls).toEqual([]);
    expect(llm.requests).toHaveLength(1);
  });

  it("ends the run when the sweeper finds that it has waited too long", async () => {
    const pushes = stubPushover();
    const mcp = await startK8s();
    const llm = await startLlm({ calls: [{ name: "k8s__delete" }] }, report());
    const s = setup(llm, { servers: { k8s: { url: mcp.url } }, defaultPolicy: "ask", env: PUSHOVER_ENV });
    s.addRule();
    const alertId = await s.fire();
    await s.awaitingInput(alertId);
    s.db.update(delegations).set({ awaitingSince: new Date(0) }).run();

    running.push({ stop: startSweeper(s.db, s.config, { intervalMs: 5 }) });

    expect(await s.finished(alertId)).toMatchObject({ outcome: "timed_out", summary: "gave up waiting for input" });
    expect((await s.decide(alertId, [{ id: (await s.requested(alertId))[0]!.id, approved: true }])).statusCode).toBe(409);
    await vi.waitFor(() => expect(pushes).toHaveLength(2));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(pushes.map((push) => push.get("title"))).toEqual([expect.stringContaining("needs your input"), expect.stringContaining("needs you")]);
    expect(mcp.calls).toEqual([]);
    expect(llm.requests).toHaveLength(1);
  });

  it.each(["the decision", "'Approve all remaining'"])("keeps the first answer when a decision and 'Approve all remaining' race and %s comes first", async (winner) => {
    const mcp = await startK8s();
    const llm = await startLlm({ calls: [{ name: "k8s__delete" }] }, { calls: [{ name: "k8s__restart" }] }, report());
    const s = setup(llm, { servers: { k8s: { url: mcp.url } }, defaultPolicy: "ask" });
    s.addRule();
    const alertId = await s.fire();
    await s.awaitingInput(alertId);
    const reject = [{ id: (await s.requested(alertId))[0]!.id, approved: false }];

    const decisionFirst = winner === "the decision";
    // Both have a body to parse, so they are handled in the order they are sent.
    const answers = await Promise.all(decisionFirst ? [s.decide(alertId, reject), s.approveAll(alertId)] : [s.approveAll(alertId), s.decide(alertId, reject)]);

    expect(answers.map((response) => response.statusCode)).toEqual([200, decisionFirst ? 200 : 409]);
    expect((await s.finished(alertId)).outcome).toBe("resolved");
    expect(mcp.calls.map((call) => call.name)).toEqual(decisionFirst ? ["restart"] : ["delete", "restart"]);
    expect(await s.decisions(alertId)).toEqual([
      ["Ada", `${decisionFirst ? "Rejected" : "Approved"}: \`k8s__delete {}\``],
      ["auto-approve (turned on by Ada)", "Approved: `k8s__restart {}`"],
    ]);
  });

  describe("in yolo mode", () => {
    it("covers the rest of a batch when it is turned on between two of its calls", async () => {
      const mcp = await startMcp({
        tools: ["allowed", "delete"].map(tool),
        onCall: async (name) => {
          if (name === "allowed") expect((await s.approveAll(1)).statusCode).toBe(200);
          return text("ok");
        },
      });
      const llm = await startLlm({ calls: [{ name: "k8s__delete" }, { name: "k8s__allowed" }] }, report());
      const s = setup(llm, { servers: { k8s: { url: mcp.url, tools: "allowed: allow" } }, defaultPolicy: "ask" });

      const { alertId, delegation } = await s.run();

      expect(delegation).toMatchObject({ outcome: "resolved", dispatchPausedMs: 0 });
      expect(mcp.calls.map((call) => call.name)).toEqual(["allowed", "delete"]);
      expect(await s.decisions(alertId)).toEqual([["auto-approve (turned on by Ada)", "Approved: `k8s__delete {}`"]]);
    });

    const batch = { calls: [{ name: "k8s__delete" }, { name: "k8s__denied" }, { name: "k8s__allowed" }] };

    it.each([
      ["a rule", 'auto-approve (rule "disks")'],
      ["a manual delegation", "auto-approve (manual delegation)"],
      ["a user mid-run", "auto-approve (turned on by Ada)"],
    ])("approves calls on its own when %s turned it on, but never denied ones", async (source, author) => {
      const pushes = stubPushover();
      const mcp = await startK8s();
      const llm = await startLlm(async () => {
        if (source === "a user mid-run") expect((await s.approveAll(1)).statusCode).toBe(200);
        return batch;
      }, report({ outcome: "mitigated" }));
      const s = setup(llm, { servers: { k8s: { url: mcp.url, tools: ask } }, defaultPolicy: "ask", env: PUSHOVER_ENV });
      if (source !== "a manual delegation") s.addRule({ yolo: source === "a rule" });
      const alertId = await s.fire();
      if (source === "a manual delegation") {
        await vi.waitFor(() => expect(pushes.splice(0)).toHaveLength(1)); // Nobody was watching the alert.
        await s.app.inject({ method: "POST", url: `/api/alerts/${alertId}/delegate`, payload: { yolo: true } });
      }

      const delegation = await s.finished(alertId);

      expect(delegation.outcome).toBe("mitigated");
      expect(mcp.calls.map((call) => call.name)).toEqual(["delete", "allowed"]);
      expect(toolResults(llm.requests[1]!.body.messages)[1]).toContain("not allowed by policy");
      expect(await s.decisions(alertId)).toEqual([[author, "Approved: `k8s__delete {}`"]]);
      // It never waited for anyone.
      expect(delegation.dispatchPausedMs).toBe(0);
      expect(partsOf(await s.conversation(alertId), "approval_request")).toEqual([]);
      await vi.waitFor(() => expect(pushes.map((push) => push.get("title"))).toEqual([expect.stringContaining("mitigated")]));
    });

    it("approves the pending calls as the user with 'Approve all remaining', and later ones automatically", async () => {
      const mcp = await startK8s();
      const llm = await startLlm({ calls: [{ name: "k8s__delete" }, { name: "k8s__restart" }] }, { calls: [{ name: "k8s__restart" }] }, report());
      const s = setup(llm, { servers: { k8s: { url: mcp.url } }, defaultPolicy: "ask" });
      s.addRule();
      const alertId = await s.fire();
      await s.awaitingInput(alertId);

      const response = await s.approveAll(alertId);

      expect(response.json<DelegationConversation>().delegation).toMatchObject({ state: "running", yolo: true });
      await s.finished(alertId);
      expect(mcp.calls.map((call) => call.name)).toEqual(["delete", "restart", "restart"]);
      expect(await s.decisions(alertId)).toEqual([
        ["Ada", "1. Approved: `k8s__delete {}`\n2. Approved: `k8s__restart {}`"],
        ["auto-approve (turned on by Ada)", "Approved: `k8s__restart {}`"],
      ]);
    });
  });
});

describe("questions to the user", () => {
  const askUser = (...questions: object[]) => ({ name: "ask_user", args: { questions } });
  const startK8s = () => startMcp({ tools: ["allowed", "delete", "restart"].map(tool), onCall: (name) => text(`${name} done`) });
  const policy = { tools: "allowed: allow" };

  it("waits for a free-text answer, and gives it to the model", async () => {
    const pushes = stubPushover();
    const llm = await startLlm({ calls: [askUser({ question: "Which host may I reboot?" })] }, report());
    const s = setup(llm, { env: PUSHOVER_ENV });
    s.addRule();
    const alertId = await s.fire();
    await s.awaitingInput(alertId);

    const [request] = await s.pending(alertId);
    expect(request).toEqual({ type: "question_request", id: expect.any(String), questions: [{ question: "Which host may I reboot?", choices: [], multiple: false }] });
    expect((await s.conversation(alertId)).at(-1)).toMatchObject({ role: "agent", parts: [request] });
    await vi.waitFor(() => expect(pushes).toHaveLength(1));
    expect(pushes[0]!.get("title")).toContain("needs your input");
    expect(pushes[0]!.get("message")).toContain("Which host may I reboot?");
    expect(pushes[0]!.get("url")).toMatch(new RegExp(`/delegations/${s.latest(alertId).id}$`));

    const response = await s.answer(alertId, (await s.questions(alertId))[0]!.id, [["web-1, but only after 18:00"]]);

    expect(response.statusCode).toBe(200);
    expect(response.json<DelegationConversation>()).toMatchObject({ delegation: { state: "running" }, pendingRequests: [] });
    expect((await s.finished(alertId)).outcome).toBe("resolved");
    expect(toolResults(llm.requests[1]!.body.messages).map((result) => JSON.parse(result))).toEqual([
      { answers: [{ question: "Which host may I reboot?", answer: "web-1, but only after 18:00" }] },
    ]);
    expect(await s.decisions(alertId)).toEqual([["Ada", "`Which host may I reboot?` → `web-1, but only after 18:00`"]]);
    expect(s.db.$client.prepare("SELECT state, decided_by, decision FROM agent_run_tool_calls WHERE name = 'ask_user'").all()).toEqual([{ state: "done", decided_by: "Ada", decision: null }]);
  });

  it("takes several questions with choices, and only complete answers that were offered", async () => {
    const llm = await startLlm(
      { calls: [askUser({ question: "Where?", choices: ["staging", "production", "staging"] }, { question: "Which ones?", choices: ["a", "b", "c"], multiple: true }, { question: "Why?", multiple: true })] },
      report(),
    );
    const s = setup(llm);
    s.addRule();
    const alertId = await s.fire();
    await s.awaitingInput(alertId);

    const [request] = await s.questions(alertId);
    expect(request!.questions).toEqual([
      { question: "Where?", choices: ["staging", "production"], multiple: false },
      { question: "Which ones?", choices: ["a", "b", "c"], multiple: true },
      { question: "Why?", choices: [], multiple: false },
    ]);
    const invalid = [[], [["staging"], ["a"]], [["staging"], [], ["x"]], [["staging", "production"], ["a"], ["x"]], [["moon"], ["a"], ["x"]], [["staging"], ["a", "a"], ["x"]], [["staging"], ["a"], [" "]]];
    for (const answers of invalid) expect((await s.answer(alertId, request!.id, answers)).statusCode).toBe(400);
    expect((await s.answer(alertId, undefined, [["staging"], ["a"], ["x"]])).statusCode).toBe(400);
    expect(s.latest(alertId).state).toBe("awaiting_input");

    expect((await s.answer(alertId, request!.id, [["staging"], ["a", "c"], ["because"]])).statusCode).toBe(200);
    await s.finished(alertId);
    expect(JSON.parse(toolResults(llm.requests[1]!.body.messages)[0]!)).toEqual({
      answers: [
        { question: "Where?", answer: "staging" },
        { question: "Which ones?", answer: ["a", "c"] },
        { question: "Why?", answer: "because" },
      ],
    });
  });

  it("returns a question that can't be asked to the model, without bothering anyone", async () => {
    const llm = await startLlm({ calls: [askUser(), askUser({ question: " " }), { name: "ask_user", args: "{nope" }] }, report());
    const s = setup(llm);

    const { alertId, delegation } = await s.run();

    expect(delegation).toMatchObject({ outcome: "resolved", dispatchPausedMs: 0 });
    expect(toolResults(llm.requests[1]!.body.messages)).toEqual([
      expect.stringMatching(/^Error: the questions were not accepted/),
      expect.stringMatching(/^Error: the questions were not accepted/),
      "Error: the arguments are not a valid JSON object",
    ]);
    expect(partsOf(await s.conversation(alertId), "question_request")).toEqual([]);
  });

  it.each(["the question", "the approval"])("asks questions and approvals of a batch together, and waits for the rest when %s is answered first", async (first) => {
    const pushes = stubPushover();
    const mcp = await startK8s();
    const llm = await startLlm({ calls: [{ name: "k8s__delete" }, askUser({ question: "Where?" }), { name: "k8s__allowed" }] }, report());
    const s = setup(llm, { servers: { k8s: { url: mcp.url, ...policy } }, defaultPolicy: "ask", env: PUSHOVER_ENV });
    s.addRule();
    const alertId = await s.fire();
    await s.awaitingInput(alertId);
    const { awaitingSince } = s.latest(alertId);
    expect((await s.pending(alertId)).map((request) => request.type)).toEqual(["question_request", "approval_request"]);
    expect((await s.conversation(alertId)).at(-1)!.parts).toEqual(await s.pending(alertId));

    const [question] = await s.questions(alertId);
    const [call] = await s.requested(alertId);
    const steps = [() => s.answer(alertId, question!.id, [["here"]]), () => s.decide(alertId, [{ id: call!.id, approved: false, reason: "not now" }])];
    if (first === "the approval") steps.reverse();

    const partial = await steps[0]!();
    expect(partial.statusCode).toBe(200);
    expect(partial.json<DelegationConversation>().delegation.state).toBe("awaiting_input");
    expect(partial.json<DelegationConversation>().pendingRequests.map((request) => request.type)).toEqual([first === "the question" ? "approval_request" : "question_request"]);
    // The time to answer the rest still counts from when it was asked.
    expect(s.latest(alertId).awaitingSince).toEqual(awaitingSince);
    // What has been answered can't be answered again.
    expect((await steps[0]!()).statusCode).toBe(409);
    expect((await steps[1]!()).statusCode).toBe(200);

    expect((await s.finished(alertId)).outcome).toBe("resolved");
    expect(mcp.calls.map((made) => made.name)).toEqual(["allowed"]);
    expect(s.db.$client.prepare("SELECT name, result FROM agent_run_tool_calls ORDER BY id").all()).toEqual([
      { name: "k8s__delete", result: expect.stringMatching(/rejected.*not now$/) },
      { name: "ask_user", result: '{"answers":[{"question":"Where?","answer":"here"}]}' },
      { name: "k8s__allowed", result: "allowed done" },
      { name: "report_outcome", result: "Outcome recorded." },
    ]);
    // One notification for the whole request, with the question first.
    await vi.waitFor(() => expect(pushes[0]?.get("message")).toMatch(/Where\?[^]*k8s__delete/));
    expect(pushes.filter((push) => push.get("title")!.includes("needs your input"))).toHaveLength(1);
  });

  it.each(["after", "before"])("doesn't accept a report made %s a question in the same turn, before its answer was read", async (position) => {
    const calls = [askUser({ question: "Where?" }), ...report({ summary: "Too early" }).calls];
    const llm = await startLlm({ calls: position === "after" ? calls : calls.reverse() }, report());
    const s = setup(llm);
    s.addRule();
    const alertId = await s.fire();
    await s.awaitingInput(alertId);

    expect((await s.answer(alertId, (await s.questions(alertId))[0]!.id, [["here"]])).statusCode).toBe(200);

    expect(await s.finished(alertId)).toMatchObject({ outcome: "resolved", summary: "Fixed it" });
    const results = toolResults(llm.requests[1]!.body.messages);
    expect(position === "after" ? results : results.reverse()).toEqual([
      '{"answers":[{"question":"Where?","answer":"here"}]}',
      expect.stringMatching(/^Error: the outcome was not recorded: you asked a question in the same turn/),
    ]);
  });

  it("keeps waiting for the answer when 'Approve all remaining' approves the rest of the batch", async () => {
    const mcp = await startK8s();
    const llm = await startLlm({ calls: [askUser({ question: "Where?" }), { name: "k8s__delete" }] }, report());
    const s = setup(llm, { servers: { k8s: { url: mcp.url, ...policy } }, defaultPolicy: "ask" });
    s.addRule();
    const alertId = await s.fire();
    await s.awaitingInput(alertId);

    const response = (await s.approveAll(alertId)).json<DelegationConversation>();
    expect(response.delegation).toMatchObject({ state: "awaiting_input", yolo: true });
    expect(response.pendingRequests).toMatchObject([{ type: "question_request" }]);
    expect(mcp.calls).toEqual([]);

    await s.answer(alertId, (await s.questions(alertId))[0]!.id, [["here"]]);
    await s.finished(alertId);
    expect(mcp.calls.map((call) => call.name)).toEqual(["delete"]);
    expect(await s.decisions(alertId)).toEqual([
      ["Ada", "Approved: `k8s__delete {}`"],
      ["Ada", "`Where?` → `here`"],
    ]);
  });

  it("never answers a question in yolo mode, which only runs the rest of the batch", async () => {
    const mcp = await startK8s();
    const llm = await startLlm({ calls: [askUser({ question: "Where?", choices: ["here", "there"] }), { name: "k8s__delete" }] }, report());
    const s = setup(llm, { servers: { k8s: { url: mcp.url, ...policy } }, defaultPolicy: "ask" });
    s.addRule({ yolo: true });
    const alertId = await s.fire();
    await s.awaitingInput(alertId);

    expect(mcp.calls.map((call) => call.name)).toEqual(["delete"]);
    expect((await s.pending(alertId)).map((request) => request.type)).toEqual(["question_request"]);
    expect((await s.approveAll(alertId)).json<DelegationConversation>().delegation.state).toBe("awaiting_input");

    await s.answer(alertId, (await s.questions(alertId))[0]!.id, [["here"]]);
    expect((await s.finished(alertId)).outcome).toBe("resolved");
  });

  it("matches an answer to its own question when several are open, or an earlier one was answered", async () => {
    const llm = await startLlm({ calls: [askUser({ question: "One?" }), askUser({ question: "Two?" })] }, { calls: [askUser({ question: "Three?" })] }, report());
    const s = setup(llm);
    s.addRule();
    const alertId = await s.fire();
    await s.awaitingInput(alertId);
    const [one, two] = await s.questions(alertId);

    expect((await s.answer(alertId, two!.id, [["2"]])).statusCode).toBe(200);
    expect((await s.answer(alertId, one!.id, [["1"]])).statusCode).toBe(200);
    expect(await vi.waitFor(async () => {
      const open = await s.questions(alertId);
      expect(open).toHaveLength(1);
      return open[0]!.questions[0]!.question;
    })).toBe("Three?");
    // Someone still looking at the first question must not answer the third with it.
    expect((await s.answer(alertId, one!.id, [["late"]])).statusCode).toBe(409);
    await s.answer(alertId, (await s.questions(alertId))[0]!.id, [["3"]]);

    await s.finished(alertId);
    expect(toolResults(llm.requests[2]!.body.messages).map((result) => JSON.parse(result).answers[0].answer)).toEqual(["1", "2", "3"]);
  });

  it("gives up once the awaiting-input timeout has passed, even if part of it was answered", async () => {
    const mcp = await startK8s();
    const s = setup(await startLlm({ calls: [askUser({ question: "Where?" }), { name: "k8s__delete" }] }), { servers: { k8s: { url: mcp.url } }, defaultPolicy: "ask" });
    s.addRule({ awaitingInputTimeoutMs: 150 });
    const alertId = await s.fire();
    await s.awaitingInput(alertId);
    expect((await s.decide(alertId, [{ id: (await s.requested(alertId))[0]!.id, approved: true }])).statusCode).toBe(200);

    expect(await s.finished(alertId)).toMatchObject({ outcome: "timed_out", summary: "gave up waiting for input: no reply was given in time" });
    expect(await s.pending(alertId)).toEqual([]);
    expect(mcp.calls).toEqual([]);
  });

  it("ends the run when the alert resolves meanwhile", async () => {
    const llm = await startLlm({ calls: [askUser({ question: "Where?" })] }, report());
    const s = setup(llm);
    s.addRule();
    const alertId = await s.fire();
    await s.awaitingInput(alertId);
    const [question] = await s.questions(alertId);

    await s.fire("fp", "resolved");

    expect(await s.finished(alertId)).toMatchObject({ outcome: "cancelled", summary: "alert resolved before input was given" });
    expect((await s.answer(alertId, question!.id, [["here"]])).statusCode).toBe(409);
    expect(llm.requests).toHaveLength(1);
  });
});

describe("waiting", () => {
  const wait = (seconds: unknown = 60, reason = "the check is running") => ({ name: "wait", args: { seconds, reason } });
  const callStates = ({ db }: ReturnType<typeof setup>) => db.$client.prepare("SELECT state FROM agent_run_tool_calls ORDER BY id").pluck().all();
  const waiting = (s: ReturnType<typeof setup>) => until(() => s.db.$client.prepare("SELECT 1 FROM agent_run_tool_calls WHERE name = 'wait' AND state = 'started'").get() !== undefined);

  it("lets the time pass that the model asks for, as often as it asks, without anyone's approval", async () => {
    stopTime();
    const llm = await startLlm({ calls: [wait(40)] }, { calls: [wait(300)] }, report());
    const s = setup(llm, { defaultPolicy: "ask" });
    s.addRule();
    const alertId = await s.fire();
    await waiting(s);

    for (const [request, seconds] of [[2, 40], [3, 300]] as const) {
      const passed = await passTime(() => llm.requests.length === request);
      expect(passed).toBeGreaterThanOrEqual((seconds - 1) * 1000);
      expect(passed).toBeLessThan((seconds + 5) * 1000);
    }

    expect((await s.finished(alertId)).outcome).toBe("resolved");
    expect(toolResults(llm.requests[2]!.body.messages)).toEqual(["Waited 40 s. Check the current state now.", "Waited 300 s. Check the current state now."]);
    expect(partsOf(await s.conversation(alertId), "tool_call")[0]).toMatchObject({ name: "wait", args: { seconds: 40, reason: "the check is running" } });
  });

  it("returns a wait that isn't valid to the model at once", async () => {
    const invalid = [wait(0), wait(301), wait(1.5), wait("60"), wait(60, " "), { name: "wait" }, { name: "wait", args: "{nope" }];
    const llm = await startLlm({ calls: invalid }, report());

    expect((await setup(llm).run()).delegation.outcome).toBe("resolved");

    const results = toolResults(llm.requests[1]!.body.messages);
    expect(results.slice(0, -1)).toEqual(invalid.slice(1).map(() => expect.stringMatching(/^Error: the wait was not accepted:\n/)));
    expect(results.at(-1)).toBe("Error: the arguments are not a valid JSON object");
  });

  it("takes its turn among the other calls, and only the first valid wait of a turn counts", async () => {
    stopTime();
    const mcp = await startMcp({ tools: [tool("a"), tool("b")], onCall: (name) => text(name) });
    const llm = await startLlm({ calls: [{ name: "k8s__a" }, wait(0), wait(60), { name: "k8s__b" }, wait(60)] }, report());
    const s = setup(llm, { servers: { k8s: { url: mcp.url } } });
    s.addRule();
    const alertId = await s.fire();
    await waiting(s);
    expect(callStates(s)).toEqual(["done", "done", "started", "pending", "pending"]);
    expect(mcp.calls.map((call) => call.name)).toEqual(["a"]);

    expect(await passTime(() => llm.requests.length === 2)).toBeLessThan(65_000);

    await s.finished(alertId);
    expect(toolResults(llm.requests[1]!.body.messages)).toEqual(["a", expect.stringMatching(/^Error: the wait/), expect.stringMatching(/^Waited 60 s/), "b", expect.stringMatching(/^Error: you already waited/)]);
  });

  it("comes after an earlier call of the turn that a person has to approve", async () => {
    stopTime();
    const mcp = await startMcp({ tools: [tool("restart")], onCall: () => text("restarted") });
    const llm = await startLlm({ calls: [{ name: "k8s__restart" }, wait()] }, report());
    const s = setup(llm, { servers: { k8s: { url: mcp.url } }, defaultPolicy: "ask" });
    s.addRule();
    const alertId = await s.fire();
    await s.awaitingInput(alertId);
    expect(callStates(s)).toEqual(["pending", "pending"]);
    const tools = await s.requested(alertId);
    expect(tools.map(({ name }) => name)).toEqual(["k8s__restart"]);

    await s.decide(alertId, [{ id: tools[0]!.id, approved: true }]);
    await waiting(s);
    await passTime(() => llm.requests.length === 2);

    await s.finished(alertId);
    expect(toolResults(llm.requests[1]!.body.messages)).toEqual(["restarted", expect.stringMatching(/^Waited 60 s/)]);
  });

  it.each(["cancelled", "timed_out"])("ends as soon as the run does (%s)", async (outcome) => {
    stopTime();
    const llm = await startLlm({ calls: [wait(300)] });
    const s = setup(llm);
    s.addRule({ dispatchTimeoutMs: 100_000 });
    const alertId = await s.fire();
    await waiting(s);

    if (outcome === "cancelled") expect(await s.cancel(alertId)).toBe(200);
    else expect(await passTime(() => s.latest(alertId).state === "finished")).toBeLessThan(105_000);

    expect(s.latest(alertId).outcome).toBe(outcome);
    // Only what is still going on would leave a timer behind.
    await until(() => vi.getTimerCount() === 0);
    expect(partsOf(await s.conversation(alertId), "tool_result")).toEqual([]);
    expect(llm.requests).toHaveLength(1);
  });
});

describe("stopping a run", () => {
  it("can be cancelled while still connecting to its MCP servers", async () => {
    const mcp = await startMcp({ hang: true });
    const llm = await startLlm();
    const { app, addRule, fire, latest } = setup(llm, { servers: { k8s: { url: mcp.url } } });
    addRule();
    const alertId = await fire();
    await vi.waitFor(() => expect(mcp.requests).toHaveLength(1));
    expect(latest(alertId).state).toBe("pending");

    expect((await app.inject({ method: "POST", url: `/api/alerts/${alertId}/delegation/cancel` })).statusCode).toBe(200);

    await vi.waitFor(() => expect(mcp.dropped).toBe(1));
    expect(latest(alertId)).toMatchObject({ state: "finished", outcome: "cancelled", summary: "cancelled by user" });
    expect(llm.requests).toEqual([]);
  });

  it("gives up connecting once the dispatch timeout has passed", async () => {
    const mcp = await startMcp({ hang: true });
    const { addRule, fire, finished } = setup(await startLlm(), { servers: { k8s: { url: mcp.url } } });
    addRule({ dispatchTimeoutMs: 60 });
    expect(await finished(await fire())).toMatchObject({ outcome: "dispatch_failed", summary: "gave up connecting to the MCP servers: the dispatch timeout passed" });
  });

  it("times out while waiting for the LLM, giving up on the request", async () => {
    const llm = await startLlm({ hang: true });
    const { addRule, fire, finished } = setup(llm);
    addRule({ dispatchTimeoutMs: 100 });

    const delegation = await finished(await fire());

    expect(delegation).toMatchObject({ outcome: "timed_out", summary: "gave up waiting for the agent to finish" });
    await vi.waitFor(() => expect(llm.aborted).toBe(1));
  });

  it("times out during a tool call, cancelling it on the server", async () => {
    let cancelled = false;
    const mcp = await startMcp({
      tools: [tool("slow")],
      onCall: (_name, _args, signal) => new Promise((resolve) => signal.addEventListener("abort", () => resolve(((cancelled = true), text("late"))))),
    });
    const llm = await startLlm({ calls: [{ name: "k8s__slow" }] });
    const { addRule, fire, finished, conversation } = setup(llm, { servers: { k8s: { url: mcp.url } } });
    addRule({ dispatchTimeoutMs: 300 });

    const alertId = await fire();
    expect((await finished(alertId)).outcome).toBe("timed_out");

    await vi.waitFor(() => expect(cancelled).toBe(true));
    expect(partsOf(await conversation(alertId), "tool_result")).toEqual([]);
    expect(llm.requests).toHaveLength(1);
  });

  it("can be cancelled from the dashboard, during an LLM request or a tool call", async () => {
    const hanging = await startLlm({ hang: true });
    const first = setup(hanging);
    first.addRule();
    const alertId = await first.fire();
    await vi.waitFor(() => expect(hanging.requests).toHaveLength(1));

    expect((await first.app.inject({ method: "POST", url: `/api/alerts/${alertId}/delegation/cancel` })).statusCode).toBe(200);

    expect(first.latest(alertId)).toMatchObject({ state: "finished", outcome: "cancelled", summary: "cancelled by user" });
    await vi.waitFor(() => expect(hanging.aborted).toBe(1));
    expect((await first.app.inject({ method: "POST", url: `/api/alerts/${alertId}/delegation/cancel` })).statusCode).toBe(409);

    let stopped = false;
    const mcp = await startMcp({
      tools: [tool("slow")],
      onCall: (_name, _args, signal) => new Promise((resolve) => signal.addEventListener("abort", () => resolve(((stopped = true), text("late"))))),
    });
    const llm = await startLlm({ calls: [{ name: "k8s__slow" }] });
    const second = setup(llm, { servers: { k8s: { url: mcp.url } } });
    second.addRule();
    const secondAlert = await second.fire();
    await vi.waitFor(() => expect(mcp.calls).toHaveLength(1));

    await second.app.inject({ method: "POST", url: `/api/alerts/${secondAlert}/delegation/cancel` });

    await vi.waitFor(() => expect(stopped).toBe(true));
    expect(second.latest(secondAlert).outcome).toBe("cancelled");
    expect(llm.requests).toHaveLength(1);
  });

  it("stops when the sweeper finds it overdue", async () => {
    const llm = await startLlm({ hang: true });
    const pushes = stubPushover();
    const { addRule, fire, finished, db, config } = setup(llm, { env: PUSHOVER_ENV });
    addRule();
    const alertId = await fire();
    await vi.waitFor(() => expect(llm.requests).toHaveLength(1));
    db.update(delegations).set({ dispatchedAt: new Date(0) }).run();

    running.push({ stop: startSweeper(db, config, { intervalMs: 5 }) });

    expect((await finished(alertId)).outcome).toBe("timed_out");
    await vi.waitFor(() => expect(llm.aborted).toBe(1));
    await vi.waitFor(() => expect(pushes).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(pushes).toHaveLength(1);
  });
});

describe("MCP servers that are unreachable", () => {
  const down = async (options: Parameters<typeof startMcp>[0] = { tools: [tool("get")], onCall: () => text("back") }) => {
    const server = await startMcp(options);
    await server.stop();
    return server;
  };

  it("end the delegation as dispatch_failed, naming them, when none is reachable at the start", async () => {
    const [k8s, grafana, llm] = [await down(), await down(), await startLlm()];
    const s = setup(llm, { servers: { k8s: { url: k8s.url }, grafana: { url: grafana.url } } });
    const { alertId, delegation } = await s.run();
    expect(delegation).toMatchObject({ outcome: "dispatch_failed", summary: expect.stringMatching(/^MCP server "k8s" is unreachable: .*; MCP server "grafana" is unreachable: /) });
    expect(llm.requests).toEqual([]);
    expect(await s.conversation(alertId)).toEqual([]);
  });

  it("don't keep a run from starting with the rest, which the model and the conversation are told", async () => {
    const [grafana, k8s] = [await down(), await startMcp({ tools: [tool("list")], onCall: () => text("pods") })];
    const llm = await startLlm({ calls: [{ name: "k8s__list" }] }, report());
    const s = setup(llm, { servers: { grafana: { url: grafana.url }, k8s: { url: k8s.url } } });

    const { alertId, delegation } = await s.run();

    expect(delegation.outcome).toBe("resolved");
    for (const request of [0, 1]) {
      expect(systemPrompt(llm, request)).toMatch(/^You are an agent run by Hermano[^]*You look after a homelab\.[^]*unreachable at the moment: "grafana"\./);
      expect(offered(llm, request)).toEqual(["report_outcome", "ask_user", "wait", "k8s__list"]);
    }
    const entries = await s.conversation(alertId);
    expect(notes(entries)).toEqual([expect.stringMatching(/^MCP server "grafana" is unreachable, .* Error: .*ECONNREFUSED/)]);
    expect(entries.map((entry) => entry.kind).slice(0, 3)).toEqual(["message", "note", "message"]);
  });

  it("give the model a useful error for their tools, without asking anyone to approve the call, and still under the policy", async () => {
    const [grafana, k8s] = [await down(), await startMcp({ tools: [tool("list")] })];
    const llm = await startLlm({ calls: [{ name: "grafana__get" }, { name: "grafana__delete" }, { name: "other__get" }] }, report());
    const s = setup(llm, { servers: { grafana: { url: grafana.url, tools: "delete: deny" }, k8s: { url: k8s.url } }, defaultPolicy: "ask" });

    expect((await s.run()).delegation.outcome).toBe("resolved");

    expect(toolResults(llm.requests[1]!.body.messages)).toEqual([
      expect.stringMatching(/^Error: MCP server "grafana" is unreachable, so this call was not made: .*ECONNREFUSED/),
      "Error: this tool is not allowed by policy; it was not called",
      'Error: there is no tool named "other__get"',
    ]);
  });

  it("are used once they are back, whether a call needs them or not", async () => {
    const [grafana, k8s] = [await down(), await startMcp({ tools: [tool("list")] })];
    const back = (n: number, call: string) => async () => {
      if (n === 1) await grafana.start();
      vi.setSystemTime(Date.now() + 11_000);
      return { calls: [{ name: call }] };
    };
    stopTime();
    const llm = await startLlm(back(1, "grafana__get"), report());
    const s = setup(llm, { servers: { grafana: { url: grafana.url }, k8s: { url: k8s.url } } });

    const { alertId } = await s.run();

    expect(toolResults(llm.requests[1]!.body.messages)).toEqual(["back"]);
    expect(systemPrompt(llm, 1)).not.toContain("unreachable at the moment");
    expect(offered(llm, 1)).toEqual(["report_outcome", "ask_user", "wait", "grafana__get", "k8s__list"]);
    expect(notes(await s.conversation(alertId)).at(-1)).toBe('MCP server "grafana" is reachable again.');
  });

  it("are tried again in the background, without holding up the run", async () => {
    const [grafana, k8s] = [await down(), await startMcp({ tools: [tool("list")] })];
    stopTime();
    const llm = await startLlm(
      async () => {
        await grafana.start();
        vi.setSystemTime(Date.now() + 31_000);
        return { calls: [{ name: "k8s__list" }] };
      },
      async () => {
        await until(() => grafana.messages.includes("tools/list"));
        await new Promise((resolve) => setImmediate(resolve));
        return { calls: [{ name: "k8s__list" }] };
      },
      report(),
    );
    const s = setup(llm, { servers: { grafana: { url: grafana.url }, k8s: { url: k8s.url } } });
    await s.run();
    expect(offered(llm, 2)).toContain("grafana__get");
  });

  it("return an error for the call during which they fail, which is never made again", async () => {
    const mcp = await startMcp({
      tools: [tool("delete"), tool("list")],
      onCall: async (name) => {
        if (name === "list") return text("pods");
        await mcp.stop();
        await mcp.start();
        return text("too late");
      },
    });
    const llm = await startLlm({ calls: [{ name: "k8s__delete" }, { name: "k8s__list" }] }, report());

    expect((await setup(llm, { servers: { k8s: { url: mcp.url } } }).run()).delegation.outcome).toBe("resolved");

    expect(mcp.calls.map((call) => call.name)).toEqual(["delete", "list"]);
    expect(toolResults(llm.requests[1]!.body.messages)).toEqual([expect.stringMatching(/^Error: .*; the call may still have taken effect$/), "pods"]);
  });

  it("are named to the model when they fail during the run and stay away", async () => {
    const [mcp, other] = [await startMcp({ tools: [tool("list")] }), await startMcp({ tools: [tool("get")] })];
    const llm = await startLlm(
      async () => {
        await mcp.stop();
        await new Promise((resolve) => setTimeout(resolve, 20));
        return { calls: [{ name: "k8s__list" }] };
      },
      report(),
    );
    const s = setup(llm, { servers: { k8s: { url: mcp.url }, other: { url: other.url } } });

    const { alertId } = await s.run();

    expect(toolResults(llm.requests[1]!.body.messages)).toEqual([expect.stringMatching(/^Error: MCP server "k8s" is unreachable, so this call was not made: .*ECONNREFUSED/)]);
    expect(systemPrompt(llm, 1)).toContain('unreachable at the moment: "k8s".');
    expect(notes(await s.conversation(alertId))).toHaveLength(1);
  });

  it("get a call after all that certainly didn't reach them the first time", async () => {
    const tokens = await started(new FakeTokenEndpoint());
    tokens.expiresIn = 0.001;
    const mcp = await startMcp({ tools: [tool("delete")], onCall: () => text("deleted") });
    const llm = await startLlm(() => {
      tokens.failure = { status: 503, body: {} };
      const failed = tokens.requests.length;
      void until(() => tokens.requests.length > failed).then(() => (tokens.failure = undefined));
      return { calls: [{ name: "k8s__delete" }] };
    }, report());
    const auth = `oauth: { tokenUrl: "${tokens.url}", clientId: lost-call, clientSecret: "\${SECRET}" }`;

    await setup(llm, { servers: { k8s: { url: mcp.url, auth } }, secrets: { SECRET: "s3cret" } }).run();

    expect(toolResults(llm.requests[1]!.body.messages)).toEqual(["deleted"]);
    expect(mcp.calls).toHaveLength(1);
  });
});

describe("an LLM gateway with a temporary problem", () => {
  const busy = (headers?: Record<string, string>) => ({ failure: { status: 503, body: { error: { message: "overloaded, llm-secret" } }, ...(headers && { headers }) } });

  it("is asked again, ever less often, until it answers; the failures count as neither turns nor tokens", async () => {
    stopTime();
    const at: number[] = [];
    const attempt = (turn: ScriptedTurn) => () => (at.push(Date.now()), turn);
    const llm = await startLlm(...[busy(), { drop: "before" as const }, busy(), { failure: { status: 200, body: { error: { message: "slow down", code: 429 } } } }, report()].map(attempt));
    const s = setup(llm);
    s.addRule({ maxTurns: 1 });
    const alertId = await s.fire();
    await passTime(() => s.latest(alertId).state === "finished", 100);

    expect(s.latest(alertId)).toMatchObject({ outcome: "resolved", totalTokens: 15 });
    at.slice(1).forEach((time, i) => {
      expect(time - at[i]!).toBeGreaterThanOrEqual(500 * 2 ** i);
      expect(time - at[i]!).toBeLessThanOrEqual(1000 * 2 ** i + 300);
    });
    expect(llm.requests.at(-1)!.body).toEqual(llm.requests[0]!.body);
    // Too short to bother anyone with.
    expect(notes(await s.conversation(alertId))).toEqual([]);
  });

  it("isn't asked before the time it gave, however long that is, and the conversation says so once", async () => {
    stopTime();
    const llm = await startLlm(busy({ "retry-after": "600" }), busy({ "retry-after": new Date(Date.now() + 1_000_000).toUTCString() }), report());
    const s = setup(llm);
    s.addRule();
    const start = Date.now();
    const alertId = await s.fire();

    expect(await passTime(() => llm.requests.length === 2, 1000)).toBeGreaterThanOrEqual(600_000);
    await passTime(() => s.latest(alertId).state === "finished", 1000);

    expect(Date.now() - start).toBeGreaterThanOrEqual(999_000);
    expect(s.latest(alertId).outcome).toBe("resolved");
    expect(notes(await s.conversation(alertId))).toEqual([
      "The agent is waiting for the LLM gateway. Hermano keeps trying until the run times out. Error: the LLM request failed: HTTP 503 overloaded, ${LLM_KEY}",
      "The LLM gateway answered again after 17 minutes.",
    ]);
  });

  it("is asked ever less often even if it says that it can be asked again at once", async () => {
    stopTime();
    const llm = await startLlm(...Array.from({ length: 100 }, () => busy({ "retry-after": "0" })));
    const s = setup(llm);
    s.addRule({ dispatchTimeoutMs: 60_000 });
    const alertId = await s.fire();
    await passTime(() => s.latest(alertId).state === "finished", 200);
    // After 1, 2, 4, 8, 16 and 32 seconds, or as little as half that.
    expect(llm.requests.length).toBeGreaterThanOrEqual(6);
    expect(llm.requests.length).toBeLessThanOrEqual(8);
  });

  it("makes the run time out, naming the last error, when it lasts", async () => {
    stopTime();
    const llm = await startLlm(...Array.from({ length: 100 }, () => busy()));
    const s = setup(llm);
    s.addRule({ dispatchTimeoutMs: 600_000 });
    const alertId = await s.fire();
    await passTime(() => s.latest(alertId).state === "finished", 2000);

    expect(s.latest(alertId)).toMatchObject({ outcome: "timed_out", summary: "gave up waiting for the agent to finish. Last problem: the LLM request failed: HTTP 503 overloaded, ${LLM_KEY}" });
    expect(llm.requests.length).toBeGreaterThan(10);
    expect(llm.requests.length).toBeLessThan(30);
    expect(notes(await s.conversation(alertId))).toHaveLength(1);
  });

  it("doesn't hold up a cancel", async () => {
    stopTime();
    const llm = await startLlm(busy({ "retry-after": "600" }), report());
    const s = setup(llm);
    s.addRule();
    const alertId = await s.fire();
    await until(() => noteCount(s) === 1);

    await s.app.inject({ method: "POST", url: `/api/alerts/${alertId}/delegation/cancel` });
    // The run has stopped, so there is nothing for this to wait for.
    await suspendRuns(s.db);
    await passTime(() => Date.now() > s.latest(alertId).completedAt!.getTime() + 700_000, 100_000);

    expect(s.latest(alertId).outcome).toBe("cancelled");
    expect(llm.requests).toHaveLength(1);
  });

  it.each([
    ["a bad key", { status: 401, body: { error: { message: "bad key llm-secret" } } }, "HTTP 401 bad key ${LLM_KEY}"],
    ["an unknown model", { status: 404, body: { error: { message: "no such model" } } }, "HTTP 404 no such model"],
    ["a used up quota", { status: 429, body: { error: { message: "no quota left", code: "insufficient_quota" } } }, "HTTP 429 no quota left"],
  ])("isn't what %s is, which ends the run at once with the gateway's message", async (_name, failure, message) => {
    const llm = await startLlm({ failure });
    expect((await setup(llm).run()).delegation).toMatchObject({ outcome: "failed", summary: `the LLM request failed: ${message}` });
    expect(llm.requests).toHaveLength(1);
  });
});

describe("the limits of a run", () => {
  const list = { calls: [{ name: "k8s__list" }] };
  const listServer = () => startMcp({ tools: [tool("list")], onCall: () => text("ok") });

  it("stop it once it has taken the most turns allowed, without the calls of the last one", async () => {
    const pushes = stubPushover();
    const mcp = await listServer();
    const llm = await startLlm(list, { calls: [{ name: "k8s__list" }, { name: "ask_user", args: { questions: [{ question: "Go on?" }] } }] });
    const { run, conversation } = setup(llm, { servers: { k8s: { url: mcp.url } }, env: { ...PUSHOVER_ENV, HERMANO_MAX_TURNS: "2" } });

    const { alertId, delegation } = await run();

    expect(delegation).toMatchObject({ outcome: "limit_exceeded", summary: "the run was stopped because it reached the limit of 2 turns" });
    expect(llm.requests).toHaveLength(2);
    expect(mcp.calls).toHaveLength(1);
    expect(partsOf(await conversation(alertId), "tool_result").map((part) => part.type === "tool_result" && part.result)).toEqual(["ok", LIMIT_RESULT, LIMIT_RESULT]);
    await vi.waitFor(() => expect(pushes).toHaveLength(1));
    expect(pushes[0]!.get("priority")).toBe("1");
    expect(pushes[0]!.get("message")).toMatch(/stopped at a limit[^]*2 turns/);
  });

  it("stop it once it has used the most tokens allowed, input and output of all turns together", async () => {
    const mcp = await listServer();
    const usage = { prompt_tokens: 900, completion_tokens: 100 };
    const llm = await startLlm({ ...list, usage }, { ...list, usage: { ...usage, completion_tokens: 99 } }, { ...list, usage });
    const { run, app } = setup(llm, { servers: { k8s: { url: mcp.url } }, env: { HERMANO_MAX_TOKENS: "2000" } });

    const { alertId, delegation } = await run();

    expect(delegation).toMatchObject({ outcome: "limit_exceeded", summary: "the run was stopped because it reached the limit of 2,000 tokens" });
    expect(llm.requests).toHaveLength(3);
    expect((await app.inject({ url: `/api/alerts/${alertId}` })).json<AlertDetail>().delegations[0]).toMatchObject({ inputTokens: 2700, outputTokens: 299, totalTokens: 2999, tokensIncomplete: false });
  });

  it("can be overridden by the rule, whose values are those of when it matched", async () => {
    const overrides = [
      [{ maxTurns: 2 }, "2 turns"],
      [{ maxTokens: 30 }, "30 tokens"],
      [{ maxTurns: 2, maxTokens: 30 }, "2 turns and 30 tokens"],
    ] as const;
    for (const [override, limit] of overrides) {
      const mcp = await listServer();
      const llm = await startLlm(() => {
        updateRule(s.db, 1, { maxTurns: 40, maxTokens: 4000 });
        return list;
      }, list);
      const s = setup(llm, { servers: { k8s: { url: mcp.url } } });
      s.addRule(override);

      expect(await s.finished(await s.fire())).toMatchObject({ outcome: "limit_exceeded", summary: expect.stringMatching(new RegExp(`${limit}$`)) });
    }
  });

  it("let a report in the last turn count", async () => {
    const llm = await startLlm(report());
    const { run } = setup(llm, { env: { HERMANO_MAX_TURNS: "1", HERMANO_MAX_TOKENS: "1" } });

    expect((await run()).delegation).toMatchObject({ outcome: "resolved", summary: "Fixed it" });
  });

  /** A run whose only turn makes these calls. `list` is allowed, `restart` needs approval. */
  async function lastTurn(...calls: { name: string; args?: unknown }[]) {
    const mcp = await startMcp({ tools: [tool("list"), tool("restart")], onCall: () => text("ok") });
    const llm = await startLlm({ calls });
    const s = setup(llm, { servers: { k8s: { url: mcp.url, tools: "list: allow, restart: ask" } }, env: { HERMANO_MAX_TURNS: "1" } });
    s.addRule();
    const alertId = await s.fire();
    const results = async () => partsOf(await s.conversation(alertId), "tool_result").map((part) => part.type === "tool_result" && part.result);
    return { ...s, mcp, llm, alertId, results, made: () => mcp.calls.map((call) => call.name) };
  }
  const question = { name: "ask_user", args: { questions: [{ question: "OK?" }] } };

  it("still make the calls before a valid report in the last turn, and none after it", async () => {
    const s = await lastTurn({ name: "k8s__list" }, { name: "k8s__nope" }, ...report().calls, { name: "k8s__list" });

    expect(await s.finished(s.alertId)).toMatchObject({ outcome: "resolved", summary: "Fixed it" });
    expect(s.made()).toEqual(["list"]);
    expect(await s.results()).toEqual(["ok", expect.stringContaining("there is no tool named"), "Outcome recorded."]);
  });

  it.each([true, false])("still ask a person to approve a call before a valid report in the last turn (approved: %s)", async (approved) => {
    const s = await lastTurn({ name: "k8s__restart" }, ...report().calls);
    await s.awaitingInput(s.alertId);
    expect(s.made()).toEqual([]);

    await s.decide(s.alertId, (await s.requested(s.alertId)).map(({ id }) => ({ id, approved })));

    expect(await s.finished(s.alertId)).toMatchObject({ outcome: "resolved", summary: "Fixed it" });
    expect(s.made()).toEqual(approved ? ["restart"] : []);
    expect(await s.results()).toEqual([approved ? "ok" : expect.stringContaining("a person rejected this call"), "Outcome recorded."]);
    expect(s.llm.requests).toHaveLength(1);
  });

  it("let a valid report count after an invalid one in the last turn", async () => {
    const s = await lastTurn(...report({ outcome: "great" }).calls, { name: "k8s__list" }, ...report().calls);

    expect((await s.finished(s.alertId)).outcome).toBe("resolved");
    expect(await s.results()).toEqual([expect.stringContaining("the report was not accepted"), "ok", "Outcome recorded."]);
  });

  it.each([
    ["is invalid", report({ outcome: "great" }).calls, "the report was not accepted", []],
    ["comes with a question", report().calls, "you asked a question in the same turn", [question]],
  ])("stop it without making a call or asking anyone when the report of the last turn %s", async (_, reports, error, others) => {
    const s = await lastTurn({ name: "k8s__list" }, { name: "k8s__restart" }, ...reports, ...others);

    expect(await s.finished(s.alertId)).toMatchObject({ outcome: "limit_exceeded", dispatchPausedMs: 0 });
    expect(s.made()).toEqual([]);
    expect(await s.results()).toEqual([LIMIT_RESULT, LIMIT_RESULT, expect.stringContaining(error), ...others.map(() => LIMIT_RESULT)]);
    expect(partsOf(await s.conversation(s.alertId), "question_request")).toEqual([]);
    expect(s.llm.requests).toHaveLength(1);
  });

  it.each([
    ["All done.", "the run was stopped because it reached the limit of 1 turn\n\nThe agent's last message: All done."],
    ["", "the run was stopped because it reached the limit of 1 turn"],
  ])("quote the last message in the summary when the last turn makes no calls: %j", async (content, summary) => {
    const { run } = setup(await startLlm({ content }), { env: { HERMANO_MAX_TURNS: "1" } });
    expect((await run()).delegation).toMatchObject({ outcome: "limit_exceeded", summary });
  });

  it("don't include tokens when the gateway reports none, which is logged once", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const mcp = await listServer();
    const llm = await startLlm({ ...list, usage: null }, { ...list, usage: null }, { ...report(), usage: null });
    const { run, latest } = setup(llm, { servers: { k8s: { url: mcp.url } }, env: { HERMANO_MAX_TOKENS: "1" } });

    const { alertId, delegation } = await run();

    expect(delegation.outcome).toBe("resolved");
    expect(latest(alertId)).toMatchObject({ inputTokens: null, outputTokens: null, totalTokens: null, tokensIncomplete: true });
    const warnings = warn.mock.calls.map(([message]) => String(message)).filter((message) => message.includes("token usage"));
    warn.mockRestore();
    expect(warnings).toHaveLength(1);
  });

  it("apply to the tokens that are reported when some are missing", async () => {
    const mcp = await listServer();
    const llm = await startLlm({ ...list, usage: null }, { ...list, usage: { prompt_tokens: 40, completion_tokens: null } }, { ...list, usage: { prompt_tokens: 50, completion_tokens: 10 } });
    const { run } = setup(llm, { servers: { k8s: { url: mcp.url } }, env: { HERMANO_MAX_TOKENS: "100" } });

    expect((await run()).delegation).toMatchObject({ outcome: "limit_exceeded", inputTokens: 90, outputTokens: 10, totalTokens: 100, tokensIncomplete: true });
  });
});

describe("the context window", () => {
  /** With this limit, a run has room for its prompts and tools and 4 results of 9,000 characters. */
  const LIMIT = 21_000;
  const RESULT = 9_000;
  const PLACEHOLDER = /^\[An old result of 9,000 characters was left out by Hermano/;
  const read = (n: number | string) => ({ name: "k8s__read", args: { ns: String(n) }, id: `read-${n}` });
  /** Answers with a long result that starts with what was asked for. */
  const readServer = (length = RESULT) => startMcp({ tools: ["read", "ask"].map(tool), onCall: (_, { ns }) => text(String(ns).padEnd(length, ".")) });
  /** The results in a request in short: what was asked for, or "-" for one that was left out. */
  const shown = (llm: FakeLlm, request: number) => toolResults(llm.requests[request]!.body.messages).map((result) => (PLACEHOLDER.test(result) ? "-" : result.replace(/\.*$/, "")));
  const stored = async (conversation: Promise<DelegationConversation["entries"]>) => partsOf(await conversation, "tool_result").map((part) => (part.type === "tool_result" ? part.result : null));

  it("gets the start and end of a long result or error, as stored and shown", async () => {
    const mcp = await startMcp({ tools: ["read", "fail"].map(tool), onCall: (name) => ({ ...text(`START${"x".repeat(50_000)}END`), isError: name === "fail" }) });
    const llm = await startLlm({ calls: [{ name: "k8s__read" }, { name: "k8s__fail" }] }, report());
    const { run, conversation } = setup(llm, { servers: { k8s: { url: mcp.url } } });

    const { alertId } = await run();

    const [result, error] = toolResults(llm.requests[1]!.body.messages);
    expect(result).toMatch(/^STARTx+\n\n\[20,\d{3} characters removed here by Hermano: .*narrower query.*\]\n\nx+END$/);
    expect(error).toMatch(/^Error: STARTx+\n\n\[20,\d{3} characters removed .*\]\n\nx+END$/);
    expect(await stored(conversation(alertId))).toEqual([result, error, "Outcome recorded."]);
  });

  it("never gets part of a secret that a cut went through", async () => {
    // One of the offsets puts the secret across the cut, wherever that is.
    const offsets = Array.from({ length: 10 }, (_, i) => i);
    const mcp = await startMcp({ tools: [tool("read")], onCall: (_, { ns }) => text(" ".repeat(Number(ns)) + "llm-secret".repeat(5_000)) });
    const llm = await startLlm({ calls: offsets.map(read) }, report());
    const { run } = setup(llm, { servers: { k8s: { url: mcp.url } } });

    await run();

    const results = toolResults(llm.requests[1]!.body.messages);
    expect(results).toHaveLength(offsets.length);
    for (const result of results) {
      expect(result).toContain("characters removed");
      expect(result).not.toMatch(/llm|secret/);
    }
  });

  it("loses the oldest results first when it nears the limit, while calls stay paired and the stored conversation stays whole", async () => {
    const mcp = await readServer();
    const llm = await startLlm(...[1, 2, 3, 4, 5, 6].map((n) => ({ calls: [read(n)] })), report());
    const { run, conversation } = setup(llm, { servers: { k8s: { url: mcp.url } }, profile: { contextLimit: LIMIT } });

    const { alertId, delegation } = await run();

    expect(delegation.outcome).toBe("resolved");
    expect([4, 5, 6].map((request) => shown(llm, request))).toEqual([
      ["1", "2", "3", "4"],
      ["-", "-", "3", "4", "5"],
      ["-", "-", "-", "4", "5", "6"],
    ]);
    const { messages } = llm.requests[6]!.body;
    expect(messages.slice(2).map((m) => (m.role === "tool" ? m.tool_call_id : m.role === "assistant" && m.tool_calls!.map(({ id }) => id).join()))).toEqual([1, 2, 3, 4, 5, 6].flatMap((n) => [`read-${n}`, `read-${n}`]));
    expect((await stored(conversation(alertId))).slice(0, 6)).toEqual([1, 2, 3, 4, 5, 6].map((n) => String(n).padEnd(RESULT, ".")));
  });

  it("keeps all results of the last turn with calls, answers of a person, rejections and failures", async () => {
    const mcp = await startMcp({ tools: ["read", "ask"].map(tool), onCall: (_, { ns }) => ({ ...text(String(ns).padEnd(RESULT, ".")), isError: ns === "1" }) });
    const llm = await startLlm(
      { calls: [{ name: "ask_user", args: { questions: [{ question: "Which?" }] } }, { name: "k8s__ask" }] },
      { calls: [read(1)] },
      { calls: [read(2), read(3), read(4), read(5)] },
      { content: "Hm." },
      report(),
    );
    const s = setup(llm, { servers: { k8s: { url: mcp.url, tools: "ask: ask" } }, profile: { contextLimit: LIMIT } });
    s.addRule();
    const alertId = await s.fire();
    await s.awaitingInput(alertId);
    const answer = "This one. ".repeat(100).trim();
    const reason = "Not now. ".repeat(100).trim();
    await s.answer(alertId, (await s.questions(alertId))[0]!.id, [[answer]]);
    await s.decide(alertId, (await s.requested(alertId)).map(({ id }) => ({ id, approved: false, reason })));

    expect((await s.finished(alertId)).outcome).toBe("resolved");

    // The last one follows a turn without any calls.
    for (const request of [3, 4]) {
      const results = toolResults(llm.requests[request]!.body.messages);
      expect(results[0]).toContain(answer);
      expect(results[1]).toContain(reason);
      expect(results[2]).toMatch(/^Error: \[An old result/);
      expect(shown(llm, request).slice(3)).toEqual(["2", "3", "4", "5"]);
    }
  });

  it("makes room for what the gateway counted beyond the estimate, until it reports another count", async () => {
    const mcp = await readServer();
    const usage = (prompt_tokens: number) => ({ prompt_tokens, completion_tokens: 5 });
    const llm = await startLlm(
      { calls: [read(1)], usage: usage(10) },
      { calls: [read(2)], usage: usage(13_000) },
      { calls: [read(3)], usage: null },
      { calls: [read(4)], usage: usage(10) },
      report(),
    );
    const { run } = setup(llm, { servers: { k8s: { url: mcp.url } }, profile: { contextLimit: LIMIT } });

    await run();

    expect([1, 2, 3, 4].map((request) => shown(llm, request))).toEqual([["1"], ["-", "2"], ["-", "-", "3"], ["1", "2", "3", "4"]]);
  });

  it("shortens the results of the last turn equally when they alone don't fit, but not in the stored conversation", async () => {
    const mcp = await startMcp({ tools: [tool("read")], onCall: (_, { ns }) => text(ns === "5" ? "short" : `START${ns}${"x".repeat(50_000)}END${ns}`) });
    const llm = await startLlm({ calls: [read(0)] }, { calls: [1, 2, 3, 4, 5].map(read) }, report());
    const { run, conversation } = setup(llm, { servers: { k8s: { url: mcp.url } }, profile: { contextLimit: 16_000 } });

    const { alertId, delegation } = await run();

    expect(delegation.outcome).toBe("resolved");
    // Even a single one was too long here.
    expect(toolResults(llm.requests[1]!.body.messages)[0]).toMatch(/^START0x+\n\n\[.*narrower query.*\]\n\nx+END0$/);
    const [old, ...results] = toolResults(llm.requests[2]!.body.messages);
    expect(old).toContain("left out by Hermano");
    expect(results.pop()).toBe("short");
    results.forEach((result, i) => expect(result).toMatch(new RegExp(`^START${i + 1}x+\\n\\n\\[4\\d,\\d{3} characters removed .*\\]\\n\\nx+END${i + 1}$`)));
    const lengths = results.map((result) => result.length);
    expect(Math.max(...lengths) - Math.min(...lengths)).toBeLessThanOrEqual(1);
    // Most of the room is used.
    expect(JSON.stringify(llm.requests[2]!.body).length / 3).toBeGreaterThan(11_500);
    expect((await stored(conversation(alertId))).slice(0, 5).every((result) => String(result).length > 29_900)).toBe(true);
  });

  it("ends the run as failed when it can't hold even shortened results of a single turn, without another request", async () => {
    const pushes = stubPushover();
    const mcp = await readServer();
    const llm = await startLlm({ calls: Array.from({ length: 20 }, (_, i) => read(i)) });
    const { run } = setup(llm, { servers: { k8s: { url: mcp.url } }, env: PUSHOVER_ENV, profile: { contextLimit: 8_000 } });

    const { delegation } = await run();

    expect(delegation).toMatchObject({
      outcome: "failed",
      summary: expect.stringMatching(/^the conversation doesn't fit the model's context window, even without its older tool results and with the latest ones shortened: it takes about 1?\d,\d{3} tokens, plus 2,000 reserved for the response, and the profile's contextLimit is 8,000$/),
    });
    expect(llm.requests).toHaveLength(1);
    await vi.waitFor(() => expect(pushes).toHaveLength(1));
  });

  it("ends the run as failed when the prompts alone don't fit", async () => {
    const llm = await startLlm();
    const { run } = setup(llm, { profile: { contextLimit: 4_000, systemPrompt: "Look. ".repeat(3_000) } });

    expect((await run()).delegation).toMatchObject({ outcome: "failed", summary: expect.stringContaining("doesn't fit the model's context window") });
    expect(llm.requests).toEqual([]);
  });

  it("keeps leaving out the same results for several turns, so that the gateway can cache the start of the conversation", async () => {
    const mcp = await readServer(3_000);
    const reads = Array.from({ length: 40 }, (_, n) => ({ calls: [read(n)] }));
    const llm = await startLlm(...reads, report());
    const { run } = setup(llm, { servers: { k8s: { url: mcp.url } }, profile: { contextLimit: 40_000 } });

    expect((await run()).delegation.outcome).toBe("resolved");

    const leftOut = llm.requests.map(({ body }) => toolResults(body.messages).filter((result) => result.includes("left out by Hermano")).length);
    expect(leftOut).toEqual([...leftOut].sort((a, b) => a - b));
    expect(leftOut.at(-1)).toBeGreaterThan(10);
    expect(new Set(leftOut).size).toBeLessThanOrEqual(4);
  });

  const TOO_LONG = { failure: { status: 400, body: { error: { message: "This model's maximum context length is 8192 tokens" } } } };

  it("leaves out more when the gateway finds the request too long, and goes on", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const mcp = await readServer();
    const llm = await startLlm(...[1, 2, 3, 4].map((n) => ({ calls: [read(n)] })), TOO_LONG, TOO_LONG, report());
    const { run } = setup(llm, { servers: { k8s: { url: mcp.url } } });

    const { delegation } = await run();
    warn.mockRestore();

    expect(delegation.outcome).toBe("resolved");
    expect(shown(llm, 4)).toEqual(["1", "2", "3", "4"]);
    const sizes = llm.requests.slice(4).map(({ body }) => JSON.stringify(body).length);
    expect(sizes[1]).toBeLessThan(sizes[0]! * 0.8);
    expect(sizes[2]).toBeLessThan(sizes[1]! * 0.8);
    // The latest is still there, if shortened.
    expect(shown(llm, 6).slice(0, 3)).toEqual(["-", "-", "-"]);
    expect(toolResults(llm.requests[6]!.body.messages)[3]).toMatch(/^4\./);
  });

  it("tries the smallest possible request before giving up, however little is left out of it", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const mcp = await readServer(15_000);
    for (const [last, outcome] of [[report(), "resolved"], [TOO_LONG, "failed"]] as const) {
      const llm = await startLlm({ calls: [read(1)] }, TOO_LONG, last, TOO_LONG);
      const { run } = setup(llm, { servers: { k8s: { url: mcp.url } }, profile: { systemPrompt: "Look. ".repeat(8_000) } });

      expect((await run()).delegation.outcome).toBe(outcome);

      expect(llm.requests).toHaveLength(3);
      const [rejected, smallest] = llm.requests.slice(1).map(({ body }) => JSON.stringify(body).length);
      expect(smallest).toBeLessThan(rejected!);
      expect(smallest).toBeGreaterThan(rejected! * 0.75);
    }
    warn.mockRestore();
  });

  it("only shrinks a request that is too long, and sends it again unchanged after a temporary problem", async () => {
    const mcp = await readServer();
    const busy: ScriptedTurn = { failure: { status: 503, body: { error: { message: "overloaded" } }, headers: { "retry-after": "120" } } };
    stopTime();
    const llm = await startLlm(...[1, 2, 3].map((n) => ({ calls: [read(n)] })), busy, TOO_LONG, busy, report());
    const s = setup(llm, { servers: { k8s: { url: mcp.url } } });
    s.addRule({ maxTurns: 4 });
    const alertId = await s.fire();
    const waited = await passTime(() => s.latest(alertId).state === "finished", 1000);

    expect(s.latest(alertId)).toMatchObject({ outcome: "resolved", totalTokens: 60 });
    expect(waited).toBeGreaterThanOrEqual(240_000);
    // Request 4 repeats 3, is rejected as too long, and 5 leaves something out; 6 repeats that.
    const bodies = [3, 4, 5, 6].map((request) => JSON.stringify(llm.requests[request]!.body));
    expect(llm.requests).toHaveLength(7);
    expect(bodies[1]).toBe(bodies[0]);
    expect(bodies[2]!.length).toBeLessThan(bodies[1]!.length);
    expect(bodies[3]).toBe(bodies[2]);
    expect(shown(llm, 6).at(-1)).toBe("3");
    // The rejection was an answer, too.
    expect(notes(await s.conversation(alertId))).toEqual([expect.stringMatching(/^The agent is waiting for the LLM gateway/), "The LLM gateway answered again after 2 minutes."]);
  });

  it("ends the run as failed when the gateway finds the request too long whatever is left out", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const mcp = await readServer(30_000);
    const llm = await startLlm(...[1, 2, 3, 4].map((n) => ({ calls: [read(n)] })), ...Array<typeof TOO_LONG>(50).fill(TOO_LONG));
    const { run } = setup(llm, { servers: { k8s: { url: mcp.url } } });

    const { delegation } = await run();
    warn.mockRestore();

    expect(delegation).toMatchObject({ outcome: "failed", summary: expect.stringMatching(/too long for the model.*8192 tokens/) });
    expect(llm.requests.length).toBeGreaterThan(6);
    expect(llm.requests.length).toBeLessThan(16);
  });
});

describe("choosing what handles a delegation", () => {
  it("stores the rule's profile by name and freezes it in the snapshot", async () => {
    const llm = await startLlm(report());
    const { app, fire, finished } = setup(llm);
    const payload = { name: "disks", matchers: { alertname: "Disk" }, profile: "sre" };

    const created = await app.inject({ method: "POST", url: "/api/rules", payload });

    expect(created.statusCode).toBe(201);
    expect(created.json<DelegationRule>()).toMatchObject({ profile: "sre" });
    expect((await finished(await fire())).ruleSnapshot.profile).toBe("sre");
  });

  it("uses the default profile for manual delegations", async () => {
    const llm = await startLlm(report());
    const { app, fire, finished } = setup(llm);
    const alertId = await fire();

    expect((await app.inject({ method: "POST", url: `/api/alerts/${alertId}/delegate` })).statusCode).toBe(200);

    expect(await finished(alertId)).toMatchObject({ outcome: "resolved", ruleSnapshot: { name: "manual", profile: "sre" } });
  });

  it("fails the dispatch for a rule whose profile doesn't exist, instead of falling back", async () => {
    const llm = await startLlm();
    const { addRule, fire, finished } = setup(llm);
    addRule({ profile: "gone" });

    expect(await finished(await fire())).toMatchObject({ outcome: "dispatch_failed", summary: 'profile "gone" doesn\'t exist in the config file', ruleSnapshot: { profile: "gone" } });
    expect(llm.requests).toEqual([]);
  });
});

describe("outcome notifications", () => {
  it("are sent once per run, with the report's sections", async () => {
    const pushes = stubPushover();
    const llm = await startLlm(report({ outcome: "needs_human", root_cause: "a dead disk" }), { failure: { status: 400, body: { error: { message: "unknown model" } } } });
    const { addRule, fire, finished } = setup(llm, { env: PUSHOVER_ENV });
    addRule();

    await finished(await fire("one"));
    await vi.waitFor(() => expect(pushes).toHaveLength(1));
    expect(pushes[0]!.get("priority")).toBe("1");
    expect(pushes[0]!.get("message")).toContain("Root cause: a dead disk");

    await finished(await fire("two"));
    await vi.waitFor(() => expect(pushes).toHaveLength(2));
    expect(pushes[1]!.get("message")).toContain("unknown model");
  });
});
