import type { SettingsUpdateInput } from "@hermano/shared";
import type { Config, OidcConfig, OidcFromEnv } from "../config.js";
import type { DbClient } from "../db/client.js";
import type { SettingsRow } from "../db/schema.js";
import { DEFAULT_MESSAGE_TEMPLATE } from "../delegate/template.js";
import { ensureSessionSecret, getSettingsRow } from "./queries.js";

const DEFAULT_DISPATCH_TIMEOUT_MS = 30 * 60_000;
const DEFAULT_AWAITING_INPUT_TIMEOUT_MS = 24 * 60 * 60_000;

/** The settings that apply right now. */
export interface SettingsInForce {
  /** What links to the dashboard start with, without a trailing slash. */
  publicUrl: string;
  /** Whether the public URL is the default, which is only good on the server itself. Also if it was saved: the Settings page fills it in. */
  publicUrlIsDefault: boolean;
  timeouts: { dispatchTimeoutMs: number; awaitingInputTimeoutMs: number };
  pushover: { apiToken: string | undefined; userKey: string | undefined; notifyOnCompleted: boolean };
  /** The template of the message to the agent, for rules without their own. */
  messageTemplate: string;
  /** What the Settings page shows of OIDC, which may be incomplete. Not what logins use: that is loginSettings(). */
  oidcFields: { issuerUrl: string; clientId: string; clientSecretSet: boolean; redirectUrl: string };
  /** Which fields of the Settings page are read-only, as an environment variable sets them. */
  locked: Record<keyof SettingsUpdateInput, boolean>;
}

/**
 * Reads the settings that can be changed on the Settings page. Call it each
 * time they are needed rather than keeping the result: that is what makes a
 * change apply without a restart.
 */
export function settingsInForce(db: DbClient, config: Config): SettingsInForce {
  const env = config.settingsFromEnv;
  const row = getSettingsRow(db);

  const publicUrl = publicUrlInForce(config, row);
  const dispatchTimeoutMs = choose(env.dispatchTimeoutMs, row.dispatchTimeoutMs, DEFAULT_DISPATCH_TIMEOUT_MS);
  const awaitingInputTimeoutMs = choose(env.awaitingInputTimeoutMs, row.awaitingInputTimeoutMs, DEFAULT_AWAITING_INPUT_TIMEOUT_MS);
  const apiToken = choose(env.pushoverApiToken, row.pushoverApiToken, undefined);
  const userKey = choose(env.pushoverUserKey, row.pushoverUserKey, undefined);
  const notifyOnCompleted = choose(env.pushoverNotifyOnCompleted, row.pushoverNotifyOnCompleted, false);
  // No environment variable sets this one. Blank counts as unset.
  const messageTemplate = choose(undefined, row.messageTemplate?.trim() ? row.messageTemplate : null, DEFAULT_MESSAGE_TEMPLATE);
  const oidc = oidcInForce(config, row);

  return {
    publicUrl: publicUrl.value,
    publicUrlIsDefault: publicUrl.value === config.webBaseUrl,
    timeouts: { dispatchTimeoutMs: dispatchTimeoutMs.value, awaitingInputTimeoutMs: awaitingInputTimeoutMs.value },
    pushover: { apiToken: apiToken.value, userKey: userKey.value, notifyOnCompleted: notifyOnCompleted.value },
    messageTemplate: messageTemplate.value,
    oidcFields: {
      issuerUrl: oidc.value.issuerUrl,
      clientId: oidc.value.clientId,
      clientSecretSet: oidc.value.clientSecret !== "",
      // An editable field shows only what was saved: the page would save a derived URL as if it had been typed.
      redirectUrl: oidc.source === "env" ? redirectUrl(oidc.value, publicUrl.value) : (oidc.value.redirectUrl ?? ""),
    },
    locked: {
      publicUrl: publicUrl.source === "env",
      dispatchTimeoutMs: dispatchTimeoutMs.source === "env",
      awaitingInputTimeoutMs: awaitingInputTimeoutMs.source === "env",
      pushoverApiToken: apiToken.source === "env",
      pushoverUserKey: userKey.source === "env",
      pushoverNotifyOnCompleted: notifyOnCompleted.source === "env",
      messageTemplate: messageTemplate.source === "env",
      // One lock for all, as the variables are only accepted together.
      oidcIssuerUrl: oidc.source === "env",
      oidcClientId: oidc.source === "env",
      oidcClientSecret: oidc.source === "env",
      oidcRedirectUrl: oidc.source === "env",
    },
  };
}

export interface LoginSettings {
  /** null means single-user mode: there is no login. */
  oidc: OidcConfig | null;
  /** Signs the session cookies. */
  sessionSecret: string;
}

/**
 * Reads the settings of the login. Only for startup: the cookie secret, the
 * auth guard and OIDC discovery are fixed for the life of the process, so a
 * change to any of these, or to the public URL that the redirect URL is
 * derived from, reaches the login at the next restart.
 */
export function loginSettings(db: DbClient, config: Config): LoginSettings {
  const row = getSettingsRow(db);
  const { value: oidc } = oidcInForce(config, row);
  const complete = oidc.issuerUrl && oidc.clientId && oidc.clientSecret;
  return {
    oidc: complete ? { ...oidc, redirectUrl: redirectUrl(oidc, publicUrlInForce(config, row).value) } : null,
    sessionSecret: config.settingsFromEnv.sessionSecret ?? ensureSessionSecret(db),
  };
}

interface Chosen<T> {
  value: T;
  source: "env" | "page" | "default";
}

/** The precedence of every setting: its environment variable, else the Settings page, else the default. */
function choose<T, D>(fromEnv: T | undefined, fromPage: T | null, fallback: D): Chosen<T | D> {
  if (fromEnv !== undefined) return { value: fromEnv, source: "env" };
  if (fromPage !== null) return { value: fromPage, source: "page" };
  return { value: fallback, source: "default" };
}

function publicUrlInForce(config: Config, row: SettingsRow): Chosen<string> {
  // One saved before the Settings page checked it may be unusable, and would break the login's redirect URL.
  const fromPage = row.publicUrl !== null && isWebAddress(row.publicUrl) ? row.publicUrl : null;
  const { value, source } = choose(config.settingsFromEnv.publicUrl, fromPage, config.webBaseUrl);
  return { value: value.replace(/\/+$/, ""), source };
}

/** Whether this can be used as the public URL. */
export function isWebAddress(value: string): boolean {
  return URL.canParse(value) && ["http:", "https:"].includes(new URL(value).protocol);
}

/** OIDC comes from one place as a whole, so that a secret is never combined with the issuer of another. What is missing on the Settings page is empty. */
function oidcInForce(config: Config, row: SettingsRow): Chosen<OidcFromEnv> {
  const fromPage: OidcFromEnv = {
    issuerUrl: row.oidcIssuerUrl ?? "",
    clientId: row.oidcClientId ?? "",
    clientSecret: row.oidcClientSecret ?? "",
    redirectUrl: row.oidcRedirectUrl || null,
    // Only environment variables can restrict who may log in.
    requiredGroup: null,
    groupsClaim: "groups",
  };
  return choose(config.settingsFromEnv.oidc, fromPage, fromPage);
}

function redirectUrl(oidc: OidcFromEnv, publicUrl: string): string {
  return oidc.redirectUrl ?? `${publicUrl}/auth/callback`;
}
