import { eq } from "drizzle-orm";
import Fastify from "fastify";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConversationPart, DelegationConversation, DelegationRule } from "@hermano/shared";
import { createAgent, NO_AUTH } from "../agents/queries.js";
import { FakeA2aServer } from "../a2a/fake-server.js";
import { registerAlertRoutes } from "../api/routes/alerts.js";
import { registerDelegationRoutes } from "../api/routes/delegations.js";
import { registerRuleRoutes } from "../api/routes/rules.js";
import { registerWebhookRoute } from "../api/routes/webhook.js";
import { loadConfig, type Config } from "../config.js";
import { alerts, delegations } from "../db/schema.js";
import { createTestDb } from "../db/test-helpers.js";
import { FakeMcpServer, type FakeMcpServerOptions } from "../mcp/fake-server.js";
import { parseProfilesConfig } from "../profiles/config.js";
import { FakeLlm } from "../run/fake-llm.js";
import { REPORT_REMINDER } from "../run/prompt.js";
import { createRule } from "../rules/queries.js";
import { resumeRunningDelegations, startSweeper } from "./delegate.js";
import { getLatestDelegation } from "./queries.js";

const tool = (name: string): Tool => ({ name, description: `Does ${name}`, inputSchema: { type: "object", properties: { ns: { type: "string" } } } });
const text = (value: string) => ({ content: [{ type: "text" as const, text: value }] });
const report = (args: object = {}) => ({ calls: [{ name: "report_outcome", args: { outcome: "resolved", summary: "Fixed it", ...args } }] });

const running: { stop(): Promise<void> | void }[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all(running.splice(0).map((server) => server.stop()));
});

async function started<T extends { start(): Promise<unknown>; stop(): Promise<void> }>(server: T): Promise<T> {
  await server.start();
  running.push(server);
  return server;
}

const startLlm = (...script: ConstructorParameters<typeof FakeLlm>[0]) => started(new FakeLlm(script));
const startMcp = (options: FakeMcpServerOptions) => started(new FakeMcpServer(options));

interface SetupOptions {
  servers?: Record<string, { url: string; auth?: string; tools?: string }>;
  defaultPolicy?: string;
  env?: Record<string, string>;
  secrets?: Record<string, string>;
}

/** The app with a config file whose only profile, `sre`, uses the given LLM and MCP servers. */
function setup(llm: FakeLlm, { servers = {}, defaultPolicy = "allow", env = {}, secrets = {} }: SetupOptions = {}) {
  const entries = Object.entries(servers);
  const yaml = `
llms:
  gateway: { baseUrl: "${llm.baseUrl}", apiKey: "\${LLM_KEY}" }
mcpServers: {${entries.map(([name, { url, auth }]) => `"${name}": { url: "${url}", ${auth ?? ""} }`).join(", ")}}
profiles:
  sre:
    default: true
    llm: gateway
    model: test-model
    systemPrompt: You look after a homelab.
    defaultPolicy: ${defaultPolicy}
    mcpServers: {${entries.map(([name, { tools }]) => `"${name}": { tools: { ${tools ?? ""} } }`).join(", ")}}
`;
  const config: Config = {
    ...loadConfig({ HERMANO_DATABASE_PATH: "/data/hermano.sqlite3", ...env }),
    profiles: parseProfilesConfig(yaml, { LLM_KEY: "llm-secret", ...secrets }),
  };
  const db = createTestDb();
  const app = Fastify();
  registerWebhookRoute(app, db, config);
  registerAlertRoutes(app, db, config);
  registerDelegationRoutes(app, db);
  registerRuleRoutes(app, db, config);

  const fire = async (fingerprint = "fp") => {
    const payload = {
      alerts: [{ status: "firing", fingerprint, labels: { alertname: "Disk" }, annotations: {}, startsAt: new Date().toISOString(), endsAt: "0001-01-01T00:00:00Z", generatorURL: "" }],
    };
    expect((await app.inject({ method: "POST", url: "/api/webhook", payload })).statusCode).toBe(200);
    return db.select().from(alerts).where(eq(alerts.fingerprint, fingerprint)).get()!.id;
  };
  const addRule = (input: { profile?: string | null; agentId?: number | null; dispatchTimeoutMs?: number; messageTemplate?: string } = {}) =>
    createRule(db, { name: "disks", matchers: { alertname: "Disk" }, enabled: true, agentId: null, ...input });
  const latest = (alertId: number) => getLatestDelegation(db, alertId)!;
  const finished = (alertId: number) =>
    vi.waitFor(
      () => {
        const row = latest(alertId);
        expect(row.state).toBe("finished");
        return row;
      },
      { timeout: 4000, interval: 5 },
    );
  const conversation = async (alertId: number) => (await app.inject({ url: `/api/delegations/${latest(alertId).id}/conversation` })).json<DelegationConversation>().entries;
  /** Fires an alert that a rule delegates to the default profile, and waits for the outcome. */
  const run = async () => {
    addRule();
    const alertId = await fire();
    return { alertId, delegation: await finished(alertId) };
  };
  return { app, db, config, fire, addRule, latest, finished, conversation, run };
}

const toolResults = (messages: ChatCompletionMessageParam[]) => messages.filter((m) => m.role === "tool").map((m) => m.content as string);
const partsOf = (entries: { parts: ConversationPart[] }[], type: ConversationPart["type"]) => entries.flatMap((e) => e.parts).filter((p) => p.type === type);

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

  it("sends the base prompt, the profile's prompt and the rendered template, without the token footer", async () => {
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

  it("offers the profile's tools plus report_outcome, telling apart tools of the same name on different servers", async () => {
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
    expect(names).toEqual(["report_outcome", "one__query", expect.stringMatching(/^db_two__query_[0-9a-f]{8}$/)]);
    expect(toolResults(llm.requests[1]!.body.messages)).toEqual(["from b", "from a"]);
    expect(other.requests).toEqual([]);
  });

  it("refuses denied, unknown and approval-needing tools without contacting the server, and lets the run continue", async () => {
    const mcp = await startMcp({ tools: [tool("list"), tool("exec"), tool("delete")], onCall: () => text("ok") });
    const llm = await startLlm({ calls: [{ name: "k8s__exec" }, { name: "k8s__nope" }, { name: "k8s__delete" }, { name: "k8s__list" }] }, report());
    const { run } = setup(llm, { servers: { k8s: { url: mcp.url, tools: "list: allow, exec: deny" } }, defaultPolicy: "ask" });

    const { delegation } = await run();

    expect(delegation.outcome).toBe("resolved");
    expect(mcp.calls.map((call) => call.name)).toEqual(["list"]);
    expect(toolResults(llm.requests[1]!.body.messages)).toEqual([
      expect.stringMatching(/^Error: .*not allowed by policy/),
      expect.stringMatching(/^Error: there is no tool named "k8s__nope"/),
      expect.stringMatching(/^Error: .*approval/),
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

  it("ends as dispatch_failed when an MCP server is unreachable", async () => {
    const mcp = await startMcp({ tools: [tool("list")] });
    await mcp.stop();
    const llm = await startLlm();
    const { delegation } = await setup(llm, { servers: { k8s: { url: mcp.url } } }).run();
    expect(delegation).toMatchObject({ outcome: "dispatch_failed", summary: expect.stringMatching(/^MCP server "k8s" is unreachable: /) });
    expect(llm.requests).toEqual([]);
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
    const { addRule, fire, finished, db, config } = setup(llm);
    addRule();
    const alertId = await fire();
    await vi.waitFor(() => expect(llm.requests).toHaveLength(1));
    db.update(delegations).set({ dispatchedAt: new Date(0) }).run();
    const onOutcome = vi.fn();

    running.push({ stop: startSweeper(db, config, { intervalMs: 5, onOutcome }) });

    expect((await finished(alertId)).outcome).toBe("timed_out");
    await vi.waitFor(() => expect(llm.aborted).toBe(1));
    expect(onOutcome).toHaveBeenCalledTimes(1);
  });

  it("ends as failed when a restart interrupted it", async () => {
    const { db, config, addRule, fire, finished, latest } = setup(await startLlm({ hang: true }));
    addRule();
    const alertId = await fire();
    await vi.waitFor(() => expect(latest(alertId).state).toBe("running"));

    resumeRunningDelegations(db, config);

    expect(await finished(alertId)).toMatchObject({ outcome: "failed", summary: expect.stringContaining("restart") });
  });
});

describe("choosing what handles a delegation", () => {
  it("stores the rule's profile by name and freezes it in the snapshot", async () => {
    const llm = await startLlm(report());
    const { app, fire, finished } = setup(llm);
    const payload = { name: "disks", matchers: { alertname: "Disk" }, profile: "sre" };

    const created = await app.inject({ method: "POST", url: "/api/rules", payload });

    expect(created.statusCode).toBe(201);
    expect(created.json<DelegationRule>()).toMatchObject({ profile: "sre", agentId: null });
    expect((await finished(await fire())).ruleSnapshot.profile).toBe("sre");
  });

  it("sends a rule's alerts to its agent even if there is a default profile, with the footer", async () => {
    const llm = await startLlm();
    const agent = await started(new FakeA2aServer());
    const { addRule, fire, finished, db } = setup(llm, { env: { HERMANO_POLL_INTERVAL_MS: "10" } });
    addRule({ agentId: createAgent(db, { name: "bot", cardUrl: agent.agentCardUrl, ...NO_AUTH }).id });

    const delegation = await finished(await fire());

    expect(delegation).toMatchObject({ outcome: "unreported", ruleSnapshot: { agent: "bot" } });
    expect(delegation.ruleSnapshot.profile).toBeUndefined();
    expect(agent.received[0]!.text).toContain("delegation_token");
    expect(llm.requests).toEqual([]);
  });

  it("uses the default profile rather than the default agent for manual delegations", async () => {
    const llm = await startLlm(report());
    const { app, db, fire, finished } = setup(llm);
    createAgent(db, { name: "bot", cardUrl: "http://bot.test", ...NO_AUTH });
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
    const pushes: URLSearchParams[] = [];
    const realFetch = globalThis.fetch;
    vi.stubGlobal("fetch", async (url: string | URL | Request, init?: RequestInit) => {
      if (!String(url instanceof Request ? url.url : url).includes("pushover.net")) return realFetch(url, init);
      pushes.push(init!.body as URLSearchParams);
      return new Response("{}");
    });
    const llm = await startLlm(report({ outcome: "needs_human", root_cause: "a dead disk" }), { failure: { status: 400, body: { error: { message: "unknown model" } } } });
    const { addRule, fire, finished } = setup(llm, { env: { HERMANO_PUSHOVER_API_TOKEN: "a", HERMANO_PUSHOVER_USER_KEY: "u" } });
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
