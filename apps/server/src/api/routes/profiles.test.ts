import { Writable } from "node:stream";
import type { McpServerStatus, ProfilesResponse } from "@hermano/shared";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FakeMcpServer, type FakeMcpServerOptions } from "../../mcp/fake-server.js";
import { parseProfilesConfig } from "../../profiles/config.js";
import { registerProfileRoutes } from "./profiles.js";

const servers: FakeMcpServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.stop()));
});

async function startMcp(options: FakeMcpServerOptions = {}): Promise<FakeMcpServer> {
  const server = await new FakeMcpServer({
    tools: [
      { name: "pods_list", description: "Lists pods", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
      { name: "pods_exec", inputSchema: { type: "object" }, annotations: { readOnlyHint: false } },
      // A policy lookup must not mistake this for a configured exception.
      { name: "constructor", inputSchema: { type: "object" } },
    ],
    ...options,
  }).start();
  servers.push(server);
  return server;
}

function buildTestApp(yaml: string | null, env: Record<string, string> = {}, timeoutMs?: number) {
  let logs = "";
  const stream = new Writable({ write: (chunk, _encoding, done) => ((logs += String(chunk)), done()) });
  const app: FastifyInstance = Fastify({ logger: { level: "trace", stream } });
  registerProfileRoutes(app, { profiles: yaml === null ? null : parseProfilesConfig(yaml, env) }, timeoutMs);
  return { app, logs: () => logs };
}

/** Polls a server's status, as the page does, until its check is done. */
async function settledStatus(app: FastifyInstance, name: string): Promise<McpServerStatus> {
  return vi.waitFor(async () => {
    const status = (await app.inject(`/api/mcp-servers/${name}/status`)).json<McpServerStatus>();
    expect(status.status).not.toBe("checking");
    return status;
  }, 3000);
}

const configFor = (kubernetes: string, broken = "http://127.0.0.1:1/mcp") => `
llms:
  gateway: { baseUrl: http://gateway/v1, apiKey: \${LLM_KEY} }
mcpServers:
  kubernetes: { url: "${kubernetes}", bearerToken: \${MCP_TOKEN} }
  broken: { url: "${broken}", headers: { X-Api-Key: inline-secret } }
profiles:
  sre:
    default: true
    llm: gateway
    model: some-model
    systemPrompt: Fix things.
    mcpServers:
      kubernetes: { tools: { pods_list: allow, pods_exec: deny } }
      broken:
  trusting:
    llm: gateway
    model: other-model
    systemPrompt: Go ahead.
    defaultPolicy: allow
    mcpServers: { kubernetes: }
`;
const ENV = { LLM_KEY: "llm-secret", MCP_TOKEN: "mcp-secret" };

describe("profile routes", () => {
  it("reports that no config file is set", async () => {
    const { app } = buildTestApp(null);
    expect((await app.inject("/api/profiles")).json()).toEqual({ configured: false, profiles: [], mcpServers: [] });
  });

  it("lists profiles and MCP servers without contacting any server", async () => {
    const server = await startMcp();
    const { app } = buildTestApp(configFor(server.url), ENV);

    const body = (await app.inject("/api/profiles")).json<ProfilesResponse>();

    expect(body.profiles[0]).toEqual({
      name: "sre",
      isDefault: true,
      llm: "gateway",
      model: "some-model",
      contextLimit: 128_000,
      systemPrompt: "Fix things.",
      defaultPolicy: "ask",
      mcpServers: [
        { name: "kubernetes", toolPolicies: { pods_list: "allow", pods_exec: "deny" } },
        { name: "broken", toolPolicies: {} },
      ],
    });
    expect(body.mcpServers).toEqual([
      { name: "kubernetes", url: server.url, authType: "bearer" },
      { name: "broken", url: "http://127.0.0.1:1/mcp", authType: "headers" },
    ]);
    expect(server.requests).toEqual([]);
  });

  it("shows a server's live tools with the policy that applies in each profile using it", async () => {
    const server = await startMcp();
    const { app } = buildTestApp(configFor(server.url), ENV);

    expect(await settledStatus(app, "kubernetes")).toEqual({
      status: "reachable",
      tools: [
        { name: "pods_list", description: "Lists pods", readOnly: true, policies: { sre: "allow", trusting: "allow" } },
        { name: "pods_exec", description: "", readOnly: false, policies: { sre: "deny", trusting: "allow" } },
        { name: "constructor", description: "", readOnly: false, policies: { sre: "ask", trusting: "allow" } },
      ],
      omittedTools: [],
    });
  });

  it("shows a tool's rules by argument as written, without the values of variables", async () => {
    const server = await startMcp();
    const yaml = configFor(server.url).replace("pods_exec: deny", 'pods_exec: [{ when: { ns: "${NS}", cmd: "ls *" }, policy: allow }, { when: { ns: dev }, policy: ask }]');
    const { app } = buildTestApp(yaml, { ...ENV, NS: "hidden-namespace" });
    const rules = [
      { when: { ns: "${NS}", cmd: "ls *" }, policy: "allow" },
      { when: { ns: "dev" }, policy: "ask" },
    ];

    const profiles = await app.inject("/api/profiles");
    const status = await settledStatus(app, "kubernetes");

    expect(profiles.json<ProfilesResponse>().profiles[0]!.mcpServers[0]).toEqual({ name: "kubernetes", toolPolicies: { pods_list: "allow", pods_exec: rules } });
    expect(status).toMatchObject({ tools: [{}, { name: "pods_exec", policies: { sre: rules, trusting: "allow" } }, {}] });
    expect(profiles.body + JSON.stringify(status)).not.toContain("hidden-namespace");
  });

  it("shows the tool for file edits with its policy in each profile, or which tools the server lacks for it", async () => {
    const server = await startMcp();
    const yaml = configFor(server.url)
      .replace("bearerToken: ${MCP_TOKEN}", "bearerToken: ${MCP_TOKEN}, fileEdits: { read: pods_list, write: pods_exec }")
      .replace("mcpServers: { kubernetes: }", 'mcpServers: { kubernetes: { fileEdits: [{ when: { branch: "bot/*" }, policy: ask }] } }');
    const edits = { name: "edit_file_kubernetes", read: "pods_list", write: "pods_exec", missing: [], policies: { sre: "deny", trusting: [{ when: { branch: "bot/*" }, policy: "ask" }] } };

    expect(await settledStatus(buildTestApp(yaml, ENV).app, "kubernetes")).toMatchObject({ fileEdits: edits });
    expect(await settledStatus(buildTestApp(yaml.replace("write: pods_exec", "write: nope"), ENV).app, "kubernetes")).toMatchObject({ fileEdits: { missing: ["nope"] } });
  });

  it("says which tools were left out because of a credential in a name", async () => {
    const server = await startMcp({ tools: [{ name: "exec_mcp-secret-value-1", inputSchema: { type: "object" } }] });
    const { app } = buildTestApp(configFor(server.url), { ...ENV, MCP_TOKEN: "mcp-secret-value-1" });
    expect(await settledStatus(app, "kubernetes")).toEqual({ status: "reachable", tools: [], omittedTools: [{ name: "exec_${MCP_TOKEN}", reason: "name" }] });
  });

  it("answers at once while servers hang, and then shows why they are unreachable", async () => {
    const server = await startMcp();
    const hanging = await startMcp({ hang: true });
    const { app } = buildTestApp(configFor(server.url, hanging.url), ENV, 500);

    expect((await app.inject("/api/mcp-servers/broken/status")).json()).toEqual({ status: "checking" });
    expect((await settledStatus(app, "kubernetes")).status).toBe("reachable");
    expect((await app.inject("/api/mcp-servers/broken/status")).json()).toEqual({ status: "checking" });
    expect(await settledStatus(app, "broken")).toEqual({ status: "unreachable", error: "the server did not answer within 0.5s" });
  });

  it("checks a server again on request", async () => {
    const server = await startMcp();
    const { app } = buildTestApp(configFor(server.url), ENV);
    await settledStatus(app, "kubernetes");
    await server.stop();

    expect((await app.inject("/api/mcp-servers/kubernetes/status")).json<McpServerStatus>().status).toBe("reachable");
    expect((await app.inject({ method: "POST", url: "/api/mcp-servers/kubernetes/status" })).json()).toEqual({ status: "checking" });
    expect((await settledStatus(app, "kubernetes")).status).toBe("unreachable");
  });

  it("answers 404 for a server that isn't configured", async () => {
    expect((await buildTestApp(null).app.inject("/api/mcp-servers/x/status")).statusCode).toBe(404);
    expect((await buildTestApp(configFor("http://a/mcp"), ENV).app.inject("/api/mcp-servers/x/status")).statusCode).toBe(404);
  });

  it("never returns or logs a secret, even when a server echoes it", async () => {
    const server = await startMcp({ accept: () => false, rejection: (headers) => `bad token ${headers.authorization}` });
    const { app, logs } = buildTestApp(configFor(server.url), ENV);

    const bodies = [
      (await app.inject("/api/profiles")).body,
      JSON.stringify(await settledStatus(app, "kubernetes")),
      JSON.stringify(await settledStatus(app, "broken")),
    ];

    expect(server.requests[0]!.headers.authorization).toBe("Bearer mcp-secret");
    expect(logs()).toContain("MCP server kubernetes is unreachable");
    for (const text of [...bodies, logs()]) {
      for (const secret of ["llm-secret", "mcp-secret", "inline-secret"]) expect(text).not.toContain(secret);
    }
  });
});
