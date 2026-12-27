import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import type { SettingsResponse, SettingsUpdateInput } from "@hermano/shared";
import { loadConfig } from "../../config.js";
import { createTestDb } from "../../db/test-helpers.js";
import { DEFAULT_MESSAGE_TEMPLATE } from "../../delegate/template.js";
import { registerSettingsRoutes } from "./settings.js";

const OIDC_ENV = {
  OIDC_ISSUER_URL: "https://env-auth.example.com",
  OIDC_CLIENT_ID: "env-client",
  OIDC_CLIENT_SECRET: "env-client-secret",
  SESSION_SECRET: "env-session-secret".padEnd(32, "x"),
};

function buildTestApp(env: Record<string, string> = {}) {
  const app = Fastify();
  registerSettingsRoutes(app, createTestDb(), loadConfig({ HERMANO_DATABASE_PATH: "/data/hermano.sqlite3", ...env }));
  const get = async () => (await app.inject({ method: "GET", url: "/api/settings" })).json<SettingsResponse>();
  const patch = (payload: SettingsUpdateInput) => app.inject({ method: "PATCH", url: "/api/settings", payload });
  return { get, patch };
}

describe("GET /api/settings", () => {
  it("answers with the defaults, all of them editable", async () => {
    expect(await buildTestApp().get()).toEqual({
      general: { publicUrl: { value: "http://127.0.0.1:8080", locked: false } },
      agent: {
        dispatchTimeoutMs: { value: 30 * 60_000, locked: false },
        awaitingInputTimeoutMs: { value: 24 * 60 * 60_000, locked: false },
      },
      limits: { maxTurns: 50, maxTokens: 1_000_000 },
      messageTemplate: { value: DEFAULT_MESSAGE_TEMPLATE, builtIn: DEFAULT_MESSAGE_TEMPLATE },
      oidc: { locked: false, issuerUrl: "", clientId: "", clientSecretSet: false, redirectUrl: "" },
      pushover: { apiTokenSet: false, apiTokenLocked: false, userKeySet: false, userKeyLocked: false, notifyOnCompleted: { value: false, locked: false } },
    });
  });

  it("shows the values of environment variables as locked, but no secrets", async () => {
    const response = await buildTestApp({
      ...OIDC_ENV,
      HERMANO_PUBLIC_URL: "https://env.example.com",
      HERMANO_DISPATCH_TIMEOUT_MS: "1000",
      HERMANO_AWAITING_INPUT_TIMEOUT_MS: "2000",
      HERMANO_PUSHOVER_API_TOKEN: "env-token",
      HERMANO_PUSHOVER_USER_KEY: "env-user",
      HERMANO_PUSHOVER_NOTIFY_ON_COMPLETED: "true",
    }).get();
    expect(response).toMatchObject({
      general: { publicUrl: { value: "https://env.example.com", locked: true } },
      agent: { dispatchTimeoutMs: { value: 1000, locked: true }, awaitingInputTimeoutMs: { value: 2000, locked: true } },
      oidc: { locked: true, issuerUrl: "https://env-auth.example.com", clientId: "env-client", clientSecretSet: true, redirectUrl: "https://env.example.com/auth/callback" },
      pushover: { apiTokenSet: true, apiTokenLocked: true, userKeySet: true, userKeyLocked: true, notifyOnCompleted: { value: true, locked: true } },
    });
    expect(JSON.stringify(response)).not.toMatch(/env-client-secret|env-session-secret|env-token|env-user/);
  });

  it("shows the OIDC fields as they were saved, even incomplete, and no secrets", async () => {
    const { get, patch } = buildTestApp();
    await patch({ publicUrl: "https://page.example.com", oidcIssuerUrl: "https://page-auth.example.com", pushoverApiToken: "page-token" });
    // The redirect URL stays empty: a derived one would be saved as if it had been typed.
    expect((await get()).oidc).toEqual({ locked: false, issuerUrl: "https://page-auth.example.com", clientId: "", clientSecretSet: false, redirectUrl: "" });

    const response = (await patch({ oidcClientId: "page-client", oidcClientSecret: "page-client-secret" })).json<SettingsResponse>();
    expect(response.oidc).toMatchObject({ clientId: "page-client", clientSecretSet: true });
    expect(response.pushover).toMatchObject({ apiTokenSet: true, userKeySet: false });
    expect(JSON.stringify(response)).not.toMatch(/page-client-secret|page-token/);
  });

  it("derives the redirect URL of OIDC set in the environment from a public URL set on the page", async () => {
    const { get, patch } = buildTestApp(OIDC_ENV);
    await patch({ publicUrl: "https://page.example.com" });
    expect((await get()).oidc.redirectUrl).toBe("https://page.example.com/auth/callback");
  });
});

describe("PATCH /api/settings", () => {
  it.each<[keyof SettingsUpdateInput, Record<string, string>, string | number | boolean]>([
    ["publicUrl", { HERMANO_PUBLIC_URL: "https://env.example.com" }, "https://page.example.com"],
    ["dispatchTimeoutMs", { HERMANO_DISPATCH_TIMEOUT_MS: "1000" }, 5000],
    ["awaitingInputTimeoutMs", { HERMANO_AWAITING_INPUT_TIMEOUT_MS: "1000" }, 5000],
    ["oidcIssuerUrl", OIDC_ENV, "https://page-auth.example.com"],
    ["oidcClientId", OIDC_ENV, "page-client"],
    ["oidcClientSecret", OIDC_ENV, "page-client-secret"],
    ["oidcRedirectUrl", OIDC_ENV, "https://page.example.com/auth/callback"],
    ["pushoverApiToken", { HERMANO_PUSHOVER_API_TOKEN: "env-token" }, "page-token"],
    ["pushoverUserKey", { HERMANO_PUSHOVER_USER_KEY: "env-user" }, "page-user"],
    ["pushoverNotifyOnCompleted", { HERMANO_PUSHOVER_NOTIFY_ON_COMPLETED: "false" }, true],
  ])("refuses to change %s while its environment variable is set, and saves nothing", async (field, env, value) => {
    const { get, patch } = buildTestApp(env);
    const before = await get();
    for (const attempt of [value, null]) {
      const res = await patch({ messageTemplate: "changed", [field]: attempt });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: `${field} is set via an environment variable and cannot be edited here` });
    }
    expect(await get()).toEqual(before);

    expect((await buildTestApp().patch({ [field]: value })).statusCode).toBe(200);
  });

  it.each(["page.example.com", "localhost:8080", "ftp://page.example.com"])("refuses %s as the public URL, and saves nothing", async (publicUrl) => {
    const { get, patch } = buildTestApp();
    const before = await get();
    const res = await patch({ publicUrl, messageTemplate: "changed" });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "the public URL must start with http:// or https://" });
    expect(await get()).toEqual(before);
    expect((await patch({ publicUrl: " " })).statusCode).toBe(200);
  });

  it("changes a field next to a locked one, and goes back to the default when it is cleared", async () => {
    const { patch } = buildTestApp({ HERMANO_DISPATCH_TIMEOUT_MS: "1000" });
    const agent = async (awaitingInputTimeoutMs: number | null) => (await patch({ awaitingInputTimeoutMs })).json<SettingsResponse>().agent;
    expect(await agent(5000)).toEqual({ dispatchTimeoutMs: { value: 1000, locked: true }, awaitingInputTimeoutMs: { value: 5000, locked: false } });
    expect((await agent(null)).awaitingInputTimeoutMs.value).toBe(24 * 60 * 60_000);
  });
});
