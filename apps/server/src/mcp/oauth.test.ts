import { afterEach, describe, expect, it } from "vitest";
import { FakeTokenEndpoint } from "./fake-token-endpoint.js";
import { OAuthTokenError, OAuthTokenProvider } from "./oauth.js";

const SECRET = "very-secret-value";
const tokens: FakeTokenEndpoint[] = [];

async function startTokens(): Promise<FakeTokenEndpoint> {
  const t = await new FakeTokenEndpoint().start();
  tokens.push(t);
  return t;
}
// Each test gets its own credentials, since token providers are shared per credential set.
let clientCounter = 0;
function credentials(endpoint: FakeTokenEndpoint, extra: { scope?: string; audience?: string } = {}) {
  return { tokenUrl: endpoint.url, clientId: `hermano-${++clientCounter}`, clientSecret: SECRET, ...extra };
}

afterEach(async () => {
  await Promise.all(tokens.splice(0).map((t) => t.stop()));
});

describe("OAuthTokenProvider", () => {
  it("posts the client credentials as a form and returns the access token", async () => {
    const endpoint = await startTokens();
    const provider = new OAuthTokenProvider({ ...credentials(endpoint), scope: "mcp", audience: "tools" });

    await expect(provider.getToken()).resolves.toBe("token-1");

    const { form, headers } = endpoint.requests[0]!;
    expect(headers["content-type"]).toBe("application/x-www-form-urlencoded");
    expect(Object.fromEntries(form)).toMatchObject({ grant_type: "client_credentials", client_secret: SECRET, scope: "mcp", audience: "tools" });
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

  it("only invalidates the token the server actually rejected", async () => {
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
