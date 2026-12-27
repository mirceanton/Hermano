import { eq } from "drizzle-orm";
import Fastify from "fastify";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";
import { afterEach, expect, vi } from "vitest";
import type { ConversationPart, DelegationConversation, DelegationLogEntry, HitlToolDecision, LabelMap, Paginated } from "@hermano/shared";
import { registerAlertRoutes } from "../api/routes/alerts.js";
import { registerDelegationRoutes } from "../api/routes/delegations.js";
import { registerRuleRoutes } from "../api/routes/rules.js";
import { registerWebhookRoute } from "../api/routes/webhook.js";
import { ensureLocalOwner } from "../auth/session.js";
import { loadConfig, type Config } from "../config.js";
import { createDbClient } from "../db/client.js";
import { runMigrations } from "../db/migrate.js";
import { alerts } from "../db/schema.js";
import { FakeMcpServer, type FakeMcpServerOptions } from "../mcp/fake-server.js";
import { parseProfilesConfig } from "../profiles/config.js";
import { FakeLlm, type ScriptedTurn } from "../run/fake-llm.js";
import { createRule } from "../rules/queries.js";
import { getLatestDelegation } from "./queries.js";

export const tool = (name: string): Tool => ({ name, description: `Does ${name}`, inputSchema: { type: "object", properties: { ns: { type: "string" } } } });
export const text = (value: string) => ({ content: [{ type: "text" as const, text: value }] });
export const report = (args: object = {}) => ({ calls: [{ name: "report_outcome", args: { outcome: "resolved", summary: "Fixed it", ...args } }] });

export const running: { stop(): Promise<void> | void }[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  await Promise.all(running.splice(0).map((server) => server.stop()));
});

export async function started<T extends { start(): Promise<unknown>; stop(): Promise<void> }>(server: T): Promise<T> {
  await server.start();
  running.push(server);
  return server;
}

/** From here on, time only passes with passTime(), and by the few milliseconds that vi.waitFor() lets pass. Requests to the fakes still take as long as they take. */
export const stopTime = () => void vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });

/** Waits for something that doesn't depend on time passing. */
export async function until(condition: () => boolean): Promise<void> {
  const giveUp = performance.now() + 4000;
  while (!condition()) {
    if (performance.now() > giveUp) throw new Error(`still waiting for ${condition}`);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/**
 * How often the event loop has to go round after a step of time. The fakes run in this process, so requests
 * to them only advance with it: counting its rounds gives them the same chance on a busy machine, which real time doesn't.
 */
const SETTLE_ROUNDS = 100;

/** Lets time pass in small steps, with a moment after each for what it sets off, until the condition holds. Returns how much has passed. */
export async function passTime(condition: () => boolean, stepMs = 500): Promise<number> {
  const start = Date.now();
  const giveUp = performance.now() + 4000;
  while (!condition()) {
    if (performance.now() > giveUp) throw new Error(`still waiting for ${condition}`);
    vi.advanceTimersByTime(stepMs);
    const settled = performance.now() + 2;
    for (let round = 0; round < SETTLE_ROUNDS || performance.now() < settled; round++) await new Promise((resolve) => setImmediate(resolve));
  }
  return Date.now() - start;
}

export const startLlm = (...script: ConstructorParameters<typeof FakeLlm>[0]) => started(new FakeLlm(script));
/** An LLM that answers each request only when the test says so. The requests are told apart by the fingerprint of the alert they are about. */
export async function startGatedLlm() {
  const open = new Map<string, (turn: ScriptedTurn) => void>();
  const hold = () =>
    new Promise<ScriptedTurn>((resolve) => {
      const prompt = llm.requests.at(-1)!.body.messages[1]!.content as string;
      open.set(/Fingerprint: (\S+)/.exec(prompt)![1]!, resolve);
    });
  const llm: FakeLlm = await startLlm(...Array.from({ length: 200 }, () => hold));
  /** Waits until the runs of exactly these alerts, given in alphabetical order, have a request open. */
  const asking = (...fingerprints: string[]) => vi.waitFor(() => expect([...open.keys()].sort()).toEqual(fingerprints), { timeout: 4000, interval: 2 });
  /** Answers the open request of an alert's run. Without a turn, it only forgets about it. */
  const answer = (fingerprint: string, turn?: ScriptedTurn) => {
    const resolve = open.get(fingerprint)!;
    open.delete(fingerprint);
    if (turn) resolve(turn);
  };
  return { llm, asking, answer };
}
export const startMcp = (options: FakeMcpServerOptions) => started(new FakeMcpServer(options));

export const PUSHOVER_ENV = { HERMANO_PUSHOVER_API_TOKEN: "a", HERMANO_PUSHOVER_USER_KEY: "u" };
/** Collects the notifications sent to Pushover instead of sending them. */
export function stubPushover(): URLSearchParams[] {
  const pushes: URLSearchParams[] = [];
  const realFetch = globalThis.fetch;
  vi.stubGlobal("fetch", async (url: string | URL | Request, init?: RequestInit) => {
    if (!String(url instanceof Request ? url.url : url).includes("pushover.net")) return realFetch(url, init);
    pushes.push(init!.body as URLSearchParams);
    return new Response("{}");
  });
  return pushes;
}

export interface SetupOptions {
  /** The database file, for an app that is stopped and started again; one in memory by default. */
  databasePath?: string;
  servers?: Record<string, { url: string; auth?: string; tools?: string; fileEdits?: string }>;
  defaultPolicy?: string;
  env?: Record<string, string>;
  secrets?: Record<string, string>;
  /** Whether there is a config file; without one, there are no profiles. */
  configFile?: boolean;
  profile?: { name?: string; model?: string; systemPrompt?: string; contextLimit?: number };
}

/** The app with a config file whose only profile, `sre` unless named otherwise, uses the given LLM and MCP servers. */
export function setup(llm: FakeLlm, { servers = {}, defaultPolicy = "allow", env = {}, secrets = {}, databasePath = ":memory:", configFile = true, profile = {} }: SetupOptions = {}) {
  const entries = Object.entries(servers);
  const yaml = `
llms:
  gateway: { baseUrl: "${llm.baseUrl}", apiKey: "\${LLM_KEY}" }
mcpServers: {${entries.map(([name, { url, auth }]) => `"${name}": { url: "${url}", ${auth ?? ""} }`).join(", ")}}
profiles:
  ${profile.name ?? "sre"}:
    default: true
    llm: gateway
    model: ${profile.model ?? "test-model"}
    systemPrompt: ${profile.systemPrompt ?? "You look after a homelab."}
    ${profile.contextLimit ? `contextLimit: ${profile.contextLimit}` : ""}
    defaultPolicy: ${defaultPolicy}
    mcpServers: {${entries.map(([name, { tools, fileEdits }]) => `"${name}": { tools: { ${tools ?? ""} }, ${fileEdits ? `fileEdits: ${fileEdits}` : ""} }`).join(", ")}}
`;
  const config: Config = {
    ...loadConfig({ HERMANO_DATABASE_PATH: "/data/hermano.sqlite3", ...env }),
    profiles: configFile ? parseProfilesConfig(yaml, { LLM_KEY: "llm-secret", ...secrets }) : null,
  };
  const db = createDbClient(databasePath);
  runMigrations(db);
  const app = Fastify();
  const user = { ...ensureLocalOwner(db), name: "Ada" };
  app.addHook("onRequest", async (request) => {
    request.user = user;
  });
  registerWebhookRoute(app, db, config);
  registerAlertRoutes(app, db, config);
  registerDelegationRoutes(app, db);
  registerRuleRoutes(app, db, config);

  const fire = async (fingerprint = "fp", status: "firing" | "resolved" = "firing", alertname = "Disk") => {
    const payload = {
      alerts: [{ status, fingerprint, labels: { alertname }, annotations: {}, startsAt: new Date().toISOString(), endsAt: "0001-01-01T00:00:00Z", generatorURL: "" }],
    };
    expect((await app.inject({ method: "POST", url: "/api/webhook", payload })).statusCode).toBe(200);
    return db.select().from(alerts).where(eq(alerts.fingerprint, fingerprint)).get()!.id;
  };
  const addRule = (input: { name?: string; matchers?: LabelMap; profile?: string | null; dispatchTimeoutMs?: number; awaitingInputTimeoutMs?: number; maxTurns?: number; maxTokens?: number; messageTemplate?: string; yolo?: boolean } = {}) =>
    createRule(db, { name: "disks", matchers: { alertname: "Disk" }, enabled: true, ...input });
  /** Delegates an alert by hand. */
  const delegate = async (alertId: number) => expect((await app.inject({ method: "POST", url: `/api/alerts/${alertId}/delegate`, payload: {} })).statusCode).toBe(200);
  const cancel = async (alertId: number) => (await app.inject({ method: "POST", url: `/api/alerts/${alertId}/delegation/cancel` })).statusCode;
  /** What the log says about each delegation, by fingerprint: its outcome or state, and which limit makes it wait. */
  const statuses = async () =>
    Object.fromEntries(
      (await app.inject({ url: "/api/delegations" }))
        .json<Paginated<DelegationLogEntry>>()
        .data.map(({ fingerprint, outcome, state, waitingForSlot }) => [fingerprint, `${outcome ?? state}${waitingForSlot ? ` (waits: ${waitingForSlot})` : ""}`]),
    );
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
  const awaitingInput = (alertId: number) => vi.waitFor(() => expect(latest(alertId).state).toBe("awaiting_input"), { timeout: 4000, interval: 5 });
  /** The tool calls the latest request in the conversation asks to approve. */
  const requested = async (alertId: number) =>
    partsOf(await conversation(alertId), "approval_request")
      .flatMap((part) => (part.type === "approval_request" ? [part.tools] : []))
      .at(-1)!;
  const decide = (alertId: number, decisions: HitlToolDecision[]) =>
    app.inject({ method: "POST", url: `/api/delegations/${latest(alertId).id}/decision`, payload: { type: "tool_approval", decisions } });
  /** What the page of the delegation offers to answer. */
  const pending = async (alertId: number) => (await app.inject({ url: `/api/delegations/${latest(alertId).id}/conversation` })).json<DelegationConversation>().pendingRequests;
  /** The question requests waiting for an answer. */
  const questions = async (alertId: number) => (await pending(alertId)).filter((request) => request.type === "question_request");
  const answer = (alertId: number, id: string | undefined, answers: string[][]) =>
    app.inject({ method: "POST", url: `/api/delegations/${latest(alertId).id}/decision`, payload: { type: "ask_user", id, answers } });
  const approveAll = (alertId: number) => app.inject({ method: "POST", url: `/api/delegations/${latest(alertId).id}/approve-all`, payload: {} });
  /** The decisions shown in the conversation, as [who, what]. */
  const decisions = async (alertId: number) =>
    (await conversation(alertId)).filter((e) => e.kind === "decision").map((e) => [e.author, ...e.parts.map((p) => (p.type === "text" ? p.text : p.type))]);
  /** Fires an alert that a rule delegates to the default profile, and waits for the outcome. */
  const run = async () => {
    addRule();
    const alertId = await fire();
    return { alertId, delegation: await finished(alertId) };
  };
  return { app, db, config, fire, addRule, delegate, cancel, statuses, latest, finished, conversation, run, awaitingInput, requested, decide, pending, questions, answer, approveAll, decisions };
}

export const toolResults = (messages: ChatCompletionMessageParam[]) => messages.filter((m) => m.role === "tool").map((m) => m.content as string);
export const partsOf = (entries: { parts: ConversationPart[] }[], type: ConversationPart["type"]) => entries.flatMap((e) => e.parts).filter((p) => p.type === type);
