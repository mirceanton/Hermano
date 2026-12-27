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
    expect(config.limits).toEqual({ maxTurns: 50, maxTokens: 1_000_000 });
    expect(config.alertmanager).toEqual({
      baseUrl: "",
      reconcileIntervalMs: 5 * 60_000,
    });
    expect(config.logLevel).toBe("info");
    expect(config.staticWebDir).toBeNull();
    // Their defaults apply only after the Settings page, see settings/effective.test.ts.
    expect(Object.values(config.settingsFromEnv).every((value) => value === undefined)).toBe(true);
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

  it("takes a list of origins that may frame the dashboard, and nothing else", () => {
    const parse = (value: string) => loadConfig({ ...BASE_ENV, HERMANO_FRAME_ANCESTORS: value }).frameAncestors;
    expect(loadConfig(BASE_ENV).frameAncestors).toEqual([]);
    expect(parse("https://home.example.com http://nas.lan:3000/")).toEqual(["https://home.example.com", "http://nas.lan:3000"]);
    expect(parse("https://a.example, https://b.example")).toEqual(["https://a.example", "https://b.example"]);
    for (const value of ["", " ", "*", "https://*", "https:", "home.example.com", "https://a.example/path", "https://a.example;script-src", "https://a.example; script-src *", "'none'", "https://a.example:99999", "https://u:p@a.example"]) {
      expect(() => parse(value), value).toThrow(/HERMANO_FRAME_ANCESTORS: must be a list of origins/);
    }
  });

  it("coerces and honors overrides", () => {
    const config = loadConfig({
      ...BASE_ENV,
      HERMANO_PORT: "5050",
      HERMANO_WEBHOOK_SHARED_SECRET: "shh",
      HERMANO_DISPATCH_TIMEOUT_MS: "60000",
      HERMANO_AWAITING_INPUT_TIMEOUT_MS: "90000",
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
    expect(config.limits).toEqual({ maxTurns: 7, maxTokens: 5000 });
    expect(config.alertmanager).toEqual({
      baseUrl: "http://alertmanager.internal:9093",
      reconcileIntervalMs: 120_000,
    });
    expect(config.logLevel).toBe("debug");
    expect(config.settingsFromEnv).toEqual({
      publicUrl: "https://hermano.example.com",
      dispatchTimeoutMs: 60_000,
      awaitingInputTimeoutMs: 90_000,
      pushoverApiToken: "app-token",
      pushoverUserKey: "user-key",
      pushoverNotifyOnCompleted: true,
      oidc: undefined,
      sessionSecret: undefined,
    });
  });

  it("derives webBaseUrl from the port", () => {
    const config = loadConfig({ ...BASE_ENV, HERMANO_PORT: "5050" });
    expect(config.webBaseUrl).toBe("http://127.0.0.1:5050");
  });

  it("fails fast with a clear error when HERMANO_DATABASE_PATH is missing", () => {
    expect(() => loadConfig({})).toThrow(/HERMANO_DATABASE_PATH/);
  });

  it("has no OIDC when no OIDC_* vars are set", () => {
    const config = loadConfig(BASE_ENV);
    expect(config.settingsFromEnv.oidc).toBeUndefined();
  });

  const SESSION_SECRET = "x".repeat(32);

  it("reads OIDC when all three required vars plus SESSION_SECRET are set", () => {
    const config = loadConfig({
      ...BASE_ENV,
      OIDC_ISSUER_URL: "https://auth.example.com",
      OIDC_CLIENT_ID: "hermano",
      OIDC_CLIENT_SECRET: "secret",
      SESSION_SECRET,
    });
    expect(config.settingsFromEnv.oidc).toEqual({
      issuerUrl: "https://auth.example.com",
      clientId: "hermano",
      clientSecret: "secret",
      redirectUrl: null,
      requiredGroup: null,
      groupsClaim: "groups",
    });
    expect(config.settingsFromEnv.sessionSecret).toBe(SESSION_SECRET);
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
    expect(config.settingsFromEnv.oidc?.requiredGroup).toBe("ai");
    expect(config.settingsFromEnv.oidc?.groupsClaim).toBe("roles");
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
    expect(config.settingsFromEnv.oidc?.redirectUrl).toBe("https://hermano.example.com/auth/callback");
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

  describe("removed variables", () => {
    it.each([
      "HERMANO_AGENT_URL",
      "HERMANO_AGENT_TOKEN",
      "HERMANO_AGENT_OAUTH_CLIENT_SECRET",
      "HERMANO_AGENT_ANYTHING",
      "HERMANO_MCP_TOKEN",
      "HERMANO_POLL_INTERVAL_MS",
      "HERMANO_HERMES_AGENT_URL",
      "HERMANO_HERMES_POLL_INTERVAL_MS",
    ])("refuses to start while %s is set, even to nothing", (name) => {
      for (const value of ["1000", ""]) {
        expect(() => loadConfig({ ...BASE_ENV, [name]: value })).toThrow(`- ${name} is no longer supported; remove it`);
      }
    });

    it("names all of them at once, with the replacement of one that was renamed, but no values", () => {
      const env = {
        HERMANO_POLL_INTERVAL_MS: "1000",
        HERMANO_MCP_TOKEN: "s3cret",
        HERMANO_AGENT_URL: "http://agent.test",
        HERMANO_HERMES_AGENT_DISPATCH_TIMEOUT_MS: "60000",
      };
      expect(() => loadConfig(env)).toThrow(
        /HERMANO_AGENT_URL is no[^]*HERMANO_HERMES_AGENT_DISPATCH_TIMEOUT_MS was renamed to HERMANO_DISPATCH_TIMEOUT_MS[^]*HERMANO_MCP_TOKEN is no[^]*HERMANO_POLL_INTERVAL_MS is no/,
      );
      expect(() => loadConfig(env)).toThrow(/^((?!s3cret)[^])*$/);
    });

    it("leaves variables with similar names alone", () => {
      expect(() => loadConfig({ ...BASE_ENV, HERMANO_MCP_TOKEN_K8S: "x", HERMANO_AGENTS: "x", AGENT_URL: "x" })).not.toThrow();
    });
  });
});
