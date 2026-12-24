import { describe, expect, it } from "vitest";
import { loadConfig } from "./config.js";

const BASE_ENV = {
  HERMANO_DATABASE_PATH: "/data/hermano.sqlite3",
};

describe("loadConfig", () => {
  it("applies defaults for optional settings", () => {
    const config = loadConfig(BASE_ENV);
    expect(config.port).toBe(8080);
    expect(config.webhookSharedSecret).toBeNull();
    expect(config.envAgent).toBeNull();
    expect(config.dispatch).toEqual({
      dispatchTimeoutMs: 30 * 60_000,
      awaitingInputTimeoutMs: 24 * 60 * 60_000,
      pollIntervalMs: 3_000,
    });
    expect(config.limits).toEqual({ maxTurns: 50, maxTokens: 1_000_000 });
    expect(config.pushover).toEqual({
      apiToken: undefined,
      userKey: undefined,
      notifyOnCompleted: false,
    });
    expect(config.alertmanager).toEqual({
      baseUrl: "",
      reconcileIntervalMs: 5 * 60_000,
    });
    expect(config.logLevel).toBe("info");
    expect(config.staticWebDir).toBeNull();
    expect(config.publicUrl).toBe(config.webBaseUrl);
    expect(config.envLocks).toEqual({
      dispatchTimeoutMs: false,
      awaitingInputTimeoutMs: false,
      pollIntervalMs: false,
      oidc: false,
      pushoverApiToken: false,
      pushoverUserKey: false,
      pushoverNotifyOnCompleted: false,
      publicUrl: false,
      mcpToken: false,
    });
    expect(config.mcpToken).toBeNull();
  });

  it("limits parallel runs to 3, and 1 per rule, by default", () => {
    expect(loadConfig(BASE_ENV).parallelRuns).toEqual({ global: 3, perRule: 1 });
    expect(loadConfig({ ...BASE_ENV, HERMANO_GLOBAL_MAX_PARALLEL_RUNS: "5", HERMANO_PER_RULE_MAX_PARALLEL_RUNS: "2" }).parallelRuns).toEqual({ global: 5, perRule: 2 });
  });

  it.each(["0", "-1", "1.5", "many", ""])("refuses %j as a limit", (value) => {
    expect(() => loadConfig({ ...BASE_ENV, HERMANO_MAX_TURNS: value })).toThrow("HERMANO_MAX_TURNS");
    expect(() => loadConfig({ ...BASE_ENV, HERMANO_MAX_TOKENS: value })).toThrow("HERMANO_MAX_TOKENS");
    expect(() => loadConfig({ ...BASE_ENV, HERMANO_GLOBAL_MAX_PARALLEL_RUNS: value })).toThrow("HERMANO_GLOBAL_MAX_PARALLEL_RUNS");
    expect(() => loadConfig({ ...BASE_ENV, HERMANO_PER_RULE_MAX_PARALLEL_RUNS: value })).toThrow("HERMANO_PER_RULE_MAX_PARALLEL_RUNS");
  });

  it("honors STATIC_WEB_DIR when set", () => {
    const config = loadConfig({ ...BASE_ENV, STATIC_WEB_DIR: "/app/web-dist" });
    expect(config.staticWebDir).toBe("/app/web-dist");
  });

  it("coerces and honors overrides", () => {
    const config = loadConfig({
      ...BASE_ENV,
      HERMANO_PORT: "5050",
      HERMANO_WEBHOOK_SHARED_SECRET: "shh",
      HERMANO_AGENT_URL: "http://agent.internal:8080/card.json",
      HERMANO_AGENT_TOKEN: "key123",
      HERMANO_MCP_TOKEN: "mcp-secret",
      HERMANO_DISPATCH_TIMEOUT_MS: "60000",
      HERMANO_AWAITING_INPUT_TIMEOUT_MS: "90000",
      HERMANO_POLL_INTERVAL_MS: "1000",
      HERMANO_MAX_TURNS: "7",
      HERMANO_MAX_TOKENS: "5000",
      HERMANO_PUSHOVER_API_TOKEN: "app-token",
      HERMANO_PUSHOVER_USER_KEY: "user-key",
      HERMANO_PUSHOVER_NOTIFY_ON_COMPLETED: "true",
      HERMANO_ALERTMANAGER_URL: "http://alertmanager.internal:9093",
      HERMANO_ALERTMANAGER_RECONCILE_INTERVAL_MS: "120000",
      HERMANO_PUBLIC_URL: "https://hermano.example.com",
      LOG_LEVEL: "debug",
    });
    expect(config.port).toBe(5050);
    expect(config.webhookSharedSecret).toBe("shh");
    expect(config.envAgent).toEqual({ cardUrl: "http://agent.internal:8080/card.json", token: "key123" });
    expect(config.dispatch).toEqual({
      dispatchTimeoutMs: 60_000,
      awaitingInputTimeoutMs: 90_000,
      pollIntervalMs: 1_000,
    });
    expect(config.limits).toEqual({ maxTurns: 7, maxTokens: 5000 });
    expect(config.pushover).toEqual({
      apiToken: "app-token",
      userKey: "user-key",
      notifyOnCompleted: true,
    });
    expect(config.alertmanager).toEqual({
      baseUrl: "http://alertmanager.internal:9093",
      reconcileIntervalMs: 120_000,
    });
    expect(config.logLevel).toBe("debug");
    expect(config.publicUrl).toBe("https://hermano.example.com");
    expect(config.envLocks).toEqual({
      dispatchTimeoutMs: true,
      awaitingInputTimeoutMs: true,
      pollIntervalMs: true,
      oidc: false,
      pushoverApiToken: true,
      pushoverUserKey: true,
      pushoverNotifyOnCompleted: true,
      publicUrl: true,
      mcpToken: true,
    });
    expect(config.mcpToken).toBe("mcp-secret");
  });

  it("derives webBaseUrl from the port", () => {
    const config = loadConfig({ ...BASE_ENV, HERMANO_PORT: "5050" });
    expect(config.webBaseUrl).toBe("http://127.0.0.1:5050");
  });

  it("falls back to webBaseUrl for publicUrl when HERMANO_PUBLIC_URL is unset", () => {
    const config = loadConfig({ ...BASE_ENV, HERMANO_PORT: "5050" });
    expect(config.publicUrl).toBe("http://127.0.0.1:5050");
  });

  it("honors HERMANO_PUBLIC_URL when set", () => {
    const config = loadConfig({ ...BASE_ENV, HERMANO_PUBLIC_URL: "https://hermano.example.com" });
    expect(config.publicUrl).toBe("https://hermano.example.com");
  });

  it("fails fast with a clear error when HERMANO_DATABASE_PATH is missing", () => {
    expect(() => loadConfig({})).toThrow(/HERMANO_DATABASE_PATH/);
  });

  it("defaults to single-user mode (oidc: null) when no OIDC_* vars are set", () => {
    const config = loadConfig(BASE_ENV);
    expect(config.oidc).toBeNull();
  });

  const SESSION_SECRET = "x".repeat(32);

  it("enables OIDC when all three required vars plus SESSION_SECRET are set", () => {
    const config = loadConfig({
      ...BASE_ENV,
      OIDC_ISSUER_URL: "https://auth.example.com",
      OIDC_CLIENT_ID: "hermano",
      OIDC_CLIENT_SECRET: "secret",
      SESSION_SECRET,
    });
    expect(config.oidc).toEqual({
      issuerUrl: "https://auth.example.com",
      clientId: "hermano",
      clientSecret: "secret",
      redirectUrl: `${config.webBaseUrl}/auth/callback`,
      requiredGroup: null,
      groupsClaim: "groups",
    });
    expect(config.envLocks.oidc).toBe(true);
  });

  it("reads OIDC_REQUIRED_GROUP and OIDC_GROUPS_CLAIM", () => {
    const config = loadConfig({
      ...BASE_ENV,
      OIDC_ISSUER_URL: "https://auth.example.com",
      OIDC_CLIENT_ID: "hermano",
      OIDC_CLIENT_SECRET: "secret",
      OIDC_REQUIRED_GROUP: "ai",
      OIDC_GROUPS_CLAIM: "roles",
      SESSION_SECRET,
    });
    expect(config.oidc?.requiredGroup).toBe("ai");
    expect(config.oidc?.groupsClaim).toBe("roles");
  });

  it("honors an explicit OIDC_REDIRECT_URL override", () => {
    const config = loadConfig({
      ...BASE_ENV,
      OIDC_ISSUER_URL: "https://auth.example.com",
      OIDC_CLIENT_ID: "hermano",
      OIDC_CLIENT_SECRET: "secret",
      OIDC_REDIRECT_URL: "https://hermano.example.com/auth/callback",
      SESSION_SECRET,
    });
    expect(config.oidc?.redirectUrl).toBe("https://hermano.example.com/auth/callback");
  });

  it("defaults the OIDC redirect URL to HERMANO_PUBLIC_URL when set", () => {
    const config = loadConfig({
      ...BASE_ENV,
      OIDC_ISSUER_URL: "https://auth.example.com",
      OIDC_CLIENT_ID: "hermano",
      OIDC_CLIENT_SECRET: "secret",
      HERMANO_PUBLIC_URL: "https://hermano.example.com",
      SESSION_SECRET,
    });
    expect(config.oidc?.redirectUrl).toBe("https://hermano.example.com/auth/callback");
  });

  it("fails fast when only some OIDC_* vars are set", () => {
    expect(() =>
      loadConfig({
        ...BASE_ENV,
        OIDC_ISSUER_URL: "https://auth.example.com",
        OIDC_CLIENT_ID: "hermano",
        SESSION_SECRET,
      }),
    ).toThrow(/OIDC_ISSUER_URL, OIDC_CLIENT_ID, and OIDC_CLIENT_SECRET must all be set together/);
  });

  it("fails fast when OIDC is configured but SESSION_SECRET is missing", () => {
    expect(() =>
      loadConfig({
        ...BASE_ENV,
        OIDC_ISSUER_URL: "https://auth.example.com",
        OIDC_CLIENT_ID: "hermano",
        OIDC_CLIENT_SECRET: "secret",
      }),
    ).toThrow(/SESSION_SECRET is required/);
  });

  describe("removed HERMANO_HERMES_* variables", () => {
    it("refuses to start and names each leftover with its replacement", () => {
      expect(() =>
        loadConfig({
          ...BASE_ENV,
          HERMANO_HERMES_AGENT_URL: "http://hermes:8642",
          HERMANO_HERMES_AGENT_API_KEY: "key",
          HERMANO_HERMES_AGENT_DISPATCH_TIMEOUT_MS: "60000",
          HERMANO_HERMES_POLL_INTERVAL_MS: "1000",
        }),
      ).toThrow(
        /HERMANO_HERMES_AGENT_API_KEY was renamed to HERMANO_AGENT_TOKEN[\s\S]*HERMANO_HERMES_AGENT_DISPATCH_TIMEOUT_MS was renamed to HERMANO_DISPATCH_TIMEOUT_MS[\s\S]*HERMANO_HERMES_AGENT_URL was renamed to HERMANO_AGENT_URL[\s\S]*HERMANO_HERMES_POLL_INTERVAL_MS was renamed to HERMANO_POLL_INTERVAL_MS/,
      );
    });

    it("rejects any other HERMANO_HERMES_* variable too", () => {
      expect(() => loadConfig({ ...BASE_ENV, HERMANO_HERMES_FOO: "x" })).toThrow(/HERMANO_HERMES_FOO is no longer supported/);
    });

    it("does not treat the old names as aliases", () => {
      expect(() => loadConfig({ ...BASE_ENV, HERMANO_HERMES_AGENT_URL: "http://hermes:8642" })).toThrow();
    });
  });

  describe("env agent OAuth", () => {
    const base = { HERMANO_DATABASE_PATH: ":memory:", HERMANO_AGENT_URL: "http://agent.internal/card.json" };
    const oauth = {
      HERMANO_AGENT_OAUTH_TOKEN_URL: "https://idp.example.com/token",
      HERMANO_AGENT_OAUTH_CLIENT_ID: "hermano",
      HERMANO_AGENT_OAUTH_CLIENT_SECRET: "shh",
    };

    it("builds the OAuth config, with optional scope and audience", () => {
      expect(loadConfig({ ...base, ...oauth, HERMANO_AGENT_OAUTH_SCOPE: "a2a", HERMANO_AGENT_OAUTH_AUDIENCE: "agents" }).envAgent).toEqual({
        cardUrl: "http://agent.internal/card.json",
        token: undefined,
        oauth: { tokenUrl: "https://idp.example.com/token", clientId: "hermano", clientSecret: "shh", scope: "a2a", audience: "agents" },
      });
      expect(loadConfig({ ...base, ...oauth }).envAgent?.oauth).toMatchObject({ scope: undefined, audience: undefined });
    });

    it("refuses a bearer token together with any OAuth variable", () => {
      expect(() => loadConfig({ ...base, ...oauth, HERMANO_AGENT_TOKEN: "t" })).toThrow(/HERMANO_AGENT_TOKEN cannot be combined with HERMANO_AGENT_OAUTH_/);
      expect(() => loadConfig({ ...base, HERMANO_AGENT_TOKEN: "t", HERMANO_AGENT_OAUTH_SCOPE: "a2a" })).toThrow(/cannot be combined/);
    });

    it("names the required variables that are missing", () => {
      expect(() => loadConfig({ ...base, HERMANO_AGENT_OAUTH_TOKEN_URL: oauth.HERMANO_AGENT_OAUTH_TOKEN_URL })).toThrow(
        /missing: HERMANO_AGENT_OAUTH_CLIENT_ID, HERMANO_AGENT_OAUTH_CLIENT_SECRET/,
      );
      expect(() => loadConfig({ ...base, HERMANO_AGENT_OAUTH_SCOPE: "a2a" })).toThrow(/missing: HERMANO_AGENT_OAUTH_TOKEN_URL, HERMANO_AGENT_OAUTH_CLIENT_ID, HERMANO_AGENT_OAUTH_CLIENT_SECRET/);
    });

    it("rejects a token URL that is not http(s)", () => {
      expect(() => loadConfig({ ...base, ...oauth, HERMANO_AGENT_OAUTH_TOKEN_URL: "ftp://idp/token" })).toThrow(/http\(s\)/);
    });
  });
});
