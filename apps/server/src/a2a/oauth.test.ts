import { afterEach, describe, expect, it } from "vitest";
import { A2aClient } from "./client.js";
import { FakeTokenEndpoint } from "./fake-token-endpoint.js";
import { FakeA2aServer, type FakeA2aServerOptions } from "./fake-server.js";
import { OAuthTokenError, OAuthTokenProvider } from "./oauth.js";

const SECRET = "very-secret-value";
const tokens: FakeTokenEndpoint[] = [];
const agents: FakeA2aServer[] = [];

async function startTokens(): Promise<FakeTokenEndpoint> {
  const t = await new FakeTokenEndpoint().start();
  tokens.push(t);
  return t;
}
async function startAgent(options?: FakeA2aServerOptions): Promise<FakeA2aServer> {
  const a = await new FakeA2aServer(options).start();
  agents.push(a);
  return a;
}
// Each test gets its own credentials, since token providers are shared per credential set.
let clientCounter = 0;
function credentials(endpoint: FakeTokenEndpoint, extra: { scope?: string; audience?: string } = {}) {
  return { tokenUrl: endpoint.url, clientId: `hermano-${++clientCounter}`, clientSecret: SECRET, ...extra };
}

afterEach(async () => {
  await Promise.all([...tokens.splice(0).map((t) => t.stop()), ...agents.splice(0).map((a) => a.stop())]);
});

describe("OAuthTokenProvider", () => {
  it("posts the client credentials as a form and returns the access token", async () => {
    const endpoint = await startTokens();
    const provider = new OAuthTokenProvider({ ...credentials(endpoint), scope: "a2a", audience: "agents" });

    await expect(provider.getToken()).resolves.toBe("token-1");

    const { form, headers } = endpoint.requests[0]!;
    expect(headers["content-type"]).toBe("application/x-www-form-urlencoded");
    expect(Object.fromEntries(form)).toMatchObject({ grant_type: "client_credentials", client_secret: SECRET, scope: "a2a", audience: "agents" });
  });

  it("omits scope and audience when unset", async () => {
    const endpoint = await startTokens();
    await new OAuthTokenProvider(credentials(endpoint)).getToken();
    expect([...endpoint.requests[0]!.form.keys()].sort()).toEqual(["client_id", "client_secret", "grant_type"]);
  });

  it("caches the token until shortly before it expires, then fetches a new one", async () => {
    const endpoint = await startTokens();
    endpoint.expiresIn = 300;
    let now = 1_000_000;
    const provider = new OAuthTokenProvider(credentials(endpoint), () => now);

    expect(await provider.getToken()).toBe("token-1");
    now += 200_000;
    expect(await provider.getToken()).toBe("token-1");
    expect(endpoint.requests).toHaveLength(1);

    now += 41_000; // 241s of 300s: inside the 60s refresh margin
    expect(await provider.getToken()).toBe("token-2");
    expect(endpoint.requests).toHaveLength(2);
  });

  it("shares one request between concurrent callers", async () => {
    const endpoint = await startTokens();
    endpoint.delayMs = 50;
    const provider = new OAuthTokenProvider(credentials(endpoint));

    const results = await Promise.all(Array.from({ length: 10 }, () => provider.getToken()));

    expect(new Set(results)).toEqual(new Set(["token-1"]));
    expect(endpoint.requests).toHaveLength(1);
  });

  it("only invalidates the token the agent actually rejected", async () => {
    const endpoint = await startTokens();
    const provider = new OAuthTokenProvider(credentials(endpoint));
    await provider.getToken();
    provider.invalidate("some-older-token");
    expect(await provider.getToken()).toBe("token-1");
    provider.invalidate("token-1");
    expect(await provider.getToken()).toBe("token-2");
  });

  it("reports a rejected request with the OAuth error, without the secret", async () => {
    const endpoint = await startTokens();
    endpoint.failure = { status: 401, body: { error: "invalid_client", error_description: "Invalid client or Invalid client credentials" } };
    const error = await new OAuthTokenProvider(credentials(endpoint)).getToken().catch((e: unknown) => e);

    expect(error).toBeInstanceOf(OAuthTokenError);
    expect((error as Error).message).toContain("HTTP 401");
    expect((error as Error).message).toContain("invalid_client");
    expect((error as Error).message).not.toContain(SECRET);
  });

  it("fails clearly on a response without an access token, and on an unreachable endpoint", async () => {
    const endpoint = await startTokens();
    endpoint.failure = { status: 200, body: { token_type: "Bearer" } };
    await expect(new OAuthTokenProvider(credentials(endpoint)).getToken()).rejects.toThrow(/returned no access_token/);

    await endpoint.stop();
    await expect(new OAuthTokenProvider(credentials(endpoint)).getToken()).rejects.toThrow(/request failed/);
  });

  it("retries after a failure instead of caching it", async () => {
    const endpoint = await startTokens();
    endpoint.failure = { status: 503, body: {} };
    const provider = new OAuthTokenProvider(credentials(endpoint));
    await expect(provider.getToken()).rejects.toThrow(/HTTP 503/);
    endpoint.failure = undefined;
    await expect(provider.getToken()).resolves.toBe("token-1");
  });
});

describe("A2aClient with OAuth client credentials", () => {
  /** An agent that accepts exactly the tokens the endpoint has issued and not since revoked. */
  async function startGatedAgent(endpoint: FakeTokenEndpoint, revoked: Set<string>): Promise<FakeA2aServer> {
    return startAgent({ acceptToken: (token) => token != null && endpoint.issued.includes(token) && !revoked.has(token) });
  }

  it("sends the fetched token as a bearer token on every call, fetching it only once", async () => {
    const endpoint = await startTokens();
    const agent = await startGatedAgent(endpoint, new Set());
    const client = new A2aClient({ agentCardUrl: agent.agentCardUrl, oauth: credentials(endpoint) });

    const sent = await client.sendMessage("hi", 2000);
    await client.getTask(sent.taskId);
    await client.getTask(sent.taskId);

    expect(agent.calls.map((c) => c.method)).toEqual(["SendMessage", "GetTask", "GetTask"]);
    for (const call of agent.calls) expect(call.headers["authorization"]).toBe("Bearer token-1");
    expect(endpoint.requests).toHaveLength(1);
  });

  it("shares the cached token between clients built for the same credentials", async () => {
    const endpoint = await startTokens();
    const agent = await startGatedAgent(endpoint, new Set());
    const config = { agentCardUrl: agent.agentCardUrl, oauth: credentials(endpoint) };

    await new A2aClient(config).sendMessage("one", 2000);
    await new A2aClient(config).sendMessage("two", 2000);

    expect(endpoint.requests).toHaveLength(1);
  });

  it("fetches one token for concurrent calls", async () => {
    const endpoint = await startTokens();
    endpoint.delayMs = 50;
    const agent = await startGatedAgent(endpoint, new Set());
    const client = new A2aClient({ agentCardUrl: agent.agentCardUrl, oauth: credentials(endpoint) });

    await Promise.all([client.sendMessage("a", 2000), client.sendMessage("b", 2000), client.sendMessage("c", 2000)]);

    expect(endpoint.requests).toHaveLength(1);
  });

  it("on a 401 fetches a new token and retries once", async () => {
    const endpoint = await startTokens();
    const revoked = new Set<string>();
    const agent = await startGatedAgent(endpoint, revoked);
    const client = new A2aClient({ agentCardUrl: agent.agentCardUrl, oauth: credentials(endpoint) });
    const { taskId } = await client.sendMessage("hi", 2000);

    revoked.add("token-1");
    await expect(client.getTask(taskId)).resolves.toMatchObject({ taskId });

    expect(endpoint.issued).toEqual(["token-1", "token-2"]);
    expect(agent.calls.at(-1)!.headers["authorization"]).toBe("Bearer token-2");
  });

  it("gives up after one retry when the agent keeps rejecting the token", async () => {
    const endpoint = await startTokens();
    const agent = await startAgent({ acceptToken: () => false });
    const client = new A2aClient({ agentCardUrl: agent.agentCardUrl, oauth: credentials(endpoint) });

    await expect(client.sendMessage("hi", 2000)).rejects.toThrow();

    expect(endpoint.requests).toHaveLength(2);
  });

  it("surfaces a token endpoint failure without the secret", async () => {
    const endpoint = await startTokens();
    endpoint.failure = { status: 401, body: { error: "unauthorized_client" } };
    const agent = await startGatedAgent(endpoint, new Set());
    const client = new A2aClient({ agentCardUrl: agent.agentCardUrl, oauth: credentials(endpoint) });

    const error = await client.sendMessage("hi", 2000).catch((e: unknown) => e);

    expect(String((error as Error).message)).toMatch(/OAuth token endpoint .* HTTP 401 \(unauthorized_client\)/);
    expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).not.toContain(SECRET);
    expect(agent.calls).toEqual([]);
  });

  it("doesn't send the token to an interface advertised on another origin", async () => {
    const endpoint = await startTokens();
    const other = await startAgent();
    const gated = await startAgent({
      acceptToken: (token) => token != null && endpoint.issued.includes(token),
      interfaceUrl: `${other.agentCardUrl.replace("/.well-known/agent-card.json", "")}/a2a`,
    });
    const client = new A2aClient({ agentCardUrl: gated.agentCardUrl, oauth: credentials(endpoint) });

    await expect(client.sendMessage("hi", 2000)).resolves.toMatchObject({ taskId: expect.any(String) });

    expect(gated.calls).toEqual([]);
    expect(other.calls.length).toBeGreaterThan(0);
    for (const call of other.calls) expect(call.headers["authorization"]).toBeUndefined();
  });
});
