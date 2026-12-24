import { z } from "zod";
import { loadProfilesConfig, type ProfilesConfig } from "./profiles/config.js";

const envSchema = z.object({
  HERMANO_DATABASE_PATH: z
    .string()
    .min(1, "HERMANO_DATABASE_PATH must be set to the path of the SQLite database file"),
  HERMANO_PORT: z.coerce.number().int().positive().default(8080),
  HERMANO_WEBHOOK_SHARED_SECRET: z.string().min(1).optional(),
  // URL of an A2A agent card. When set, a read-only `default (env)` agent is
  // created or updated at startup and is always the default agent.
  HERMANO_AGENT_URL: z.string().url().optional(),
  HERMANO_AGENT_TOKEN: z.string().min(1).optional(),
  // Alternative to HERMANO_AGENT_TOKEN: OAuth2 client credentials. The first
  // three are required together; scope and audience are optional.
  HERMANO_AGENT_OAUTH_TOKEN_URL: z.string().url().refine((v) => /^https?:\/\//i.test(v), "must be an http(s) URL").optional(),
  HERMANO_AGENT_OAUTH_CLIENT_ID: z.string().min(1).optional(),
  HERMANO_AGENT_OAUTH_CLIENT_SECRET: z.string().min(1).optional(),
  HERMANO_AGENT_OAUTH_SCOPE: z.string().min(1).optional(),
  HERMANO_AGENT_OAUTH_AUDIENCE: z.string().min(1).optional(),
  // YAML file defining LLM connections, MCP servers and profiles, read once
  // at startup. Unset, none are defined.
  HERMANO_CONFIG_FILE: z.string().min(1).optional(),
  // Bearer token agents must present to Hermano's MCP server (/mcp). Can also
  // be set on the Settings page; this env var wins. Unset everywhere, the
  // MCP server rejects every request.
  HERMANO_MCP_TOKEN: z.string().min(1).optional(),
  HERMANO_DISPATCH_TIMEOUT_MS: z.coerce.number().int().positive().default(30 * 60_000),
  // How long a delegation may wait for a human reply before its task is cancelled.
  HERMANO_AWAITING_INPUT_TIMEOUT_MS: z.coerce.number().int().positive().default(24 * 60 * 60_000),
  // When a run of the built-in agent is stopped as limit_exceeded: after this
  // many model responses, or input and output tokens over all of them.
  HERMANO_MAX_TURNS: z.coerce.number().int().positive().default(50),
  HERMANO_MAX_TOKENS: z.coerce.number().int().positive().default(1_000_000),
  // How many runs of the built-in agent may be active at once: in total, and of
  // the same rule. The rest wait for their turn.
  HERMANO_GLOBAL_MAX_PARALLEL_RUNS: z.coerce.number().int().positive().default(3),
  HERMANO_PER_RULE_MAX_PARALLEL_RUNS: z.coerce.number().int().positive().default(1),
  HERMANO_POLL_INTERVAL_MS: z.coerce.number().int().positive().default(3_000),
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
});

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

/** The agent defined by HERMANO_AGENT_URL (and its token or OAuth variables), which becomes the read-only `default (env)` agent at startup. */
export interface EnvAgentConfig {
  /** URL of the agent card. */
  cardUrl: string;
  /** Bearer token; never set together with `oauth`. */
  token: string | undefined;
  /** OAuth2 client credentials, from HERMANO_AGENT_OAUTH_*. */
  oauth?: { tokenUrl: string; clientId: string; clientSecret: string; scope: string | undefined; audience: string | undefined } | undefined;
}

export interface DispatchConfig {
  dispatchTimeoutMs: number;
  awaitingInputTimeoutMs: number;
  pollIntervalMs: number;
}

/** Limits of the built-in agent's runs. */
export interface RunLimits {
  /** Model responses. */
  maxTurns: number;
  /** Input and output tokens over all turns. */
  maxTokens: number;
}

/** How many runs of the built-in agent may be active at once. */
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
  pollIntervalMs: boolean;
  oidc: boolean;
  pushoverApiToken: boolean;
  pushoverUserKey: boolean;
  pushoverNotifyOnCompleted: boolean;
  publicUrl: boolean;
  mcpToken: boolean;
}

export type Config = {
  databasePath: string;
  port: number;
  webhookSharedSecret: string | null;
  /** null when HERMANO_AGENT_URL is unset: agents are then managed from the Settings page only. */
  envAgent: EnvAgentConfig | null;
  /** The parsed HERMANO_CONFIG_FILE; null when unset. */
  profiles: ProfilesConfig | null;
  /** HERMANO_MCP_TOKEN: null when unset (the Settings-page value, if any, is then used instead). */
  mcpToken: string | null;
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
  /** null means single-user mode: no auth middleware is mounted at all. */
  oidc: OidcConfig | null;
  sessionSecret: string | null;
  envLocks: EnvLocks;
};

/** Pre-A2A variable names and what replaced them. Deliberately not honoured as aliases: loadConfig refuses to start while any is set. */
const REMOVED_ENV_VARS: Record<string, string> = {
  HERMANO_HERMES_AGENT_URL: "HERMANO_AGENT_URL",
  HERMANO_HERMES_AGENT_API_KEY: "HERMANO_AGENT_TOKEN",
  HERMANO_HERMES_AGENT_DISPATCH_TIMEOUT_MS: "HERMANO_DISPATCH_TIMEOUT_MS",
  HERMANO_HERMES_POLL_INTERVAL_MS: "HERMANO_POLL_INTERVAL_MS",
};

function assertNoRemovedEnvVars(env: NodeJS.ProcessEnv): void {
  const leftovers = Object.keys(env).filter((name) => name.startsWith("HERMANO_HERMES_"));
  if (leftovers.length === 0) return;
  const lines = leftovers
    .sort()
    .map((name) => {
      const replacement = REMOVED_ENV_VARS[name];
      return replacement ? `  - ${name} was renamed to ${replacement}` : `  - ${name} is no longer supported; remove it`;
    })
    .join("\n");
  throw new Error(`Removed environment variables are still set:\n${lines}`);
}

function parseEnvAgent(parsed: z.infer<typeof envSchema>): EnvAgentConfig | null {
  const required = {
    HERMANO_AGENT_OAUTH_TOKEN_URL: parsed.HERMANO_AGENT_OAUTH_TOKEN_URL,
    HERMANO_AGENT_OAUTH_CLIENT_ID: parsed.HERMANO_AGENT_OAUTH_CLIENT_ID,
    HERMANO_AGENT_OAUTH_CLIENT_SECRET: parsed.HERMANO_AGENT_OAUTH_CLIENT_SECRET,
  };
  const anyOauth = Object.values(required).some((v) => v != null) || parsed.HERMANO_AGENT_OAUTH_SCOPE != null || parsed.HERMANO_AGENT_OAUTH_AUDIENCE != null;
  if (anyOauth && parsed.HERMANO_AGENT_TOKEN != null) {
    throw new Error("Invalid environment configuration:\n  - HERMANO_AGENT_TOKEN cannot be combined with HERMANO_AGENT_OAUTH_*: choose a bearer token or OAuth client credentials");
  }
  if (anyOauth) {
    const missing = Object.entries(required).filter(([, v]) => v == null).map(([name]) => name);
    if (missing.length > 0) {
      throw new Error(`Invalid environment configuration:\n  - HERMANO_AGENT_OAUTH_* is incomplete, missing: ${missing.join(", ")}`);
    }
  }
  if (!parsed.HERMANO_AGENT_URL) return null;
  return {
    cardUrl: parsed.HERMANO_AGENT_URL,
    token: parsed.HERMANO_AGENT_TOKEN,
    ...(anyOauth && {
      oauth: {
        tokenUrl: required.HERMANO_AGENT_OAUTH_TOKEN_URL!,
        clientId: required.HERMANO_AGENT_OAUTH_CLIENT_ID!,
        clientSecret: required.HERMANO_AGENT_OAUTH_CLIENT_SECRET!,
        scope: parsed.HERMANO_AGENT_OAUTH_SCOPE,
        audience: parsed.HERMANO_AGENT_OAUTH_AUDIENCE,
      },
    }),
  };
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

  const envAgent = parseEnvAgent(parsed);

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
    envAgent,
    profiles: parsed.HERMANO_CONFIG_FILE ? loadProfilesConfig(parsed.HERMANO_CONFIG_FILE, env) : null,
    mcpToken: parsed.HERMANO_MCP_TOKEN ?? null,
    dispatch: {
      dispatchTimeoutMs: parsed.HERMANO_DISPATCH_TIMEOUT_MS,
      awaitingInputTimeoutMs: parsed.HERMANO_AWAITING_INPUT_TIMEOUT_MS,
      pollIntervalMs: parsed.HERMANO_POLL_INTERVAL_MS,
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
    oidc,
    sessionSecret: parsed.SESSION_SECRET ?? null,
    envLocks: {
      dispatchTimeoutMs: env.HERMANO_DISPATCH_TIMEOUT_MS != null,
      awaitingInputTimeoutMs: env.HERMANO_AWAITING_INPUT_TIMEOUT_MS != null,
      pollIntervalMs: env.HERMANO_POLL_INTERVAL_MS != null,
      oidc: allOidcFieldsSet,
      pushoverApiToken: env.HERMANO_PUSHOVER_API_TOKEN != null,
      pushoverUserKey: env.HERMANO_PUSHOVER_USER_KEY != null,
      pushoverNotifyOnCompleted: env.HERMANO_PUSHOVER_NOTIFY_ON_COMPLETED != null,
      publicUrl: env.HERMANO_PUBLIC_URL != null,
      mcpToken: env.HERMANO_MCP_TOKEN != null,
    },
  };
}
