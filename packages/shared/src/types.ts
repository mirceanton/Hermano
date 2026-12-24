import type { LabelMap } from "./label-map.js";

/** Where a delegation is in its lifecycle. `finished` is the only terminal state. */
export type DelegationState = "pending" | "running" | "awaiting_input" | "finished";

/** Outcomes the agent reports itself. */
export type AgentDelegationOutcome = "resolved" | "mitigated" | "no_action_needed" | "needs_human" | "failed";

/** Outcomes Hermano sets when the agent didn't (or couldn't) report one. */
export type HermanoDelegationOutcome = "timed_out" | "limit_exceeded" | "cancelled" | "dispatch_failed" | "unreported";

/** How a finished delegation ended. Null until the delegation's state is `finished`. */
export type DelegationOutcome = AgentDelegationOutcome | HermanoDelegationOutcome;

/** Which limit on parallel runs keeps a run of the built-in agent waiting: the one on all runs, or the one on runs of the same rule. */
export type ParallelRunLimit = "global" | "rule";

export interface RuleSnapshot {
  /** The rule's ID, which outlives the rule here. Absent for "manual" delegations and old history. */
  id?: number;
  name: string;
  /** Absent for "manual" delegations (operator-triggered, not caused by any rule). */
  matchers?: LabelMap;
  /** Name of the agent this delegation was routed to, frozen at match time. Absent when it was routed to a profile, or nothing could handle it. */
  agent?: string;
  /** Name of the profile this delegation was routed to, frozen at match time. Old history also carries it, for the Hermes profiles that came before agents. */
  profile?: string;
  /** Whether the rule (or the manual delegation) had yolo mode on: tool approvals are approved automatically. */
  yolo?: boolean;
  /** The rule's dispatch-timeout override (ms), frozen at match time. Absent: the global timeout applies. */
  dispatchTimeoutMs?: number;
  /** The rule's awaiting-input-timeout override (ms), frozen at match time. Absent: the global timeout applies. */
  awaitingInputTimeoutMs?: number;
  /** The rule's overrides of the turn and token limits, frozen at match time. Absent: the defaults apply. Only runs of the built-in agent are limited. */
  maxTurns?: number;
  maxTokens?: number;
  /** The rule's message template at match time, which is used once the rule is deleted. Absent: the default applied. */
  messageTemplate?: string;
}

/** How Hermano authenticates against an agent: not at all, a bearer token, fixed custom headers, or OAuth2 client credentials. */
export type AgentAuthType = "none" | "bearer" | "headers" | "oauth";

/** An agent's auth as shown by the API. Secrets are never returned, only whether (or which of) them are set. */
export type AgentAuth =
  | { type: "none" }
  | { type: "bearer"; tokenSet: boolean }
  | { type: "headers"; headerNames: string[] }
  | { type: "oauth"; tokenUrl: string; clientId: string; secretSet: boolean; scope: string | null; audience: string | null };

/**
 * An A2A agent delegations are sent to, identified by the URL of its agent
 * card. Exactly one agent is the default: the one rules without an agent,
 * and manual delegations, use. The env-defined agent (`default (env)`) is
 * read-only and always the default.
 */
export interface Agent {
  id: number;
  name: string;
  /** The agent card URL. */
  cardUrl: string;
  auth: AgentAuth;
  isDefault: boolean;
  /** Defined by HERMANO_AGENT_URL / HERMANO_AGENT_TOKEN: read-only, always the default. */
  isEnv: boolean;
  createdAt: number;
  updatedAt: number;
}

/** Auth as submitted when creating or editing an agent. */
export type AgentAuthInput =
  | { type: "none" }
  /** `token` may be omitted when editing an agent that already has a bearer token, to keep it. */
  | { type: "bearer"; token?: string }
  /** Each header's `value` may be omitted when editing, to keep the stored value of the header of the same name. */
  | { type: "headers"; headers: { name: string; value?: string }[] }
  /** OAuth2 client credentials. `clientSecret` may be omitted when editing an agent that already uses them, to keep the stored one. Blank `scope` / `audience` mean unset. */
  | { type: "oauth"; tokenUrl: string; clientId: string; clientSecret?: string; scope?: string; audience?: string };

export interface AgentCreateInput {
  name: string;
  cardUrl: string;
  auth?: AgentAuthInput;
}

export interface AgentUpdateInput {
  name?: string;
  cardUrl?: string;
  /** Omit to keep the current auth as is. */
  auth?: AgentAuthInput;
  /** Only `true` is accepted: the default is changed by making another agent the default. */
  isDefault?: true;
}

/** Whether the agent may call a tool on its own, only after a human approves, or not at all. */
export type ToolPolicy = "allow" | "ask" | "deny";

/** How Hermano authenticates against an MCP server. The credentials themselves are never returned. */
export type McpAuthType = "none" | "bearer" | "headers" | "oauth";

/** An MCP server a profile uses, with the profile's exceptions to its default policy. */
export interface ProfileMcpServer {
  name: string;
  /** Per-tool exceptions exactly as configured, so one naming a tool the server doesn't have can be spotted. */
  toolPolicies: Record<string, ToolPolicy>;
}

/** A profile from the config file: read-only, and fixed until the next restart. */
export interface Profile {
  name: string;
  isDefault: boolean;
  /** Name of the LLM connection it uses. */
  llm: string;
  model: string;
  /** The size of the model's context window, in tokens. */
  contextLimit: number;
  systemPrompt: string;
  defaultPolicy: ToolPolicy;
  mcpServers: ProfileMcpServer[];
}

/** An MCP server from the config file. Its live state is fetched separately, per server. */
export interface McpServerSummary {
  name: string;
  /** As written in the config file: variable references aren't resolved, and any query string is left out. */
  url: string;
  authType: McpAuthType;
}

/** What the config file (HERMANO_CONFIG_FILE) defines. */
export interface ProfilesResponse {
  /** Whether HERMANO_CONFIG_FILE is set at all. */
  configured: boolean;
  profiles: Profile[];
  mcpServers: McpServerSummary[];
}

export interface McpToolSummary {
  name: string;
  description: string;
  /** The server's own read-only hint: informational, it never affects the policy. */
  readOnly: boolean;
  /** The policy that applies to the tool in each profile using the server, by profile name. */
  policies: Record<string, ToolPolicy>;
}

/** Whether an MCP server can be reached right now, and the tools it offers. While "checking", ask again shortly. */
export type McpServerStatus = { status: "checking" } | { status: "reachable"; tools: McpToolSummary[] } | { status: "unreachable"; error: string };

export interface AlertTrigger {
  id: number;
  alertId: number;
  firedAt: number;
  createdAt: number;
}

export interface DelegationRule {
  id: number;
  name: string;
  matchers: LabelMap;
  enabled: boolean;
  /** The agent matching alerts are routed to. With no profile either: the default profile, else the default agent. */
  agentId: number | null;
  /** Name of the profile that handles matching alerts, instead of an agent. It may be missing from the config file. */
  profile: string | null;
  /** Overrides the default message template; null = use the default. */
  messageTemplate: string | null;
  /** Yolo mode: delegations from this rule have their tool approvals approved automatically. */
  yolo: boolean;
  /** Overrides the global dispatch timeout (ms) for delegations from this rule; null = use the global value. */
  dispatchTimeoutMs: number | null;
  /** Overrides the global awaiting-input timeout (ms) for delegations from this rule; null = use the global value. */
  awaitingInputTimeoutMs: number | null;
  /** Overrides the default turn limit for runs of the built-in agent from this rule; null = use the default. */
  maxTurns: number | null;
  /** Overrides the default token limit for runs of the built-in agent from this rule; null = use the default. */
  maxTokens: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface Delegation {
  id: number;
  alertId: number;
  triggerId: number | null;
  ruleId: number | null;
  rule: RuleSnapshot;
  /** Whether tool approvals are being approved automatically: the rule or manual delegation had yolo on, or a user turned it on mid-run. */
  yolo: boolean;
  state: DelegationState;
  /** Why a `pending` or `running` delegation is waiting for its turn, to start or to continue after an answer. Null when it isn't. */
  waitingForSlot: ParallelRunLimit | null;
  outcome: DelegationOutcome | null;
  runId: string | null;
  delegatedAt: number;
  dispatchedAt: number | null;
  completedAt: number | null;
  summary: string | null;
  /** Optional sections of the outcome the agent reported. */
  rootCause: string | null;
  actionsTaken: string[] | null;
  followUp: string | null;
  /** Tokens used so far, as reported by the LLM gateway. Null when nothing was reported, as always for an A2A agent. */
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  /** Whether the gateway left out the usage of some turn: the counts are then too low or, if null, unknown. */
  tokensIncomplete: boolean;
  createdAt: number;
}

/** One piece of a conversation entry. Reasoning is the agent's thinking, shown apart from what it says. */
export type ConversationPart =
  | { type: "text"; text: string }
  | { type: "reasoning"; text: string }
  | { type: "tool_call"; id: string; name: string; args: unknown }
  | { type: "tool_result"; id: string; name: string; result: unknown }
  | HitlRequestPart;

/** A link an MCP server asks the person to open out of band, e.g. to sign in. */
export interface HitlSignIn {
  /** The MCP server that asked. */
  server: string;
  message?: string;
  url: string;
}

/** One tool call awaiting a human decision (Kagent's human-in-the-loop extension). */
export interface HitlTool {
  /** The approval's own ID, which a decision answers. */
  id: string;
  name: string;
  args: unknown;
  /** Set when the call waits on a sign-in: approving it means the person finished at the link. */
  signIn?: HitlSignIn;
}

/** One question an agent asks the person. Without choices it's answered in free text. */
export interface HitlQuestion {
  question: string;
  choices: string[];
  /** Whether more than one choice may be picked. */
  multiple: boolean;
}

/** What an agent that advertises Kagent's human-in-the-loop extension is waiting for. */
export type HitlRequestPart =
  | { type: "approval_request"; tools: HitlTool[]; hint?: string; askedBy?: string }
  | { type: "question_request"; id: string; questions: HitlQuestion[]; askedBy?: string }
  | ({ type: "sign_in_request"; id: string } & HitlSignIn);

/** One decision on a requested tool call; a rejection may say why. */
export interface HitlToolDecision {
  id: string;
  approved: boolean;
  reason?: string;
}

/** A person's complete answer to a human-in-the-loop request. */
export type HitlDecision =
  | { type: "tool_approval"; decisions: HitlToolDecision[] }
  /** One answer (a list of picks) per question, in the order asked. `id` is the question request's: the built-in agent needs it, as it can have several open. */
  | { type: "ask_user"; id?: string | undefined; answers: string[][] }
  | { type: "sign_in"; action: "continue" | "decline" };

/** What an entry in a delegation's conversation is: an A2A message, a note from Hermano, a human's reply to the agent, or a decision on a human-in-the-loop request. */
export type ConversationEntryKind = "message" | "note" | "reply" | "decision";

/** Who an entry is from: Hermano (`user`, the message it sent), the agent, or Hermano itself as a system note. */
export type ConversationRole = "user" | "agent" | "system";

/** One entry of a delegation's stored conversation, oldest first. */
export interface ConversationEntry {
  id: number;
  kind: ConversationEntryKind;
  role: ConversationRole;
  /** Who is responsible for the entry when a person is (e.g. a human reply); null otherwise. */
  author: string | null;
  parts: ConversationPart[];
  /** When Hermano stored the entry: the A2A messages carry no timestamp of their own. */
  at: number;
}

/** The chat view of one delegation: the alert it's about, its progress and what was said. */
export interface DelegationConversation {
  delegation: Delegation;
  alertName: string;
  fingerprint: string;
  entries: ConversationEntry[];
  /** What a person has to answer before the agent continues, each on its own. Empty unless the delegation awaits input; also then if the agent asked in plain text. */
  pendingRequests: HitlRequestPart[];
}

/** The Delegations-log-page projection: a Delegation joined against its parent alert. */
export interface DelegationLogEntry extends Delegation {
  alertName: string;
  fingerprint: string;
  alertActive: boolean;
}

export interface LatestDelegationSummary {
  id: number;
  state: DelegationState;
  /** See Delegation. */
  waitingForSlot: ParallelRunLimit | null;
  outcome: DelegationOutcome | null;
  ruleName: string;
  summary: string | null;
  runId: string | null;
  delegatedAt: number;
  dispatchedAt: number | null;
  completedAt: number | null;
}

export interface AlertListItem {
  id: number;
  fingerprint: string;
  alertName: string;
  severity: string;
  labels: LabelMap;
  annotations: LabelMap;
  generatorUrl: string;
  startsAt: number;
  endsAt: number | null;
  resolvedAt: number | null;
  createdAt: number;
  updatedAt: number;
  timesFired: number;
  firstFiredAt: number | null;
  lastFiredAt: number | null;
  latestDelegation: LatestDelegationSummary | null;
  /** How many episodes (this row included) share this fingerprint, active or resolved — 1 for an alert that has never recurred. */
  episodeCount: number;
}

export interface TimelineEvent {
  at: number;
  label: string;
}

/** A different episode of the same fingerprint — used to link recurrences of the same underlying alert together on the detail page. */
export interface RelatedEpisode {
  id: number;
  startsAt: number;
  resolvedAt: number | null;
  timesFired: number;
  latestDelegationState: DelegationState | null;
  latestDelegationWaitingForSlot: ParallelRunLimit | null;
  latestDelegationOutcome: DelegationOutcome | null;
}

export interface AlertDetail extends AlertListItem {
  triggers: AlertTrigger[];
  delegations: Delegation[];
  timeline: TimelineEvent[];
  /** Other episodes of this same fingerprint, most recent first. */
  relatedEpisodes: RelatedEpisode[];
}

/** Aggregates over delegations. Outcomes are counted for finished delegations only. */
export interface DelegationOutcomeStats {
  outcomeCounts: Record<DelegationOutcome, number>;
  /** `resolved` + `mitigated` + `no_action_needed` as a share (0..1) of all finished delegations; null while none has finished. */
  successRate: number | null;
  /** Delegations whose agent is waiting on a human. */
  awaitingInput: number;
}

export interface OverviewStats extends DelegationOutcomeStats {
  openAlerts: number;
  totalResolved: number;
  activeRules: number;
  totalRules: number;
  undelegatedActive: number;
  failedActive: number;
}

export interface Paginated<T> {
  data: T[];
  total: number;
  page: number;
  pageSize: number;
}

export interface AuthUser {
  id: number;
  name: string | null;
  email: string | null;
}

export interface AuthMe {
  authenticated: boolean;
  user: AuthUser | null;
  oidcEnabled: boolean;
}

export interface WebhookIngestResult {
  created: number;
  updated: number;
  resolved: number;
}

/** A settings-page value alongside whether it's locked to an env var (read-only, env wins). */
export interface LockableField<T> {
  value: T;
  locked: boolean;
}

export interface SettingsResponse {
  general: {
    /** Falls back to this server's own http://127.0.0.1:<port> origin when unset — see the caption shown alongside it. */
    publicUrl: LockableField<string>;
  };
  agent: {
    dispatchTimeoutMs: LockableField<number>;
    /** How long a delegation may wait for a human reply before its task is cancelled. */
    awaitingInputTimeoutMs: LockableField<number>;
    pollIntervalMs: LockableField<number>;
  };
  /** The default limits of the built-in agent's runs. Only set by environment variables. */
  limits: {
    maxTurns: number;
    maxTokens: number;
  };
  messageTemplate: {
    /** The default template in effect: the saved one, else the built-in. */
    value: string;
    /** The built-in template, which "reset" restores. */
    builtIn: string;
  };
  mcp: {
    tokenSet: boolean;
    /** Set via HERMANO_MCP_TOKEN, so it can't be edited here. */
    tokenLocked: boolean;
  };
  oidc: {
    /** Whole-integration lock: the three OIDC env vars are validated all-or-nothing, so there's no useful per-field lock. */
    locked: boolean;
    issuerUrl: string;
    clientId: string;
    clientSecretSet: boolean;
    redirectUrl: string;
  };
  pushover: {
    apiTokenSet: boolean;
    apiTokenLocked: boolean;
    userKeySet: boolean;
    userKeyLocked: boolean;
    notifyOnCompleted: LockableField<boolean>;
  };
}

export interface MessageTemplatePreview {
  alertId: number;
  alertName: string;
  /** The rendered message body; the fixed outcome-reporting footer is appended on top of this when dispatching. */
  message: string;
}

export interface TemplateVariable {
  name: string;
  description: string;
}

export interface SettingsUpdateInput {
  publicUrl?: string | null;
  dispatchTimeoutMs?: number | null;
  awaitingInputTimeoutMs?: number | null;
  pollIntervalMs?: number | null;
  oidcIssuerUrl?: string | null;
  oidcClientId?: string | null;
  oidcClientSecret?: string | null;
  oidcRedirectUrl?: string | null;
  pushoverApiToken?: string | null;
  pushoverUserKey?: string | null;
  pushoverNotifyOnCompleted?: boolean | null;
  mcpToken?: string | null;
  /** null (or blank) resets to the built-in template. */
  messageTemplate?: string | null;
}
