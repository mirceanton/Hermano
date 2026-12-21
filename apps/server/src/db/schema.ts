import { sql } from "drizzle-orm";
import { sqliteTable, integer, text, uniqueIndex, index } from "drizzle-orm/sqlite-core";
import type { LabelMap, RuleSnapshot, DelegationState, DelegationOutcome } from "@hermano/shared";

/**
 * One row per alert *episode* (a firing→resolved lifecycle). A given
 * fingerprint can have many rows over time (one per episode), but at most
 * one with resolvedAt IS NULL — enforced below by a partial unique index,
 * not just by query pattern (the Go predecessor only had the latter, which
 * left a real race window under concurrent webhook delivery).
 */
export const alerts = sqliteTable(
  "alerts",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    fingerprint: text("fingerprint").notNull(),
    alertName: text("alert_name").notNull(),
    severity: text("severity").notNull().default(""),
    labels: text("labels", { mode: "json" }).$type<LabelMap>().notNull().default({}),
    annotations: text("annotations", { mode: "json" }).$type<LabelMap>().notNull().default({}),
    generatorUrl: text("generator_url").notNull().default(""),
    startsAt: integer("starts_at", { mode: "timestamp_ms" }).notNull(),
    endsAt: integer("ends_at", { mode: "timestamp_ms" }),
    resolvedAt: integer("resolved_at", { mode: "timestamp_ms" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => ({
    alertNameIdx: index("alerts_alert_name_idx").on(table.alertName),
    resolvedAtIdx: index("alerts_resolved_at_idx").on(table.resolvedAt),
    fingerprintIdx: index("alerts_fingerprint_idx").on(table.fingerprint),
    activeFingerprintUnique: uniqueIndex("alerts_fingerprint_active_unique")
      .on(table.fingerprint)
      .where(sql`${table.resolvedAt} is null`),
  }),
);

/** One row per firing notification — the source of truth for fire count/history, never a cached counter. */
export const alertTriggers = sqliteTable(
  "alert_triggers",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    alertId: integer("alert_id")
      .notNull()
      .references(() => alerts.id, { onDelete: "cascade" }),
    firedAt: integer("fired_at", { mode: "timestamp_ms" }).notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => ({
    alertIdIdx: index("alert_triggers_alert_id_idx").on(table.alertId),
    firedAtIdx: index("alert_triggers_fired_at_idx").on(table.firedAt),
  }),
);

/**
 * A named Hermes endpoint that delegation rules can route to (one Hermes
 * profile's own api_server, or a profile under a multiplexed gateway's
 * /p/<profile> prefix — either way, just a base URL plus an optional
 * bearer key). The endpoint configured on the Settings page / via env var
 * is the implicit "default" profile and is deliberately not a row here, so
 * existing deployments and rules keep working untouched.
 */
export const hermesProfiles = sqliteTable("hermes_profiles", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull().unique(),
  url: text("url"),
  // Deliberately not falling back to the default endpoint's key when null:
  // that would send one deployment's credential to a different URL.
  apiKey: text("api_key"),
  /** When true, this profile inherits its URL and API key from the global
   *  Hermes Agent setting (env var HERMANO_HERMES_AGENT_URL or the Settings
   *  page) rather than using its own url/apiKey columns. Defaults to false
   *  for backward compatibility; profiles created before this field existed
   *  have it set to 0 by the migration. */
  useSharedConnection: integer("use_shared_connection", { mode: "boolean" }).notNull().default(false),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
});

/**
 * A label-matcher-based auto-delegation rule. Duplicate matcher sets are
 * rejected at the application layer (see rules/queries.ts), not via a DB
 * constraint — matchers is a JSON blob, so there's no natural column-level
 * uniqueness to express. `enabled` has no `.default()`: always pass it
 * explicitly from the route handler. A null profileId means "the default
 * Hermes endpoint"; a profile still referenced by a rule can't be deleted
 * (restrict), so a rule can never silently fall back to a different bot.
 */
export const delegationRules = sqliteTable("delegation_rules", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  matchers: text("matchers", { mode: "json" }).$type<LabelMap>().notNull(),
  enabled: integer("enabled", { mode: "boolean" }).notNull(),
  profileId: integer("profile_id").references(() => hermesProfiles.id, { onDelete: "restrict" }),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
});

/**
 * One row per dispatch *attempt* — append-only. A retry after a failure
 * inserts a new row rather than overwriting the old one, so an alert's full
 * delegation history is always preserved.
 */
export const delegations = sqliteTable(
  "delegations",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    alertId: integer("alert_id")
      .notNull()
      .references(() => alerts.id, { onDelete: "cascade" }),
    triggerId: integer("trigger_id").references(() => alertTriggers.id, { onDelete: "set null" }),
    // A rule can be deleted after it triggered a delegation; ruleSnapshot
    // below freezes its name+matchers at match time so history survives that.
    ruleId: integer("rule_id").references(() => delegationRules.id, { onDelete: "set null" }),
    // Which Hermes endpoint this attempt was sent to (null = the default
    // one). Recorded on the attempt itself, not looked up through the rule:
    // the rule can be edited or deleted mid-run, and cancelling has to stop
    // the run on the same endpoint that created it.
    profileId: integer("profile_id").references(() => hermesProfiles.id, { onDelete: "set null" }),
    ruleSnapshot: text("rule_snapshot", { mode: "json" }).$type<RuleSnapshot>().notNull(),
    state: text("state", { enum: ["pending", "running", "awaiting_input", "finished"] })
      .$type<DelegationState>()
      .notNull()
      .default("pending"),
    // Null until state is "finished".
    outcome: text("outcome", {
      enum: [
        "resolved",
        "mitigated",
        "no_action_needed",
        "needs_human",
        "failed",
        "timed_out",
        "cancelled",
        "dispatch_failed",
        "unreported",
      ],
    }).$type<DelegationOutcome>(),
    runId: text("run_id"),
    delegatedAt: integer("delegated_at", { mode: "timestamp_ms" }).notNull(),
    dispatchedAt: integer("dispatched_at", { mode: "timestamp_ms" }),
    completedAt: integer("completed_at", { mode: "timestamp_ms" }),
    summary: text("summary"),
    // Nullable, not 0-defaulted: null means Hermes never reported usage for
    // this attempt, which is a different fact than "used zero tokens."
    inputTokens: integer("input_tokens"),
    outputTokens: integer("output_tokens"),
    totalTokens: integer("total_tokens"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => ({
    alertIdIdx: index("delegations_alert_id_idx").on(table.alertId),
    stateIdx: index("delegations_state_idx").on(table.state),
    runIdIdx: index("delegations_run_id_idx").on(table.runId),
    delegatedAtIdx: index("delegations_delegated_at_idx").on(table.delegatedAt),
  }),
);

export const users = sqliteTable("users", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  // Null for the synthetic single-user-mode "local owner" row.
  oidcSubject: text("oidc_subject").unique(),
  email: text("email"),
  name: text("name"),
  isLocalOwner: integer("is_local_owner", { mode: "boolean" }).notNull().default(false),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
});

export const sessions = sqliteTable("sessions", {
  // Opaque random token; this value (not the row id) is what's stored in the session cookie.
  id: text("id").primaryKey(),
  userId: integer("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
});

/**
 * Runtime-editable overrides for the Settings page — always exactly one row
 * (id fixed at SETTINGS_ROW_ID in settings/queries.ts). Every column here
 * has an env-var counterpart in config.ts; when the env var is set it wins
 * and the corresponding column here is just ignored (see settings/effective.ts).
 */
export const settings = sqliteTable("settings", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  // The externally-reachable origin Hermano is served at, used to build
  // links back into the dashboard (Pushover's "View in Hermano", OIDC's
  // redirect default). Falls back to http://127.0.0.1:<port> when unset.
  publicUrl: text("public_url"),
  hermesAgentUrl: text("hermes_agent_url"),
  hermesAgentApiKey: text("hermes_agent_api_key"),
  hermesDispatchTimeoutMs: integer("hermes_dispatch_timeout_ms"),
  hermesPollIntervalMs: integer("hermes_poll_interval_ms"),
  // Overrides hermes/prompt.ts's RUN_INSTRUCTIONS when set.
  customSystemPrompt: text("custom_system_prompt"),
  oidcIssuerUrl: text("oidc_issuer_url"),
  oidcClientId: text("oidc_client_id"),
  oidcClientSecret: text("oidc_client_secret"),
  oidcRedirectUrl: text("oidc_redirect_url"),
  // Auto-generated on first use when OIDC becomes DB-configured and no
  // SESSION_SECRET env var is set — never exposed via the API.
  sessionSecret: text("session_secret"),
  pushoverApiToken: text("pushover_api_token"),
  pushoverUserKey: text("pushover_user_key"),
  // Nullable, not defaulted: null means "unset" (fall through to the env-or-
  // default value), not false — see settings/effective.ts.
  pushoverNotifyOnCompleted: integer("pushover_notify_on_completed", { mode: "boolean" }),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
});

export type AlertRow = typeof alerts.$inferSelect;
export type NewAlertRow = typeof alerts.$inferInsert;
export type AlertTriggerRow = typeof alertTriggers.$inferSelect;
export type NewAlertTriggerRow = typeof alertTriggers.$inferInsert;
export type HermesProfileRow = typeof hermesProfiles.$inferSelect;
export type NewHermesProfileRow = typeof hermesProfiles.$inferInsert;
export type DelegationRuleRow = typeof delegationRules.$inferSelect;
export type NewDelegationRuleRow = typeof delegationRules.$inferInsert;
export type DelegationRow = typeof delegations.$inferSelect;
export type NewDelegationRow = typeof delegations.$inferInsert;
export type UserRow = typeof users.$inferSelect;
export type SessionRow = typeof sessions.$inferSelect;
export type SettingsRow = typeof settings.$inferSelect;
export type NewSettingsRow = typeof settings.$inferInsert;
