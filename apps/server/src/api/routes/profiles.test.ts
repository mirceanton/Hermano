import { Writable } from "node:stream";
import type { McpServerStatus, ProfilesResponse } from "@hermano/shared";
import Fastify from "fastify";
import { afterEach, describe, expect, it } from "vitest";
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
  const app = Fastify({ logger: { level: "trace", stream } });
  registerProfileRoutes(app, { profiles: yaml === null ? null : parseProfilesConfig(yaml, env) }, timeoutMs);
  return { app, logs: () => logs };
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

    expect((await app.inject("/api/mcp-servers/kubernetes/status")).json<McpServerStatus>()).toEqual({
      status: "reachable",
      tools: [
        { name: "pods_list", description: "Lists pods", readOnly: true, policies: { sre: "allow", trusting: "allow" } },
        { name: "pods_exec", description: "", readOnly: false, policies: { sre: "deny", trusting: "allow" } },
        { name: "constructor", description: "", readOnly: false, policies: { sre: "ask", trusting: "allow" } },
      ],
    });
  });

  it("shows why a server is unreachable, while the others still answer", async () => {
    const server = await startMcp();
    const hanging = await startMcp({ hang: true });
    const { app } = buildTestApp(configFor(server.url, hanging.url), ENV, 200);

    const answered: string[] = [];
    const [broken, ok] = await Promise.all(
      ["broken", "kubernetes"].map(async (name) => {
        const status = (await app.inject(`/api/mcp-servers/${name}/status`)).json<McpServerStatus>();
        answered.push(name);
        return status;
      }),
    );

    expect(broken).toEqual({ status: "unreachable", error: "the server did not answer within 0.2s" });
    expect(ok!.status).toBe("reachable");
    expect(answered).toEqual(["kubernetes", "broken"]);
  });

  it("answers 404 for a server that isn't configured", async () => {
    expect((await buildTestApp(null).app.inject("/api/mcp-servers/x/status")).statusCode).toBe(404);
    expect((await buildTestApp(configFor("http://a/mcp"), ENV).app.inject("/api/mcp-servers/x/status")).statusCode).toBe(404);
  });

  it("never returns or logs a secret, even when a server echoes it", async () => {
    const server = await startMcp({ accept: () => false, rejection: (headers) => `bad token ${headers.authorization}` });
    const { app, logs } = buildTestApp(configFor(server.url), ENV);

    const bodies = await Promise.all(
      ["/api/profiles", "/api/mcp-servers/kubernetes/status", "/api/mcp-servers/broken/status"].map(async (url) => (await app.inject(url)).body),
    );

    expect(server.requests[0]!.headers.authorization).toBe("Bearer mcp-secret");
    expect(logs()).toContain("MCP server kubernetes is unreachable");
    for (const text of [...bodies, logs()]) {
      for (const secret of ["llm-secret", "mcp-secret", "inline-secret"]) expect(text).not.toContain(secret);
    }
  });
});
