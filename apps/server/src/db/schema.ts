import { sql } from "drizzle-orm";
import { sqliteTable, integer, text, uniqueIndex, index } from "drizzle-orm/sqlite-core";
import type { ChatCompletionAssistantMessageParam, ChatCompletionUserMessageParam } from "openai/resources/chat/completions";
import type {
  ConversationEntryKind,
  ConversationPart,
  ConversationRole,
  DelegationOutcome,
  DelegationState,
  LabelMap,
  RuleSnapshot,
} from "@hermano/shared";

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
 * A label-matcher-based auto-delegation rule. Duplicate matcher sets are
 * rejected at the application layer (see rules/queries.ts), not via a DB
 * constraint — matchers is a JSON blob, so there's no natural column-level
 * uniqueness to express. `enabled` has no `.default()`: always pass it
 * explicitly from the route handler.
 */
export const delegationRules = sqliteTable("delegation_rules", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  matchers: text("matchers", { mode: "json" }).$type<LabelMap>().notNull(),
  enabled: integer("enabled", { mode: "boolean" }).notNull(),
  // Name of the config-file profile that handles matching alerts; null = the default one. It may no longer exist:
  // its delegations then fail rather than fall back to another profile.
  profile: text("profile"),
  // Overrides the default message template (see delegate/template.ts); null = use the default.
  messageTemplate: text("message_template"),
  // Yolo mode: delegations from this rule auto-approve tool approvals.
  yolo: integer("yolo", { mode: "boolean" }).notNull().default(false),
  // Per-rule overrides of the global dispatch / awaiting-input timeouts (ms); null = use the global value.
  dispatchTimeoutMs: integer("dispatch_timeout_ms"),
  awaitingInputTimeoutMs: integer("awaiting_input_timeout_ms"),
  // Per-rule overrides of the limits of runs; null = use the default.
  maxTurns: integer("max_turns"),
  maxTokens: integer("max_tokens"),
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
    ruleSnapshot: text("rule_snapshot", { mode: "json" }).$type<RuleSnapshot>().notNull(),
    // Who turned yolo mode on mid-run ("Approve all remaining"); null when nobody did.
    // Yolo from the rule or manual delegation lives in ruleSnapshot.
    yoloBy: text("yolo_by"),
    state: text("state", { enum: ["pending", "running", "awaiting_input", "finished"] })
      .$type<DelegationState>()
      .notNull()
      .default("pending"),
    // Null until state becomes "finished".
    outcome: text("outcome", {
      enum: [
        "resolved",
        "mitigated",
        "no_action_needed",
        "needs_human",
        "failed",
        "timed_out",
        "limit_exceeded",
        "cancelled",
        "dispatch_failed",
        "unreported",
      ],
    }).$type<DelegationOutcome>(),
    // The ID of the task on the remote agent that handled an old delegation. Runs of today don't have one.
    runId: text("run_id"),
    delegatedAt: integer("delegated_at", { mode: "timestamp_ms" }).notNull(),
    dispatchedAt: integer("dispatched_at", { mode: "timestamp_ms" }),
    // When the delegation entered `awaiting_input`; null in every other state.
    awaitingSince: integer("awaiting_since", { mode: "timestamp_ms" }),
    // Since when the run waits for a slot (see delegate/slots.ts), to start or to continue after an answer; null when it doesn't.
    // Meanwhile the dispatch timeout doesn't count. It is left as it was when the delegation ends while waiting.
    queuedSince: integer("queued_since", { mode: "timestamp_ms" }),
    // Total time spent awaiting input, and then a slot, so far, which the dispatch timeout doesn't count: the deadline is dispatchedAt + dispatch timeout + this.
    dispatchPausedMs: integer("dispatch_paused_ms").notNull().default(0),
    completedAt: integer("completed_at", { mode: "timestamp_ms" }),
    summary: text("summary"),
    // Optional structured sections of an agent's reported outcome.
    rootCause: text("root_cause"),
    actionsTaken: text("actions_taken", { mode: "json" }).$type<string[]>(),
    followUp: text("follow_up"),
    // What the LLM gateway reported for the run so far, added up as each turn is saved.
    // Nullable, not 0-defaulted: null means no usage was reported for
    // this attempt, which is a different fact than "used zero tokens."
    inputTokens: integer("input_tokens"),
    outputTokens: integer("output_tokens"),
    totalTokens: integer("total_tokens"),
    // Whether some turn came without (complete) usage, so that the counts above are too low or unknown.
    tokensIncomplete: integer("tokens_incomplete", { mode: "boolean" }).notNull().default(false),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => ({
    alertIdIdx: index("delegations_alert_id_idx").on(table.alertId),
    stateIdx: index("delegations_state_idx").on(table.state),
    delegatedAtIdx: index("delegations_delegated_at_idx").on(table.delegatedAt),
  }),
);

/**
 * A delegation's conversation as shown to people. Append-only and ordered by
 * id. Entries are keyed per delegation, so that none is stored twice.
 */
export const delegationEntries = sqliteTable(
  "delegation_entries",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    delegationId: integer("delegation_id")
      .notNull()
      .references(() => delegations.id, { onDelete: "cascade" }),
    // Identifies the entry within its delegation, so it's stored once.
    key: text("key").notNull(),
    kind: text("kind", { enum: ["message", "note", "reply", "decision"] })
      .$type<ConversationEntryKind>()
      .notNull(),
    role: text("role", { enum: ["user", "agent", "system"] })
      .$type<ConversationRole>()
      .notNull(),
    author: text("author"),
    parts: text("parts", { mode: "json" }).$type<ConversationPart[]>().notNull(),
    at: integer("at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => ({
    delegationKeyIdx: uniqueIndex("delegation_entries_delegation_key_idx").on(table.delegationId, table.key),
  }),
);

/**
 * A run of the built-in agent loop (see run/): one per delegation to a
 * profile. Together with its messages and tool calls it holds everything
 * needed to rebuild the conversation with the model, so every step is saved
 * before the next one starts. The system prompt and model are frozen here;
 * credentials and the tool policy always come from the current config file.
 */
export const agentRuns = sqliteTable("agent_runs", {
  delegationId: integer("delegation_id")
    .primaryKey()
    .references(() => delegations.id, { onDelete: "cascade" }),
  systemPrompt: text("system_prompt").notNull(),
  model: text("model").notNull(),
  // The size of the model's context window in tokens, which goes with the model.
  contextLimit: integer("context_limit").notNull().default(128_000),
  // The names of the profile's MCP servers that the model was last told are unreachable.
  unreachableServers: text("unreachable_servers", { mode: "json" }).$type<string[]>().notNull().default([]),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
});

/** The messages of a run, ordered by id. Tool results aren't messages here: they are kept with their call. */
export const agentRunMessages = sqliteTable(
  "agent_run_messages",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    delegationId: integer("delegation_id")
      .notNull()
      .references(() => agentRuns.delegationId, { onDelete: "cascade" }),
    // The rendered message template, a model turn, or Hermano's reminder to report an outcome.
    kind: text("kind", { enum: ["prompt", "turn", "reminder"] }).notNull(),
    // The Chat Completions message exactly as it is sent to the model.
    message: text("message", { mode: "json" }).$type<ChatCompletionUserMessageParam | ChatCompletionAssistantMessageParam>().notNull(),
    // For a turn: by how many tokens the request for it was larger than Hermano estimated, null if the gateway didn't say.
    underestimatedTokens: integer("underestimated_tokens"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => ({
    delegationIdIdx: index("agent_run_messages_delegation_id_idx").on(table.delegationId),
  }),
);

/** The tool calls of a model turn, executed one at a time: those that need a person's approval or answer after the rest, otherwise in id order. */
export const agentRunToolCalls = sqliteTable(
  "agent_run_tool_calls",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    messageId: integer("message_id")
      .notNull()
      .references(() => agentRunMessages.id, { onDelete: "cascade" }),
    // The ID that pairs the call with its result in the conversation, unique within its turn.
    callId: text("call_id").notNull(),
    // The tool name and arguments (JSON, not necessarily valid) as the model gave them.
    name: text("name").notNull(),
    arguments: text("arguments").notNull(),
    // Whether a secret was removed from the arguments. They no longer say what the model asked for then, so the call must not be executed.
    argumentsRedacted: integer("arguments_redacted", { mode: "boolean" }).notNull().default(false),
    // "started" is saved before the call is sent to its MCP server, so a call that may have run is never taken for one that hasn't.
    state: text("state", { enum: ["pending", "started", "done"] })
      .notNull()
      .default("pending"),
    // Set when a person was asked to approve the call or, if it is a question, to answer it; it waits for them until decidedAt is set.
    inputRequestedAt: integer("input_requested_at", { mode: "timestamp_ms" }),
    // The decision on the call: a person's, or an approval by yolo mode, which nobody was asked for. An approval doesn't override a policy of `deny`.
    decision: text("decision", { enum: ["approved", "rejected"] }),
    decisionReason: text("decision_reason"),
    // Who decided and when; for a question, who answered it. The answer is the call's result.
    decidedBy: text("decided_by"),
    decidedAt: integer("decided_at", { mode: "timestamp_ms" }),
    // What the model is told, once the call is done.
    result: text("result"),
    startedAt: integer("started_at", { mode: "timestamp_ms" }),
    finishedAt: integer("finished_at", { mode: "timestamp_ms" }),
  },
  (table) => ({
    messageIdIdx: index("agent_run_tool_calls_message_id_idx").on(table.messageId),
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
  dispatchTimeoutMs: integer("dispatch_timeout_ms"),
  awaitingInputTimeoutMs: integer("awaiting_input_timeout_ms"),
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
  // The default message template; null = the built-in one (delegate/template.ts).
  messageTemplate: text("message_template"),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
});

export type AlertRow = typeof alerts.$inferSelect;
export type NewAlertRow = typeof alerts.$inferInsert;
export type AlertTriggerRow = typeof alertTriggers.$inferSelect;
export type NewAlertTriggerRow = typeof alertTriggers.$inferInsert;
export type DelegationRuleRow = typeof delegationRules.$inferSelect;
export type NewDelegationRuleRow = typeof delegationRules.$inferInsert;
export type DelegationRow = typeof delegations.$inferSelect;
export type NewDelegationRow = typeof delegations.$inferInsert;
export type DelegationEntryRow = typeof delegationEntries.$inferSelect;
export type NewDelegationEntryRow = typeof delegationEntries.$inferInsert;
export type AgentRunToolCallRow = typeof agentRunToolCalls.$inferSelect;
export type UserRow = typeof users.$inferSelect;
export type SessionRow = typeof sessions.$inferSelect;
export type SettingsRow = typeof settings.$inferSelect;
export type NewSettingsRow = typeof settings.$inferInsert;
