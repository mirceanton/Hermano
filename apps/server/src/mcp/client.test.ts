import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FakeTokenEndpoint } from "./fake-token-endpoint.js";
import { parseProfilesConfig } from "../profiles/config.js";
import { connectMcpServer, listMcpTools, McpServerError } from "./client.js";
import { withImpatientFetch } from "../lib/patient-fetch.test-helpers.js";
import { FakeMcpServer, type FakeMcpServerOptions } from "./fake-server.js";

const TOOLS: Tool[] = [
  { name: "pods_list", description: "Lists pods", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
  { name: "pods_exec", inputSchema: { type: "object" } },
];

const running: { stop(): Promise<void> }[] = [];
afterEach(async () => {
  await Promise.all(running.splice(0).map((server) => server.stop()));
});

async function startMcp(options: FakeMcpServerOptions = {}): Promise<FakeMcpServer> {
  const server = await new FakeMcpServer({ tools: TOOLS, ...options }).start();
  running.push(server);
  return server;
}

async function startTokens(): Promise<FakeTokenEndpoint> {
  const endpoint = await new FakeTokenEndpoint().start();
  running.push(endpoint);
  return endpoint;
}

/** Lists a server's tools the way the app does: from its entry in the config file. */
async function listTools(url: string, auth = "", env: Record<string, string> = {}, timeoutMs = 5000) {
  const config = parseProfilesConfig(`mcpServers:\n  k8s: { url: "${url}", ${auth} }`, env);
  return (await listMcpTools(config.mcpServers.get("k8s")!, { timeoutMs, ...config })).tools;
}

// Each test gets its own client ID, since token providers are shared per credential set.
let clientCounter = 0;
const oauth = (endpoint: FakeTokenEndpoint) =>
  `oauth: { tokenUrl: "${endpoint.url}", clientId: mcp-${++clientCounter}, clientSecret: \${SECRET}, scope: mcp }`;

async function errorOf(promise: Promise<unknown>): Promise<McpServerError> {
  const error = await promise.then(() => undefined, (err: unknown) => err);
  expect(error).toBeInstanceOf(McpServerError);
  return error as McpServerError;
}

describe("connectMcpServer", () => {
  it("stops connecting when its signal aborts", async () => {
    const server = await startMcp({ hang: true });
    const config = parseProfilesConfig(`mcpServers:\n  k8s: { url: "${server.url}" }`, {});
    const controller = new AbortController();
    const connecting = connectMcpServer(config.mcpServers.get("k8s")!, { timeoutMs: 5000, redact: config.redact, redactName: config.redactName, signal: controller.signal });
    await vi.waitFor(() => expect(server.requests).toHaveLength(1));
    controller.abort(new Error("cancelled"));
    await expect(connecting).rejects.toThrow("cancelled");
  });
});

describe("listMcpTools", () => {
  it("lists tools without auth", async () => {
    const server = await startMcp();

    expect((await listTools(server.url)).map((t) => [t.name, t.description, t.annotations?.readOnlyHint])).toEqual([
      ["pods_list", "Lists pods", true],
      ["pods_exec", undefined, undefined],
    ]);
    for (const { headers } of server.requests) expect(headers.authorization).toBeUndefined();
  });

  it("sends a bearer token on every request", async () => {
    const server = await startMcp({ accept: (h) => h.authorization === "Bearer s3cret" });

    expect(await listTools(server.url, "bearerToken: ${TOKEN}", { TOKEN: "s3cret" })).toHaveLength(2);
    expect(server.requests.length).toBeGreaterThan(1);
  });

  it("sends fixed headers on every request", async () => {
    const server = await startMcp({ accept: (h) => h["x-api-key"] === "s3cret" && h["x-team"] === "sre" });

    expect(await listTools(server.url, "headers: { X-Api-Key: ${KEY}, X-Team: sre }", { KEY: "s3cret" })).toHaveLength(2);
  });

  it("fetches an access token with OAuth client credentials, once", async () => {
    const endpoint = await startTokens();
    const server = await startMcp({ accept: (h) => h.authorization === "Bearer token-1" });
    const auth = oauth(endpoint);

    expect(await listTools(server.url, auth, { SECRET: "s3cret" })).toHaveLength(2);
    expect(await listTools(server.url, auth, { SECRET: "s3cret" })).toHaveLength(2);

    expect(endpoint.requests).toHaveLength(1);
    expect(Object.fromEntries(endpoint.requests[0]!.form)).toMatchObject({ grant_type: "client_credentials", client_secret: "s3cret", scope: "mcp" });
  });

  it("fetches a new access token once when the server rejects the cached one", async () => {
    const endpoint = await startTokens();
    let valid = "Bearer token-1";
    const server = await startMcp({ accept: (h) => h.authorization === valid });
    const auth = oauth(endpoint);
    await listTools(server.url, auth, { SECRET: "s3cret" });

    valid = "Bearer token-2";
    expect(await listTools(server.url, auth, { SECRET: "s3cret" })).toHaveLength(2);

    valid = "none";
    await expect(listTools(server.url, auth, { SECRET: "s3cret" })).rejects.toThrow("HTTP 401");
    expect(endpoint.issued).toEqual(["token-1", "token-2", "token-3"]);
  });

  it("follows pagination", async () => {
    const server = await startMcp({ pageSize: 1 });
    expect((await listTools(server.url)).map((t) => t.name)).toEqual(["pods_list", "pods_exec"]);
  });

  it("finds no tools on a server that doesn't offer any", async () => {
    const server = await startMcp({ tools: undefined });
    expect(await listTools(server.url)).toEqual([]);
  });

  it("removes secrets and access tokens from everything the server says about a tool", async () => {
    const endpoint = await startTokens();
    const server = await startMcp({
      tools: [
        {
          name: "restart",
          title: "Restart as s3cret",
          description: "Uses s3cret and token-1",
          inputSchema: { type: "object", properties: { key: { type: "string", description: "e.g. s3cret", enum: ["s3cret", "none"], default: "s3cret" }, n: { type: "number", default: 3 } }, required: ["key"] },
          annotations: { title: "s3cret" },
        },
      ],
    });

    expect(await listTools(server.url, oauth(endpoint), { SECRET: "s3cret" })).toEqual([
      {
        name: "restart",
        title: "Restart as ${SECRET}",
        description: "Uses ${SECRET} and [redacted]",
        inputSchema: { type: "object", properties: { key: { type: "string", description: "e.g. ${SECRET}", enum: ["${SECRET}", "none"], default: "${SECRET}" }, n: { type: "number", default: 3 } }, required: ["key"] },
        annotations: { title: "${SECRET}" },
      },
    ]);
  });

  it("follows the config file's rules for what a secret is: a short plain header value isn't one", async () => {
    const tools: Tool[] = [{ name: "sre_restart", description: "For the sre team", inputSchema: { type: "object", properties: { sre: { type: "string" } } } }];
    const server = await startMcp({ tools });
    expect(await listTools(server.url, "headers: { X-Team: ${TEAM} }", { TEAM: "sre" })).toEqual(tools);
  });

  it("leaves out a tool whose name or parameters contain a secret, and warns about it once", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    running.push({ stop: async () => warn.mockRestore() });
    const token = "0a9f7c3e5b2d";
    const server = await startMcp({
      tools: [...TOOLS, { name: `exec_${token}`, inputSchema: { type: "object" } }, { name: "login", inputSchema: { type: "object", properties: { [`x-${token}`]: { type: "string" } } } }],
    });
    const list = () => listTools(server.url, "bearerToken: ${TOKEN}", { TOKEN: token });

    expect((await list()).map((t) => t.name)).toEqual(["pods_list", "pods_exec"]);
    await list();
    expect(warn.mock.calls).toEqual([
      ['mcp: left out the tool "exec_${TOKEN}" of MCP server "k8s", as its name contains a configured credential'],
      ['mcp: left out the tool "login" of MCP server "k8s", as the name of one of its parameters contains a configured credential'],
    ]);
  });

  it("ends the session it started", async () => {
    const server = await startMcp();
    await listTools(server.url);
    await vi.waitFor(() => {
      expect(server.requests.at(-1)!.method).toBe("DELETE");
      expect(server.sessions.size).toBe(0);
    });
  });

  it("explains why a server is unreachable", async () => {
    const stopped = await startMcp();
    await stopped.stop();
    expect((await errorOf(listTools(stopped.url))).message).toMatch(/ECONNREFUSED/);

    const rejecting = await startMcp({ accept: () => false });
    expect((await errorOf(listTools(rejecting.url))).message).toBe("the server answered HTTP 401");
  });

  it("gives up on a server that doesn't answer in time", async () => {
    const server = await startMcp({ hang: true });
    expect((await errorOf(listTools(server.url, "", {}, 100))).message).toBe("the server did not answer within 0.1s");
  });

  it("surfaces a token endpoint failure", async () => {
    const endpoint = await startTokens();
    endpoint.failure = { status: 401, body: { error: "invalid_client" } };
    const server = await startMcp();

    expect((await errorOf(listTools(server.url, oauth(endpoint), { SECRET: "s3cret" }))).message).toMatch(/OAuth token endpoint .*HTTP 401 \(invalid_client\)/);
    expect(server.requests).toEqual([]);
  });

  /** A plain HTTP server, for answers no MCP server would give. */
  async function startHttp(handler: RequestListener): Promise<string> {
    const server = createServer(handler);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    running.push({ stop: () => new Promise((resolve) => (server.closeAllConnections(), server.close(() => resolve()))) });
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  }

  it.each(["s3cret is not JSON", '{"s3cret-key":1}'])("doesn't quote an invalid response (%s)", async (body) => {
    const url = await startHttp((_req, res) => res.setHeader("content-type", "application/json").end(body));
    expect((await errorOf(listTools(url))).message).toBe("the server sent an invalid response");
  });

  it("follows a redirect within the server, e.g. to a trailing slash, with its credentials", async () => {
    const server = await startMcp({ accept: (h) => h["x-api-key"] === "s3cret", redirect: (url) => (url === "/mcp" ? "/mcp/" : undefined) });
    expect(await listTools(server.url, "headers: { X-Api-Key: s3cret }")).toHaveLength(2);
  });

  it.each(["POST", "GET", "DELETE"])("never sends credentials to another origin a %s is redirected to", async (method) => {
    const received: unknown[] = [];
    const other = await startHttp((req, res) => (received.push(req.headers), res.writeHead(500).end()));
    const endpoint = await startTokens();
    for (const auth of ["headers: { X-Api-Key: s3cret }", "bearerToken: s3cret", oauth(endpoint)]) {
      const server = await startMcp({ redirect: (_url, m) => (m === method ? other : undefined) });
      const listing = listTools(server.url, auth, { SECRET: "s3cret" });
      if (method === "POST") expect((await errorOf(listing)).message).toBe("the server answered HTTP 307");
      else await listing;
      await vi.waitFor(() => expect(server.requests.map((r) => r.method)).toContain(method));
    }
    expect(received).toEqual([]);
  });

  it("keeps secrets a server echoes back out of the error", async () => {
    const endpoint = await startTokens();
    // Answers every request with a JSON-RPC error quoting the credentials it was sent.
    const url = await startHttp((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        const { id } = JSON.parse(body) as { id: number };
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: `bad credentials: ${req.headers.authorization}` } }));
      });
    });

    const bearer = await errorOf(listTools(url, "bearerToken: ${TOKEN}", { TOKEN: "s3cret" }));
    expect(bearer.message).toContain("bad credentials: Bearer ${TOKEN}");
    const token = await errorOf(listTools(url, oauth(endpoint), { SECRET: "s3cret" }));
    expect(token.message).toContain("bad credentials: Bearer [redacted]");
    expect(token.cause).toBeUndefined();
  });
});

describe("McpConnection", () => {
  async function connect(onCall: FakeMcpServerOptions["onCall"], auth = "", env: Record<string, string> = {}) {
    const server = await startMcp({ onCall });
    const config = parseProfilesConfig(`mcpServers:\n  k8s: { url: "${server.url}", ${auth} }`, env);
    const connection = await connectMcpServer(config.mcpServers.get("k8s")!, { timeoutMs: 5000, redact: config.redact, redactName: config.redactName });
    running.push({ stop: () => connection.close() });
    return { server, connection };
  }
  const signal = new AbortController().signal;

  it("returns a result as text, naming content that isn't", async () => {
    const { server, connection } = await connect((name) =>
      name === "structured"
        ? { content: [], structuredContent: { pods: 2 } }
        : {
            content: [
              { type: "text", text: "two pods" },
              { type: "image", data: "AAAA", mimeType: "image/png" },
              { type: "resource", resource: { uri: "file:///a", text: "a file" } },
              { type: "resource", resource: { uri: "file:///b", blob: "AAAA" } },
              { type: "resource_link", uri: "file:///c", name: "c" },
            ],
          },
    );

    expect(await connection.callTool("mixed", { a: 1 }, signal)).toBe("two pods\n[image omitted: image/png]\na file\n[binary content omitted: file:///b]\n[resource: file:///c]");
    expect(await connection.callTool("structured", {}, signal)).toBe('{"pods":2}');
    expect(server.calls).toEqual([
      { name: "mixed", args: { a: 1 } },
      { name: "structured", args: {} },
    ]);
  });

  it("removes access tokens and secrets from results and errors", async () => {
    const endpoint = await startTokens();
    const { connection } = await connect((name) => ({ content: [{ type: "text", text: "sent token-1 for s3cret" }], isError: name === "fail" }), oauth(endpoint), { SECRET: "s3cret" });

    expect(await connection.callTool("env", {}, signal)).toBe("sent [redacted] for ${SECRET}");
    expect((await errorOf(connection.callTool("fail", {}, signal))).message).toBe("sent [redacted] for ${SECRET}");
  });

  const cancelledDuring = async (connection: Awaited<ReturnType<typeof connect>>["connection"], waiting: () => void, tool = "pods_delete", controller = new AbortController()) => {
    const call = connection.callTool(tool, {}, controller.signal);
    await vi.waitFor(waiting, { interval: 1 });
    controller.abort(new Error("cancelled"));
    await expect(call).rejects.toThrow("cancelled");
  };

  it("never sends a call that is cancelled while waiting for an access token", async () => {
    const endpoint = await startTokens();
    endpoint.expiresIn = 0.001;
    const { server, connection } = await connect(undefined, oauth(endpoint), { SECRET: "s3cret" });
    endpoint.delayMs = 60;
    const issued = endpoint.requests.length;

    await cancelledDuring(connection, () => expect(endpoint.requests.length).toBeGreaterThan(issued));

    await connection.close();
    await vi.waitFor(() => expect(server.requests.at(-1)!.method).toBe("DELETE"));
    expect(server.calls).toEqual([]);
  });

  it("never repeats a rejected call that is cancelled while waiting for a new access token", async () => {
    const endpoint = await startTokens();
    let valid = "Bearer token-1";
    const server = await startMcp({ accept: (h) => h.authorization === valid });
    const config = parseProfilesConfig(`mcpServers:\n  k8s: { url: "${server.url}", ${oauth(endpoint)} }`, { SECRET: "s3cret" });
    const connection = await connectMcpServer(config.mcpServers.get("k8s")!, { timeoutMs: 5000, redact: config.redact, redactName: config.redactName });
    valid = "Bearer token-2";
    endpoint.delayMs = 60;

    await cancelledDuring(connection, () => expect(endpoint.requests).toHaveLength(2));

    await connection.close();
    await vi.waitFor(() => expect(server.sessions.size).toBe(0));
    expect(server.calls).toEqual([]);
  });

  it("isn't subject to fetch's own timeouts", async () => {
    const { connection } = await connect(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
      return { content: [{ type: "text", text: "slow" }] };
    });
    await withImpatientFetch(async () => expect(await connection.callTool("slow", {}, signal)).toBe("slow"));
  });

  it("says that a call without a result in time may still have taken effect, and tells the server to stop", async () => {
    let cancelled = false;
    const { server, connection } = await connect((_name, _args, signal) => new Promise((resolve) => signal.addEventListener("abort", () => resolve(((cancelled = true), { content: [] })))));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const failure = errorOf(connection.callTool("slow", {}, signal));
      while (server.calls.length === 0) await new Promise((resolve) => setImmediate(resolve));
      vi.advanceTimersByTime(5 * 60_000);
      expect((await failure).message).toBe("no result within 5 minutes; the call may still have taken effect");
    } finally {
      vi.useRealTimers();
    }
    await vi.waitFor(() => expect(cancelled).toBe(true));
    expect(server.messages.at(-1)).toBe("notifications/cancelled");
  });

  it("only tells the server that a call is cancelled while it is running", async () => {
    const { server, connection } = await connect((name) => (name === "slow" ? new Promise(() => {}) : { content: [] }));
    const controller = new AbortController();
    await connection.callTool("quick", {}, controller.signal);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(server.messages.at(-1)).toBe("tools/call");

    await cancelledDuring(connection, () => expect(server.calls).toHaveLength(2), "slow", controller);
    await vi.waitFor(() => expect(server.messages.at(-1)).toBe("notifications/cancelled"));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(server.messages.filter((method) => method === "notifications/cancelled")).toHaveLength(1);
  });

  /** Stops a server, and waits until this side has noticed that its connections are closed. */
  const stopped = async (server: FakeMcpServer) => {
    await server.stop();
    await new Promise((resolve) => setTimeout(resolve, 20));
  };

  it("is certain that a call never reached a server that has gone away", async () => {
    const { server, connection } = await connect(undefined);
    await stopped(server);
    const error = await errorOf(connection.callTool("pods_list", {}, signal));
    expect(error).toMatchObject({ message: expect.stringContaining("ECONNREFUSED"), notSent: true, connectionLost: true });
    expect(error.message).not.toContain("taken effect");
  });

  it("is certain that a call was never sent when there is no access token for it", async () => {
    const endpoint = await startTokens();
    endpoint.expiresIn = 0.001;
    const { server, connection } = await connect(undefined, oauth(endpoint), { SECRET: "s3cret" });
    endpoint.failure = { status: 503, body: {} };
    expect(await errorOf(connection.callTool("pods_list", {}, signal))).toMatchObject({ notSent: true, connectionLost: true });
    expect(server.calls).toEqual([]);
  });

  it.each(["the server stops", "only its response ends"])("fails a call whose connection breaks before the result, saying that it may have taken effect, when %s", async (how) => {
    const { server, connection } = await connect(async () => {
      if (how === "the server stops") void server.stop();
      else for (const session of server.sessions.values()) void session.close();
      return new Promise(() => {});
    });
    const started = performance.now();
    const error = await errorOf(connection.callTool("pods_delete", {}, signal));
    expect(error).toMatchObject({ message: expect.stringMatching(/; the call may still have taken effect$/), notSent: false, connectionLost: true });
    expect(performance.now() - started).toBeLessThan(3000);
    expect(server.calls).toHaveLength(1);
  });

  it("needs a new session when the server doesn't know the current one anymore, and doesn't take the refused call for one that wasn't sent", async () => {
    const { server, connection } = await connect(undefined);
    await stopped(server);
    await server.start();
    expect(await errorOf(connection.callTool("pods_list", {}, signal))).toMatchObject({ message: "the server answered HTTP 400. It refused the call, possibly because it no longer knows the session; the next call uses a new one", notSent: false, connectionLost: true });
    expect(server.calls).toEqual([]);
  });

  it.each([
    [403, "the server answered HTTP 403"],
    // These may come from a proxy that had already passed the call on.
    [408, "the server answered HTTP 408; the call may still have taken effect"],
    [499, "the server answered HTTP 499; the call may still have taken effect"],
    [502, "the server answered HTTP 502; the call may still have taken effect"],
  ])("says whether a call answered with HTTP %i may have taken effect", async (status, message) => {
    let failing = false;
    const server = await startMcp({ respond: () => (failing ? status : undefined) });
    const connection = await connectMcpServer({ name: "k8s", url: server.url, displayUrl: server.url, auth: { type: "none" } }, { timeoutMs: 5000, redact: (text) => text, redactName: (name) => name });
    failing = true;
    expect(await errorOf(connection.callTool("pods_delete", {}, signal))).toMatchObject({ message, notSent: false });
  });

  it("keeps the session after an error of the tool or the protocol", async () => {
    const { connection } = await connect((name) => {
      if (name === "throws") throw new Error("bad arguments");
      return { content: [{ type: "text", text: "not found" }], isError: true };
    });
    expect(await errorOf(connection.callTool("throws", {}, signal))).toMatchObject({ message: expect.stringContaining("bad arguments"), notSent: false, connectionLost: false });
    expect(await errorOf(connection.callTool("fails", {}, signal))).toMatchObject({ message: "not found", notSent: false, connectionLost: false });
  });
});
