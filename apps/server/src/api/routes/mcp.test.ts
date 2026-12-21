import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { eq } from "drizzle-orm";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../../config.js";
import { alerts, delegations, type DelegationRow } from "../../db/schema.js";
import { createTestDb } from "../../db/test-helpers.js";
import { updateSettingsRow } from "../../settings/queries.js";
import { registerMcpRoute } from "./mcp.js";

const BASE_ENV = { HERMANO_DATABASE_PATH: "/data/hermano.sqlite3" };

const apps: FastifyInstance[] = [];
const clients: Client[] = [];

afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await Promise.all(apps.splice(0).map((a) => a.close()));
});

async function startMcp(env: Record<string, string> = { HERMANO_MCP_TOKEN: "mcp-secret" }) {
  const db = createTestDb();
  const app = Fastify();
  registerMcpRoute(app, db, loadConfig({ ...BASE_ENV, ...env }));
  await app.listen({ port: 0, host: "127.0.0.1" });
  apps.push(app);
  const address = app.server.address();
  const url = new URL(`http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}/mcp`);
  return { db, url };
}

async function connect(url: URL, token: string | undefined = "mcp-secret"): Promise<Client> {
  const client = new Client({ name: "test-agent", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: token ? { headers: { Authorization: `Bearer ${token}` } } : {},
  });
  await client.connect(transport);
  clients.push(client);
  return client;
}

function createDelegation(db: ReturnType<typeof createTestDb>, state: DelegationRow["state"] = "running"): DelegationRow {
  const now = new Date();
  const alert = db
    .insert(alerts)
    .values({
      fingerprint: `fp-${Math.random()}`,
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
  return db
    .insert(delegations)
    .values({ alertId: alert.id, ruleSnapshot: { name: "manual" }, state, delegatedAt: now, createdAt: now })
    .returning()
    .get();
}

function reportArgs(token: string | null, extra: Record<string, unknown> = {}) {
  return { delegation_token: token ?? "", outcome: "resolved", summary: "restarted the pod", ...extra };
}

function textOf(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const content = result.content as { type: string; text?: string }[];
  return content.map((c) => c.text ?? "").join("");
}

async function post(url: URL, headers: Record<string, string>) {
  return fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
}

describe("MCP server auth", () => {
  it("rejects requests without a bearer token or with the wrong one", async () => {
    const { url } = await startMcp();

    expect((await post(url, {})).status).toBe(401);
    expect((await post(url, { authorization: "Bearer nope" })).status).toBe(401);
    expect((await post(url, { authorization: "mcp-secret" })).status).toBe(401);
    expect((await post(url, { authorization: "Bearer mcp-secret" })).status).toBe(200);
  });

  it("rejects everything while no token is configured", async () => {
    const { url } = await startMcp({});

    const res = await post(url, { authorization: "Bearer " });
    expect(res.status).toBe(503);
  });

  it("accepts the token saved on the Settings page", async () => {
    const { db, url } = await startMcp({});
    updateSettingsRow(db, { mcpToken: "from-settings" });

    expect((await post(url, { authorization: "Bearer from-settings" })).status).toBe(200);
  });

  it("lets the env var take precedence over the Settings page", async () => {
    const { db, url } = await startMcp({ HERMANO_MCP_TOKEN: "from-env" });
    updateSettingsRow(db, { mcpToken: "from-settings" });

    expect((await post(url, { authorization: "Bearer from-settings" })).status).toBe(401);
    expect((await post(url, { authorization: "Bearer from-env" })).status).toBe(200);
  });

  it("serves no session stream: only POST is allowed", async () => {
    const { url } = await startMcp();

    expect((await fetch(url, { headers: { authorization: "Bearer mcp-secret" } })).status).toBe(405);
  });
});

describe("report_outcome", () => {
  it("is the only tool offered", async () => {
    const { url } = await startMcp();
    const client = await connect(url);

    const { tools } = await client.listTools();

    expect(tools.map((t) => t.name)).toEqual(["report_outcome"]);
  });

  it("records a report while the task is still running, with its optional sections", async () => {
    const { db, url } = await startMcp();
    const delegation = createDelegation(db, "running");
    const client = await connect(url);

    const result = await client.callTool({
      name: "report_outcome",
      arguments: reportArgs(delegation.delegationToken, {
        outcome: "mitigated",
        root_cause: "memory leak",
        actions_taken: ["restarted the pod", "raised the limit"],
        follow_up: "fix the leak",
      }),
    });

    expect(result.isError).toBeFalsy();
    const stored = db.select().from(delegations).where(eq(delegations.id, delegation.id)).get()!;
    expect(stored).toMatchObject({
      state: "running",
      outcome: "mitigated",
      summary: "restarted the pod",
      rootCause: "memory leak",
      actionsTaken: ["restarted the pod", "raised the limit"],
      followUp: "fix the leak",
    });
    expect(stored.completedAt).toBeNull();
  });

  it("accepts a report for a delegation awaiting input", async () => {
    const { db, url } = await startMcp();
    const delegation = createDelegation(db, "awaiting_input");
    const client = await connect(url);

    const result = await client.callTool({ name: "report_outcome", arguments: reportArgs(delegation.delegationToken) });

    expect(result.isError).toBeFalsy();
  });

  it("gives each delegation its own unguessable token, not its ID", async () => {
    const { db } = await startMcp();
    const first = createDelegation(db);
    const second = createDelegation(db);

    expect(first.delegationToken).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(first.delegationToken).not.toBe(second.delegationToken);
    expect(first.delegationToken).not.toBe(String(first.id));
  });

  it("lets the first report win and tells the agent so on a second one", async () => {
    const { db, url } = await startMcp();
    const delegation = createDelegation(db);
    const client = await connect(url);
    await client.callTool({ name: "report_outcome", arguments: reportArgs(delegation.delegationToken) });

    const second = await client.callTool({
      name: "report_outcome",
      arguments: reportArgs(delegation.delegationToken, { outcome: "failed", summary: "changed my mind" }),
    });

    expect(second.isError).toBe(true);
    expect(textOf(second)).toContain("already reported");
    expect(db.select().from(delegations).where(eq(delegations.id, delegation.id)).get()).toMatchObject({
      outcome: "resolved",
      summary: "restarted the pod",
    });
  });

  it("rejects a report for an unknown token", async () => {
    const { url } = await startMcp();
    const client = await connect(url);

    const result = await client.callTool({ name: "report_outcome", arguments: reportArgs("not-a-real-token") });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("unknown delegation_token");
  });

  it("rejects a late report for a delegation that has finished (e.g. timed out or cancelled)", async () => {
    const { db, url } = await startMcp();
    const delegation = createDelegation(db, "finished");
    db.update(delegations).set({ outcome: "timed_out" }).where(eq(delegations.id, delegation.id)).run();
    const client = await connect(url);

    const result = await client.callTool({ name: "report_outcome", arguments: reportArgs(delegation.delegationToken) });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("already finished (timed_out)");
    expect(db.select().from(delegations).where(eq(delegations.id, delegation.id)).get()!.outcome).toBe("timed_out");
  });

  it("rejects an outcome the tool doesn't offer", async () => {
    const { db, url } = await startMcp();
    const delegation = createDelegation(db);
    const client = await connect(url);

    const result = await client.callTool({
      name: "report_outcome",
      arguments: reportArgs(delegation.delegationToken, { outcome: "timed_out" }),
    });

    expect(result.isError).toBe(true);
    expect(db.select().from(delegations).where(eq(delegations.id, delegation.id)).get()!.outcome).toBeNull();
  });
});
