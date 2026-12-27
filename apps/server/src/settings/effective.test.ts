import { describe, expect, it } from "vitest";
import { loadConfig } from "../config.js";
import { createTestDb } from "../db/test-helpers.js";
import { DEFAULT_MESSAGE_TEMPLATE } from "../delegate/template.js";
import { loginSettings, settingsInForce, type SettingsInForce } from "./effective.js";
import { getSettingsRow, updateSettingsRow, type SettingsPatch } from "./queries.js";

const SESSION_SECRET = "x".repeat(32);
const OIDC_ENV = {
  OIDC_ISSUER_URL: "https://env-auth.example.com",
  OIDC_CLIENT_ID: "env-client",
  OIDC_CLIENT_SECRET: "env-secret",
  SESSION_SECRET,
};
const OIDC_PAGE = {
  oidcIssuerUrl: "https://page-auth.example.com",
  oidcClientId: "page-client",
  oidcClientSecret: "page-secret",
};

function setup(env: Record<string, string> = {}, page: SettingsPatch = {}) {
  const db = createTestDb();
  updateSettingsRow(db, page);
  return { db, config: loadConfig({ HERMANO_DATABASE_PATH: "/data/hermano.sqlite3", ...env }) };
}

function inForce(env?: Record<string, string>, page?: SettingsPatch): SettingsInForce {
  const { db, config } = setup(env, page);
  return settingsInForce(db, config);
}

function login(env?: Record<string, string>, page?: SettingsPatch) {
  const { db, config } = setup(env, page);
  return loginSettings(db, config);
}

describe("settingsInForce", () => {
  // The values from the environment and the page are each picked so that a mix-up with the default, or of false with unset, shows.
  const cases: { field: keyof SettingsInForce["locked"]; read: (s: SettingsInForce) => unknown; env: Record<string, string>; fromEnv: unknown; fromPage: unknown; byDefault: unknown }[] = [
    { field: "publicUrl", read: (s) => s.publicUrl, env: { HERMANO_PUBLIC_URL: "https://env.example.com" }, fromEnv: "https://env.example.com", fromPage: "https://page.example.com", byDefault: "http://127.0.0.1:8080" },
    { field: "dispatchTimeoutMs", read: (s) => s.timeouts.dispatchTimeoutMs, env: { HERMANO_DISPATCH_TIMEOUT_MS: "1000" }, fromEnv: 1000, fromPage: 500, byDefault: 30 * 60_000 },
    { field: "awaitingInputTimeoutMs", read: (s) => s.timeouts.awaitingInputTimeoutMs, env: { HERMANO_AWAITING_INPUT_TIMEOUT_MS: "5000" }, fromEnv: 5000, fromPage: 60_000, byDefault: 24 * 60 * 60_000 },
    { field: "pushoverApiToken", read: (s) => s.pushover.apiToken, env: { HERMANO_PUSHOVER_API_TOKEN: "env-token" }, fromEnv: "env-token", fromPage: "page-token", byDefault: undefined },
    { field: "pushoverUserKey", read: (s) => s.pushover.userKey, env: { HERMANO_PUSHOVER_USER_KEY: "env-user" }, fromEnv: "env-user", fromPage: "page-user", byDefault: undefined },
    { field: "pushoverNotifyOnCompleted", read: (s) => s.pushover.notifyOnCompleted, env: { HERMANO_PUSHOVER_NOTIFY_ON_COMPLETED: "false" }, fromEnv: false, fromPage: true, byDefault: false },
  ];

  it.each(cases)("takes $field from its variable, else the page, else the default", ({ field, read, env, fromEnv, fromPage, byDefault }) => {
    const page = { [field]: fromPage };
    for (const [settings, value, locked] of [
      [inForce(env, page), fromEnv, true],
      [inForce(env), fromEnv, true],
      [inForce({}, page), fromPage, false],
      [inForce(), byDefault, false],
    ] as const) {
      expect(read(settings)).toBe(value);
      expect(settings.locked[field]).toBe(locked);
    }
  });

  it("decides on each setting by itself", () => {
    const settings = inForce(
      { HERMANO_DISPATCH_TIMEOUT_MS: "1000", HERMANO_PUSHOVER_API_TOKEN: "env-token" },
      { dispatchTimeoutMs: 500, awaitingInputTimeoutMs: 60_000, pushoverApiToken: "page-token", pushoverUserKey: "page-user", pushoverNotifyOnCompleted: true },
    );
    expect(settings.timeouts).toEqual({ dispatchTimeoutMs: 1000, awaitingInputTimeoutMs: 60_000 });
    expect(settings.pushover).toEqual({ apiToken: "env-token", userKey: "page-user", notifyOnCompleted: true });
    expect(Object.entries(settings.locked).filter(([, locked]) => locked).map(([field]) => field)).toEqual(["dispatchTimeoutMs", "pushoverApiToken"]);
  });

  it("takes the message template from the page, else the built-in one, and blank counts as unset", () => {
    expect(inForce({}, { messageTemplate: "page" }).messageTemplate).toBe("page");
    for (const messageTemplate of [null, "", "  "]) expect(inForce({}, { messageTemplate }).messageTemplate).toBe(DEFAULT_MESSAGE_TEMPLATE);
    expect(inForce().locked.messageTemplate).toBe(false);
  });

  it("treats the default public URL as the default even if somebody saved it, as the Settings page fills it in", () => {
    const url = "http://127.0.0.1:5050";
    expect(inForce({ HERMANO_PORT: "5050" })).toMatchObject({ publicUrl: url, publicUrlIsDefault: true });
    expect(inForce({ HERMANO_PORT: "5050", HERMANO_PUBLIC_URL: url })).toMatchObject({ publicUrl: url, publicUrlIsDefault: true });
    expect(inForce({ HERMANO_PORT: "5050" }, { publicUrl: url })).toMatchObject({ publicUrl: url, publicUrlIsDefault: true });
  });

  it("drops trailing slashes from the public URL, and ignores a stored one that isn't a web address", () => {
    expect(inForce({}, { publicUrl: "https://page.example.com//" }).publicUrl).toBe("https://page.example.com");
    expect(inForce({ HERMANO_PUBLIC_URL: "https://env.example.com/" }).publicUrl).toBe("https://env.example.com");
    for (const publicUrl of ["page.example.com", "page.example.com:8080", "javascript:alert(1)"]) {
      expect(inForce({}, { publicUrl })).toMatchObject({ publicUrl: "http://127.0.0.1:8080", publicUrlIsDefault: true });
    }
  });

  it("follows a change on the page", () => {
    const { db, config } = setup();
    for (const publicUrl of ["https://a.example.com", "https://b.example.com"]) {
      updateSettingsRow(db, { publicUrl });
      expect(settingsInForce(db, config).publicUrl).toBe(publicUrl);
    }
  });

  it("locks all OIDC fields while OIDC is set in the environment, and none otherwise", () => {
    const locks = ({ locked }: SettingsInForce) => [locked.oidcIssuerUrl, locked.oidcClientId, locked.oidcClientSecret, locked.oidcRedirectUrl];
    expect(locks(inForce(OIDC_ENV))).toEqual([true, true, true, true]);
    expect(locks(inForce({}, OIDC_PAGE))).toEqual([false, false, false, false]);
  });

  it("never hands out a secret of the login", () => {
    for (const settings of [inForce(OIDC_ENV), inForce({}, { ...OIDC_PAGE, sessionSecret: "page-session" })]) {
      expect(settings.oidcFields.clientSecretSet).toBe(true);
      expect(JSON.stringify(settings)).not.toMatch(/env-secret|page-secret|page-session|x{32}/);
    }
  });
});

describe("loginSettings", () => {
  it("has no login if OIDC is set nowhere, or only in part on the page", () => {
    expect(login().oidc).toBeNull();
    for (const missing of Object.keys(OIDC_PAGE)) expect(login({}, { ...OIDC_PAGE, [missing]: null }).oidc).toBeNull();
  });

  it("takes OIDC from the environment as a whole, whatever the page says", () => {
    const { oidc } = login({ ...OIDC_ENV, OIDC_REQUIRED_GROUP: "ai", OIDC_GROUPS_CLAIM: "roles" }, { ...OIDC_PAGE, oidcRedirectUrl: "https://ignored.example.com/auth/callback" });
    expect(oidc).toEqual({
      issuerUrl: "https://env-auth.example.com",
      clientId: "env-client",
      clientSecret: "env-secret",
      redirectUrl: "http://127.0.0.1:8080/auth/callback",
      requiredGroup: "ai",
      groupsClaim: "roles",
    });
  });

  it("takes OIDC from the page once it is complete", () => {
    expect(login({}, OIDC_PAGE).oidc).toEqual({
      issuerUrl: "https://page-auth.example.com",
      clientId: "page-client",
      clientSecret: "page-secret",
      redirectUrl: "http://127.0.0.1:8080/auth/callback",
      requiredGroup: null,
      groupsClaim: "groups",
    });
  });

  const EXPLICIT = "https://explicit.example.com/callback";
  const ENV_URL = { HERMANO_PUBLIC_URL: "https://env.example.com" };
  const PAGE_URL = { publicUrl: "https://page.example.com" };
  it.each<[string, Record<string, string>, SettingsPatch, string]>([
    ["OIDC from env, public URL from the page", OIDC_ENV, PAGE_URL, "https://page.example.com/auth/callback"],
    ["OIDC from env, public URL from the page with a trailing slash", OIDC_ENV, { publicUrl: "https://page.example.com/" }, "https://page.example.com/auth/callback"],
    ["OIDC from env, public URL from both", { ...OIDC_ENV, ...ENV_URL }, PAGE_URL, "https://env.example.com/auth/callback"],
    ["OIDC from env, with an explicit redirect URL", { ...OIDC_ENV, ...ENV_URL, OIDC_REDIRECT_URL: EXPLICIT }, PAGE_URL, EXPLICIT],
    ["OIDC from the page, public URL from env", ENV_URL, OIDC_PAGE, "https://env.example.com/auth/callback"],
    ["OIDC from the page, public URL from the page", {}, { ...OIDC_PAGE, ...PAGE_URL }, "https://page.example.com/auth/callback"],
    ["OIDC from the page, with an explicit redirect URL", ENV_URL, { ...OIDC_PAGE, oidcRedirectUrl: EXPLICIT }, EXPLICIT],
  ])("redirects to <public URL>/auth/callback unless told otherwise: %s", (_, env, page, redirectUrl) => {
    expect(login(env, page).oidc?.redirectUrl).toBe(redirectUrl);
  });

  it("signs cookies with SESSION_SECRET, else with a generated secret that is kept", () => {
    expect(login({ SESSION_SECRET }, { sessionSecret: "saved" }).sessionSecret).toBe(SESSION_SECRET);

    const { db, config } = setup();
    const { sessionSecret } = loginSettings(db, config);
    expect(sessionSecret).toBe(getSettingsRow(db).sessionSecret);
    expect(loginSettings(db, config).sessionSecret).toBe(sessionSecret);
  });
});
