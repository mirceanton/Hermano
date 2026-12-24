import { z } from "zod";
import { loadProfilesConfig, type ProfilesConfig } from "./profiles/config.js";

const envSchema = z.object({
  HERMANO_DATABASE_PATH: z
    .string()
    .min(1, "HERMANO_DATABASE_PATH must be set to the path of the SQLite database file"),
  HERMANO_PORT: z.coerce.number().int().positive().default(8080),
  HERMANO_WEBHOOK_SHARED_SECRET: z.string().min(1).optional(),
  // YAML file defining LLM connections, MCP servers and profiles, read once
  // at startup. Unset, none are defined.
  HERMANO_CONFIG_FILE: z.string().min(1).optional(),
  HERMANO_DISPATCH_TIMEOUT_MS: z.coerce.number().int().positive().default(30 * 60_000),
  // How long a delegation may wait for a human reply before its run is given up.
  HERMANO_AWAITING_INPUT_TIMEOUT_MS: z.coerce.number().int().positive().default(24 * 60 * 60_000),
  // When a run of the agent is stopped as limit_exceeded: after this
  // many model responses, or input and output tokens over all of them.
  HERMANO_MAX_TURNS: z.coerce.number().int().positive().default(50),
  HERMANO_MAX_TOKENS: z.coerce.number().int().positive().default(1_000_000),
  // How many runs of the agent may be active at once: in total, and of
  // the same rule. The rest wait for their turn.
  HERMANO_GLOBAL_MAX_PARALLEL_RUNS: z.coerce.number().int().positive().default(3),
  HERMANO_PER_RULE_MAX_PARALLEL_RUNS: z.coerce.number().int().positive().default(1),
  // Alertmanager's own read API (not the webhook). Leave unset to disable
  // the reconciliation backstop entirely and rely solely on webhook
  // delivery, same as before this existed.
  HERMANO_ALERTMANAGER_URL: z.string().url().optional(),
  HERMANO_ALERTMANAGER_RECONCILE_INTERVAL_MS: z.coerce.number().int().positive().default(5 * 60_000),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace"]).default("info"),
  // Absolute path to the built web SPA (apps/web/dist). When set, this
  // server also serves the SPA (with client-side-routing fallback) at `/`.
  // Left unset in dev, where the Vite dev server serves the SPA instead.
  STATIC_WEB_DIR: z.string().min(1).optional(),
  // OIDC: unset entirely -> single-user mode (no login). If any of these
  // three are set, all three (and SESSION_SECRET) are required.
  OIDC_ISSUER_URL: z.string().url().optional(),
  OIDC_CLIENT_ID: z.string().min(1).optional(),
  OIDC_CLIENT_SECRET: z.string().min(1).optional(),
  OIDC_REDIRECT_URL: z.string().url().optional(),
  // Optional login restriction: when OIDC_REQUIRED_GROUP is set, the ID
  // token's OIDC_GROUPS_CLAIM must contain that value or login gets a 403.
  OIDC_REQUIRED_GROUP: z.string().min(1).optional(),
  OIDC_GROUPS_CLAIM: z.string().min(1).default("groups"),
  SESSION_SECRET: z.string().min(32, "SESSION_SECRET must be at least 32 characters").optional(),
  HERMANO_PUSHOVER_API_TOKEN: z.string().min(1).optional(),
  HERMANO_PUSHOVER_USER_KEY: z.string().min(1).optional(),
  HERMANO_PUSHOVER_NOTIFY_ON_COMPLETED: z.enum(["true", "false"]).optional(),
  // The externally-reachable origin Hermano is served at, e.g.
  // https://hermano.example.com. Used to build links back into the
  // dashboard (Pushover's "View in Hermano", OIDC's redirect default) —
  // left unset, those links fall back to webBaseUrl, which is only ever
  // http://127.0.0.1:<port> and therefore unusable from anywhere but the
  // server itself.
  HERMANO_PUBLIC_URL: z.string().url().optional(),
  // Origins of the pages that may show Hermano in a frame, besides its own.
  HERMANO_FRAME_ANCESTORS: z
    .string()
    .transform((value) => value.split(/[\s,]+/).filter(Boolean).map((origin) => origin.replace(/\/$/, "")))
    .refine((origins) => origins.length > 0 && origins.every(isOrigin), "must be a list of origins such as https://dashboard.example.com, separated by spaces")
    .default([]),
});

/** Strict, as it becomes part of a header: nothing but a scheme, a host name and a port. */
function isOrigin(value: string): boolean {
  return /^https?:\/\/[a-z0-9.-]+(:\d+)?$/i.test(value) && URL.canParse(value);
}

export interface OidcConfig {
  issuerUrl: string;
  clientId: string;
  clientSecret: string;
  redirectUrl: string;
  /** When set, only users whose groups claim contains this value may log in. null = no restriction. */
  requiredGroup: string | null;
  /** ID token claim holding the user's groups (a string array or a single string). Dotted paths reach nested claims. */
  groupsClaim: string;
}

export interface DispatchConfig {
  dispatchTimeoutMs: number;
  awaitingInputTimeoutMs: number;
}

/** Limits of the agent's runs. */
export interface RunLimits {
  /** Model responses. */
  maxTurns: number;
  /** Input and output tokens over all turns. */
  maxTokens: number;
}

/** How many runs of the agent may be active at once. */
export interface ParallelRunLimits {
  /** All runs. */
  global: number;
  /** Runs of the same rule, for every rule. */
  perRule: number;
}

export interface PushoverConfig {
  apiToken: string | undefined;
  userKey: string | undefined;
  notifyOnCompleted: boolean;
}

export interface AlertmanagerConfig {
  /** Alertmanager's API root, e.g. "http://alertmanager.monitoring.svc.cluster.local:9093" — no trailing slash or path. Empty string (the default) disables the reconciliation job entirely, the "unset" convention used by the other optional integrations. */
  baseUrl: string;
  /** How often the reconciliation job polls GET /api/v2/alerts — see reconcile/reconcile.ts. */
  reconcileIntervalMs: number;
}

/**
 * Which settings-page fields are locked to their env var value. A field is
 * locked purely based on whether its own env var is *present*, independent
 * of the app's current effective config — this is what the Settings page
 * uses to grey a field out, and what the settings PATCH route uses to
 * reject edits to it. OIDC is a single flag (not per-field) because
 * loadConfig already requires its three env vars all-or-nothing.
 */
export interface EnvLocks {
  dispatchTimeoutMs: boolean;
  awaitingInputTimeoutMs: boolean;
  oidc: boolean;
  pushoverApiToken: boolean;
  pushoverUserKey: boolean;
  pushoverNotifyOnCompleted: boolean;
  publicUrl: boolean;
}

export type Config = {
  databasePath: string;
  port: number;
  webhookSharedSecret: string | null;
  /** The parsed HERMANO_CONFIG_FILE; null when unset. */
  profiles: ProfilesConfig | null;
  dispatch: DispatchConfig;
  /** The default limits; a rule can override them. */
  limits: RunLimits;
  parallelRuns: ParallelRunLimits;
  pushover: PushoverConfig;
  alertmanager: AlertmanagerConfig;
  logLevel: "fatal" | "error" | "warn" | "info" | "debug" | "trace";
  webBaseUrl: string;
  /** The externally-reachable origin used to build dashboard links (see HERMANO_PUBLIC_URL). Falls back to webBaseUrl when unset. */
  publicUrl: string;
  staticWebDir: string | null;
  /** Origins of other pages that may show Hermano in a frame. */
  frameAncestors: string[];
  /** null means single-user mode: no auth middleware is mounted at all. */
  oidc: OidcConfig | null;
  sessionSecret: string | null;
  envLocks: EnvLocks;
};

/** Variables of Hermes, A2A agents and the public MCP endpoint, which are gone. A name ending in "_" stands for all that start with it. */
const REMOVED_ENV_VARS = ["HERMANO_HERMES_", "HERMANO_AGENT_", "HERMANO_MCP_TOKEN", "HERMANO_POLL_INTERVAL_MS"];
/** What replaced some of them. Deliberately not honoured as aliases. */
const RENAMED_ENV_VARS: Record<string, string> = {
  HERMANO_HERMES_AGENT_DISPATCH_TIMEOUT_MS: "HERMANO_DISPATCH_TIMEOUT_MS",
};

/** Refuses to start while any removed variable is set, even to nothing: whoever set it expects it to do something. */
function assertNoRemovedEnvVars(env: NodeJS.ProcessEnv): void {
  const leftovers = Object.keys(env).filter((name) => REMOVED_ENV_VARS.some((removed) => (removed.endsWith("_") ? name.startsWith(removed) : name === removed)));
  if (leftovers.length === 0) return;
  const lines = leftovers.sort().map((name) => {
    const replacement = RENAMED_ENV_VARS[name];
    return replacement ? `  - ${name} was renamed to ${replacement}` : `  - ${name} is no longer supported; remove it`;
  });
  throw new Error(
    `Removed environment variables are still set:\n${lines.join("\n")}\nHermano runs its agent itself now: define LLM connections, MCP servers and profiles in the file that HERMANO_CONFIG_FILE names.`,
  );
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  assertNoRemovedEnvVars(env);
  const result = envSchema.safeParse(env);
  if (!result.success) {
    const issues = result.error.issues
      .map((issue) => `  - ${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("\n");
    throw new Error(`Invalid environment configuration:\n${issues}`);
  }

  const parsed = result.data;
  const webBaseUrl = `http://127.0.0.1:${parsed.HERMANO_PORT}`;
  const publicUrl = parsed.HERMANO_PUBLIC_URL ?? webBaseUrl;

  const oidcFieldsSet = [parsed.OIDC_ISSUER_URL, parsed.OIDC_CLIENT_ID, parsed.OIDC_CLIENT_SECRET];
  const anyOidcFieldSet = oidcFieldsSet.some((v) => v != null);
  const allOidcFieldsSet = oidcFieldsSet.every((v) => v != null);

  if (anyOidcFieldSet && !allOidcFieldsSet) {
    throw new Error(
      "Invalid environment configuration:\n" +
        "  - OIDC_ISSUER_URL, OIDC_CLIENT_ID, and OIDC_CLIENT_SECRET must all be set together, or all left unset for single-user mode",
    );
  }
  if (anyOidcFieldSet && !parsed.SESSION_SECRET) {
    throw new Error(
      "Invalid environment configuration:\n" +
        "  - SESSION_SECRET is required when OIDC_* is configured (at least 32 characters)",
    );
  }

  const oidc: OidcConfig | null = allOidcFieldsSet
    ? {
        issuerUrl: parsed.OIDC_ISSUER_URL!,
        clientId: parsed.OIDC_CLIENT_ID!,
        clientSecret: parsed.OIDC_CLIENT_SECRET!,
        redirectUrl: parsed.OIDC_REDIRECT_URL ?? `${publicUrl}/auth/callback`,
        requiredGroup: parsed.OIDC_REQUIRED_GROUP ?? null,
        groupsClaim: parsed.OIDC_GROUPS_CLAIM,
      }
    : null;

  return {
    databasePath: parsed.HERMANO_DATABASE_PATH,
    port: parsed.HERMANO_PORT,
    webhookSharedSecret: parsed.HERMANO_WEBHOOK_SHARED_SECRET ?? null,
    profiles: parsed.HERMANO_CONFIG_FILE ? loadProfilesConfig(parsed.HERMANO_CONFIG_FILE, env) : null,
    dispatch: {
      dispatchTimeoutMs: parsed.HERMANO_DISPATCH_TIMEOUT_MS,
      awaitingInputTimeoutMs: parsed.HERMANO_AWAITING_INPUT_TIMEOUT_MS,
    },
    limits: {
      maxTurns: parsed.HERMANO_MAX_TURNS,
      maxTokens: parsed.HERMANO_MAX_TOKENS,
    },
    parallelRuns: {
      global: parsed.HERMANO_GLOBAL_MAX_PARALLEL_RUNS,
      perRule: parsed.HERMANO_PER_RULE_MAX_PARALLEL_RUNS,
    },
    pushover: {
      apiToken: parsed.HERMANO_PUSHOVER_API_TOKEN,
      userKey: parsed.HERMANO_PUSHOVER_USER_KEY,
      notifyOnCompleted: parsed.HERMANO_PUSHOVER_NOTIFY_ON_COMPLETED === "true",
    },
    alertmanager: {
      baseUrl: parsed.HERMANO_ALERTMANAGER_URL ?? "",
      reconcileIntervalMs: parsed.HERMANO_ALERTMANAGER_RECONCILE_INTERVAL_MS,
    },
    logLevel: parsed.LOG_LEVEL,
    webBaseUrl,
    publicUrl,
    staticWebDir: parsed.STATIC_WEB_DIR ?? null,
    frameAncestors: parsed.HERMANO_FRAME_ANCESTORS,
    oidc,
    sessionSecret: parsed.SESSION_SECRET ?? null,
    envLocks: {
      dispatchTimeoutMs: env.HERMANO_DISPATCH_TIMEOUT_MS != null,
      awaitingInputTimeoutMs: env.HERMANO_AWAITING_INPUT_TIMEOUT_MS != null,
      oidc: allOidcFieldsSet,
      pushoverApiToken: env.HERMANO_PUSHOVER_API_TOKEN != null,
      pushoverUserKey: env.HERMANO_PUSHOVER_USER_KEY != null,
      pushoverNotifyOnCompleted: env.HERMANO_PUSHOVER_NOTIFY_ON_COMPLETED != null,
      publicUrl: env.HERMANO_PUBLIC_URL != null,
    },
  };
}
