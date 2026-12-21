import { describe, expect, it } from "vitest";
import { loadConfig } from "../config.js";
import { RUN_INSTRUCTIONS } from "../hermes/prompt.js";
import { createTestDb } from "../db/test-helpers.js";
import { getSettingsRow, updateSettingsRow } from "./queries.js";
import {
  effectiveHermesConfig,
  effectiveOidcConfig,
  effectivePublicUrl,
  effectivePushoverConfig,
  effectiveSystemPrompt,
} from "./effective.js";

const BASE_ENV = { HERMANO_DATABASE_PATH: "/data/hermano.sqlite3" };

describe("effectiveHermesConfig", () => {
  const savedAgentSettings = {
    hermesAgentUrl: "http://db-configured:8642",
    hermesDispatchTimeoutMs: 45_000,
    hermesPollIntervalMs: 500,
  };

  it("uses the saved agent URL and timing settings when the env vars are unset", () => {
    const config = loadConfig(BASE_ENV);
    const db = createTestDb();
    updateSettingsRow(db, savedAgentSettings);

    const effective = effectiveHermesConfig(config, getSettingsRow(db));
    expect(effective.baseUrl).toBe(savedAgentSettings.hermesAgentUrl);
    expect(effective.dispatchTimeoutMs).toBe(savedAgentSettings.hermesDispatchTimeoutMs);
    expect(effective.pollIntervalMs).toBe(savedAgentSettings.hermesPollIntervalMs);
  });

  it("prefers the new env vars over saved agent settings", () => {
    const config = loadConfig({
      ...BASE_ENV,
      HERMANO_AGENT_URL: "http://env-configured:8642",
      HERMANO_DISPATCH_TIMEOUT_MS: "60000",
      HERMANO_POLL_INTERVAL_MS: "1000",
    });
    const db = createTestDb();
    updateSettingsRow(db, savedAgentSettings);

    const effective = effectiveHermesConfig(config, getSettingsRow(db));
    expect(effective.baseUrl).toBe("http://env-configured:8642");
    expect(effective.dispatchTimeoutMs).toBe(60_000);
    expect(effective.pollIntervalMs).toBe(1_000);
  });

  it("falls back to the built-in default when neither env nor DB is set", () => {
    const config = loadConfig(BASE_ENV);
    const db = createTestDb();

    const effective = effectiveHermesConfig(config, getSettingsRow(db));
    expect(effective.baseUrl).toBe("");
    expect(effective.dispatchTimeoutMs).toBe(30 * 60_000);
    expect(effective.pollIntervalMs).toBe(3_000);
  });
});

describe("effectiveSystemPrompt", () => {
  it("returns the default when no override is set", () => {
    const db = createTestDb();
    expect(effectiveSystemPrompt(getSettingsRow(db))).toBe(RUN_INSTRUCTIONS);
  });

  it("returns the DB override when set", () => {
    const db = createTestDb();
    updateSettingsRow(db, { customSystemPrompt: "Investigate quietly." });
    expect(effectiveSystemPrompt(getSettingsRow(db))).toBe("Investigate quietly.");
  });

  it("treats a whitespace-only override as unset", () => {
    const db = createTestDb();
    updateSettingsRow(db, { customSystemPrompt: "   " });
    expect(effectiveSystemPrompt(getSettingsRow(db))).toBe(RUN_INSTRUCTIONS);
  });
});

describe("effectiveOidcConfig", () => {
  const SESSION_SECRET = "x".repeat(32);

  it("returns null in single-user mode with no DB config either", () => {
    const config = loadConfig(BASE_ENV);
    const db = createTestDb();
    expect(effectiveOidcConfig(config, getSettingsRow(db))).toBeNull();
  });

  it("returns the env config when OIDC env vars are set", () => {
    const config = loadConfig({
      ...BASE_ENV,
      OIDC_ISSUER_URL: "https://auth.example.com",
      OIDC_CLIENT_ID: "hermano",
      OIDC_CLIENT_SECRET: "env-secret",
      SESSION_SECRET,
    });
    const db = createTestDb();
    updateSettingsRow(db, {
      oidcIssuerUrl: "https://should-be-ignored.example.com",
      oidcClientId: "ignored",
      oidcClientSecret: "ignored",
    });

    const effective = effectiveOidcConfig(config, getSettingsRow(db));
    expect(effective?.issuerUrl).toBe("https://auth.example.com");
    expect(effective?.clientSecret).toBe("env-secret");
  });

  it("builds an OidcConfig from DB settings once all three fields are present", () => {
    const config = loadConfig(BASE_ENV);
    const db = createTestDb();
    updateSettingsRow(db, {
      oidcIssuerUrl: "https://db-auth.example.com",
      oidcClientId: "hermano-db",
      oidcClientSecret: "db-secret",
    });

    const effective = effectiveOidcConfig(config, getSettingsRow(db));
    expect(effective).toEqual({
      issuerUrl: "https://db-auth.example.com",
      clientId: "hermano-db",
      clientSecret: "db-secret",
      redirectUrl: `${config.webBaseUrl}/auth/callback`,
      requiredGroup: null,
      groupsClaim: "groups",
    });
  });

  it("returns null while the DB config is incomplete", () => {
    const config = loadConfig(BASE_ENV);
    const db = createTestDb();
    updateSettingsRow(db, { oidcIssuerUrl: "https://db-auth.example.com", oidcClientId: "hermano-db" });

    expect(effectiveOidcConfig(config, getSettingsRow(db))).toBeNull();
  });

  it("defaults the redirect URL to a DB-configured publicUrl", () => {
    const config = loadConfig(BASE_ENV);
    const db = createTestDb();
    updateSettingsRow(db, {
      oidcIssuerUrl: "https://db-auth.example.com",
      oidcClientId: "hermano-db",
      oidcClientSecret: "db-secret",
      publicUrl: "https://hermano.example.com",
    });

    expect(effectiveOidcConfig(config, getSettingsRow(db))?.redirectUrl).toBe("https://hermano.example.com/auth/callback");
  });

  it("honors an explicit DB redirect URL override", () => {
    const config = loadConfig(BASE_ENV);
    const db = createTestDb();
    updateSettingsRow(db, {
      oidcIssuerUrl: "https://db-auth.example.com",
      oidcClientId: "hermano-db",
      oidcClientSecret: "db-secret",
      oidcRedirectUrl: "https://hermano.example.com/auth/callback",
    });

    expect(effectiveOidcConfig(config, getSettingsRow(db))?.redirectUrl).toBe(
      "https://hermano.example.com/auth/callback",
    );
  });
});

describe("effectivePublicUrl", () => {
  it("falls back to config.publicUrl (webBaseUrl) when neither env nor DB is set", () => {
    const config = loadConfig(BASE_ENV);
    const db = createTestDb();
    expect(effectivePublicUrl(config, getSettingsRow(db))).toBe(config.webBaseUrl);
  });

  it("uses the DB value when the env var is unset", () => {
    const config = loadConfig(BASE_ENV);
    const db = createTestDb();
    updateSettingsRow(db, { publicUrl: "https://db-configured.example.com" });

    expect(effectivePublicUrl(config, getSettingsRow(db))).toBe("https://db-configured.example.com");
  });

  it("prefers the env var over a DB value when both are set", () => {
    const config = loadConfig({ ...BASE_ENV, HERMANO_PUBLIC_URL: "https://env-configured.example.com" });
    const db = createTestDb();
    updateSettingsRow(db, { publicUrl: "https://db-configured.example.com" });

    expect(effectivePublicUrl(config, getSettingsRow(db))).toBe("https://env-configured.example.com");
  });
});

describe("effectivePushoverConfig", () => {
  it("uses DB values when no env vars are set", () => {
    const config = loadConfig(BASE_ENV);
    const db = createTestDb();
    updateSettingsRow(db, { pushoverApiToken: "db-token", pushoverUserKey: "db-user", pushoverNotifyOnCompleted: true });

    expect(effectivePushoverConfig(config, getSettingsRow(db))).toEqual({
      apiToken: "db-token",
      userKey: "db-user",
      notifyOnCompleted: true,
    });
  });

  it("prefers env vars over DB values when both are set", () => {
    const config = loadConfig({
      ...BASE_ENV,
      HERMANO_PUSHOVER_API_TOKEN: "env-token",
      HERMANO_PUSHOVER_USER_KEY: "env-user",
      HERMANO_PUSHOVER_NOTIFY_ON_COMPLETED: "false",
    });
    const db = createTestDb();
    updateSettingsRow(db, { pushoverApiToken: "db-token", pushoverUserKey: "db-user", pushoverNotifyOnCompleted: true });

    expect(effectivePushoverConfig(config, getSettingsRow(db))).toEqual({
      apiToken: "env-token",
      userKey: "env-user",
      notifyOnCompleted: false,
    });
  });

  it("falls back to unset/false when neither env nor DB is configured", () => {
    const config = loadConfig(BASE_ENV);
    const db = createTestDb();

    expect(effectivePushoverConfig(config, getSettingsRow(db))).toEqual({
      apiToken: undefined,
      userKey: undefined,
      notifyOnCompleted: false,
    });
  });
});
