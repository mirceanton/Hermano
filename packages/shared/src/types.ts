import type { LabelMap } from "./label-map.js";

/** Where a delegation is in its lifecycle. `finished` is the only terminal state. */
export type DelegationState = "pending" | "running" | "awaiting_input" | "finished";

/** Outcomes the agent reports itself. */
export type AgentDelegationOutcome = "resolved" | "mitigated" | "no_action_needed" | "needs_human" | "failed";

/** Outcomes Hermano sets itself: the agent didn't (or couldn't) report one. */
export type HermanoDelegationOutcome = "timed_out" | "limit_exceeded" | "cancelled" | "dispatch_failed" | "unreported";

/** How a finished delegation ended. Null until the delegation's state is `finished`. */
export type DelegationOutcome = AgentDelegationOutcome | HermanoDelegationOutcome;

/** Which limit on parallel runs keeps a run waiting: the one on all runs, or the one on runs of the same rule. */
export type ParallelRunLimit = "global" | "rule";

export interface RuleSnapshot {
  /** The rule's ID, which outlives the rule here. Absent for "manual" delegations and old history. */
  id?: number;
  name: string;
  /** Absent for "manual" delegations (operator-triggered, not caused by any rule). */
  matchers?: LabelMap;
  /** Only for "manual" delegations: name of the rule whose profile, message template, timeouts and limits were used. */
  basedOn?: string;
  /** Name of the remote agent that handled an old delegation. */
  agent?: string;
  /** Name of the profile this delegation was routed to, frozen at match time. Absent when there was none. The oldest history also carries it, for Hermes profiles. */
  profile?: string;
  /** Whether the rule (or the manual delegation) had yolo mode on: tool approvals are approved automatically. */
  yolo?: boolean;
  /** The rule's dispatch-timeout override (ms), frozen at match time. Absent: the global timeout applies. */
  dispatchTimeoutMs?: number;
  /** The rule's awaiting-input-timeout override (ms), frozen at match time. Absent: the global timeout applies. */
  awaitingInputTimeoutMs?: number;
  /** The rule's overrides of the turn and token limits, frozen at match time. Absent: the defaults apply. */
  maxTurns?: number;
  maxTokens?: number;
  /** The rule's message template at match time, which is used once the rule is deleted. Absent: the default applied. */
  messageTemplate?: string;
}

/** Whether the agent may call a tool on its own, only after a human approves, or not at all. */
export type ToolPolicy = "allow" | "ask" | "deny";

/** A policy for calls whose arguments match. */
export interface ToolRule {
  /** Patterns by argument name, as written in the config file: variable references aren't resolved. */
  when: Record<string, string>;
  policy: ToolPolicy;
}

/** What is configured for a tool: one policy for every call, or rules of which the first that matches a call applies. A call that none matches is denied. */
export type ToolPolicySetting = ToolPolicy | ToolRule[];

/** How Hermano authenticates against an MCP server. The credentials themselves are never returned. */
export type McpAuthType = "none" | "bearer" | "headers" | "oauth";

/** An MCP server a profile uses, with the profile's exceptions to its default policy. */
export interface ProfileMcpServer {
  name: string;
  /** Per-tool exceptions exactly as configured, so one naming a tool the server doesn't have can be spotted. */
  toolPolicies: Record<string, ToolPolicySetting>;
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
  policies: Record<string, ToolPolicySetting>;
}

/** A tool that isn't used because its name, or that of one of its parameters, contains a configured credential. The credential is blanked out in `name`. */
export interface OmittedTool {
  name: string;
  reason: "name" | "parameter";
}

/** Hermano's own tool for exact edits of files, for a server that the config file sets it up for. */
export interface FileEditsSummary {
  /** The name the model is offered it under. */
  name: string;
  /** The server's tools it uses. */
  read: string;
  write: string;
  /** Those of the two that the server doesn't offer. Without them there are no edits. */
  missing: string[];
  /** The policy that applies to edits in each profile using the server, by profile name. */
  policies: Record<string, ToolPolicySetting>;
}

/** Whether an MCP server can be reached right now, and the tools it offers. While "checking", ask again shortly. */
export type McpServerStatus = { status: "checking" } | { status: "reachable"; tools: McpToolSummary[]; omittedTools: OmittedTool[]; fileEdits?: FileEditsSummary } | { status: "unreachable"; error: string };

export interface AlertTrigger {
  id: number;
  alertId: number;
  firedAt: number;
  createdAt: number;
}

/** What a user decides about a delegation rule. */
export interface RuleInput {
  name: string;
  matchers: LabelMap;
  enabled: boolean;
  /** Name of the profile that handles matching alerts; null = the default one. It may be missing from the config file. */
  profile: string | null;
  /** Overrides the default message template; null = use the default. */
  messageTemplate: string | null;
  /** Yolo mode: delegations from this rule have their tool approvals approved automatically. */
  yolo: boolean;
  /** Overrides the global dispatch timeout (ms) for delegations from this rule; null = use the global value. */
  dispatchTimeoutMs: number | null;
  /** Overrides the global awaiting-input timeout (ms) for delegations from this rule; null = use the global value. */
  awaitingInputTimeoutMs: number | null;
  /** Overrides the default turn limit for runs from this rule; null = use the default. */
  maxTurns: number | null;
  /** Overrides the default token limit for runs from this rule; null = use the default. */
  maxTokens: number | null;
}

/** A new rule. What is left out gets its default. */
export type RuleCreateInput = Pick<RuleInput, "name" | "matchers"> & Partial<RuleInput>;

/** A change to a rule. What is left out stays as it is. */
export type RuleUpdateInput = Partial<RuleInput>;

export interface DelegationRule extends RuleInput {
  id: number;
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
  /** The ID of the task on the remote agent that handled an old delegation. */
  runId: string | null;
  delegatedAt: number;
  dispatchedAt: number | null;
  completedAt: number | null;
  summary: string | null;
  /** Optional sections of the outcome the agent reported. */
  rootCause: string | null;
  actionsTaken: string[] | null;
  followUp: string | null;
  /** Tokens used so far, as reported by the LLM gateway. Null when nothing was reported. */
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
  | HitlRequest
  | SignInRequestPart;

/** A link that a remote agent asked the person to open, e.g. to sign in. Only in old conversations. */
export interface HitlSignIn {
  /** The MCP server that asked. */
  server: string;
  message?: string;
  url: string;
}

/** One tool call awaiting a human decision. */
export interface HitlTool {
  /** The approval's own ID, which a decision answers. */
  id: string;
  name: string;
  args: unknown;
  /** Set when the call also waited for the person to sign in. Only in old conversations. */
  signIn?: HitlSignIn;
}

/** One question an agent asks the person. Without choices it's answered in free text. */
export interface HitlQuestion {
  question: string;
  choices: string[];
  /** Whether more than one choice may be picked. */
  multiple: boolean;
}

/** What the agent asks a person. `hint` and `askedBy` (a subagent) are only in old conversations. */
export type HitlRequest =
  | { type: "approval_request"; tools: HitlTool[]; hint?: string; askedBy?: string }
  | { type: "question_request"; id: string; questions: HitlQuestion[]; askedBy?: string };

/** A remote agent's request to sign in at a link. Only in old conversations. */
export type SignInRequestPart = { type: "sign_in_request"; id: string } & HitlSignIn;

/** One decision on a requested tool call; a rejection may say why. */
export interface HitlToolDecision {
  id: string;
  approved: boolean;
  reason?: string;
}

/** A person's complete answer to a human-in-the-loop request. */
export type HitlDecision =
  | { type: "tool_approval"; decisions: HitlToolDecision[] }
  /** One answer (a list of picks) per question, in the order asked. `id` is the question request's, as several can be open. */
  | { type: "ask_user"; id: string; answers: string[][] };

/** What an entry in a delegation's conversation is: a message to or from the agent, a note from Hermano, a person's decision on a request or answer to it, or (only in old conversations) a person's free-text reply. */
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
  /** When Hermano stored the entry. */
  at: number;
}

/** The view of one delegation: the alert it's about, its progress and what was said. */
export interface DelegationConversation {
  delegation: Delegation;
  alertName: string;
  fingerprint: string;
  /** Whether the alert is still firing. */
  alertActive: boolean;
  entries: ConversationEntry[];
  /** What a person has to answer before the agent continues, each on its own. Empty unless the delegation awaits input. */
  pendingRequests: HitlRequest[];
}

/** A turn of the model while it is being written. It isn't part of the conversation until it is complete. */
export interface LiveTurn {
  reasoning: string;
  text: string;
  /** The names of the tools it calls; empty for one that isn't known. */
  tools: string[];
}

/** One message of a delegation's event stream. The first has everything there is, later ones only what changed. */
export interface DelegationStreamUpdate {
  conversation?: DelegationConversation;
  /** The turn being written; null when there is none (anymore). With `append`, the texts continue those sent before. */
  live?: (LiveTurn & { append: boolean }) | null;
}

/** The Delegations-log-page projection: a Delegation joined against its parent alert. */
export interface DelegationLogEntry extends Delegation {
  alertName: string;
  fingerprint: string;
  alertActive: boolean;
}

/** What an agent waits for a person to decide, with what is needed to decide it without opening the delegation. */
export interface PendingInput {
  /** Each is answered on its own. The agent continues once all of them are. */
  requests: HitlRequest[];
  /** What the agent said in the turn that asks, if anything. */
  explanation: string | null;
  /** When the run is given up unless everything is answered by then. */
  answerBy: number;
}

export interface LatestDelegationSummary {
  id: number;
  /** The rule that caused it; null for a manual delegation, or if the rule has been deleted. */
  ruleId: number | null;
  state: DelegationState;
  /** See Delegation. */
  waitingForSlot: ParallelRunLimit | null;
  outcome: DelegationOutcome | null;
  ruleName: string;
  summary: string | null;
  followUp: string | null;
  /** The tool the agent called last, by the name it is offered under. Null once finished, and until it calls one. */
  lastTool: string | null;
  /** Null unless the state is `awaiting_input`. */
  pendingInput: PendingInput | null;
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

/**
 * What became of a resolved alert, by its latest delegation: the agent dealt with it (a `successful` outcome),
 * it was delegated but the agent didn't deal with it, or it was never delegated.
 */
export type AlertHandling = "agent" | "unsolved" | "not_delegated";

/** What the list of resolved alerts can be sorted by. */
export type AlertHistorySort = "alert" | "outcome" | "resolved" | "lasted";

/** A page of resolved alerts, with how many of those that pass the other filters were handled in which way. */
export interface AlertHistoryPage extends Paginated<AlertListItem> {
  handlingCounts: Record<AlertHandling, number>;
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

/** Where delegating an alert by hand sends it, unless another profile is chosen. */
export interface ManualRoute {
  /** The profile of the rule, else the default one; null when there is neither. One that a rule names may be missing from the config file. */
  profile: string | null;
  /** The rule that matches the alert, whose message template, timeouts and limits are used with `profile`. A disabled one only counts when no enabled one matches. */
  rule: { name: string; enabled: boolean } | null;
}

export interface AlertDetail extends AlertListItem {
  triggers: AlertTrigger[];
  delegations: Delegation[];
  timeline: TimelineEvent[];
  /** Other episodes of this same fingerprint, most recent first. */
  relatedEpisodes: RelatedEpisode[];
  manualRoute: ManualRoute;
}

/** Aggregates over delegations. Outcomes are counted for finished delegations only. */
export interface DelegationOutcomeStats {
  outcomeCounts: Record<DelegationOutcome, number>;
  /** The successful ones (see OUTCOME_FACTS) as a share (0..1) of all finished delegations; null while none has finished. */
  successRate: number | null;
  /** Delegations whose agent is waiting on a human. */
  awaitingInput: number;
}

/** Tokens and run time of a set of runs. Run time is what the agent worked, without waits for a person or a slot. */
export interface RunUsage {
  /** Runs that were started, finished or not. */
  runs: number;
  /** Null when no run reported any. */
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  /** Over the finished runs; null if none of them reported tokens. */
  avgTokensPerRun: number | null;
  /** Whether the usage of some run is (partly) unknown, so that the token counts are too low. */
  tokensIncomplete: boolean;
  /** The same for the finished runs alone, so that the average is too low. */
  avgTokensIncomplete: boolean;
  /** Of finished runs, except those ended by an upgrade of Hermano, whose run time is unknown. */
  totalRunTimeMs: number;
  /** Null while no run has finished. */
  avgRunTimeMs: number | null;
}

export interface RuleUsage extends RunUsage {
  /** Identifies the rule, also once it is renamed or deleted. */
  key: string;
  /** "manual" for manual delegations. */
  ruleName: string;
}

export interface UsageStats {
  total: RunUsage;
  byRule: RuleUsage[];
}

export interface OverviewStats extends DelegationOutcomeStats {
  usage: UsageStats;
  openAlerts: number;
  totalResolved: number;
  activeRules: number;
  totalRules: number;
  undelegatedActive: number;
  /** Active alerts whose latest delegation ended with an outcome that needs attention (see OUTCOME_FACTS), which is more than `failed`. */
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
    /** How long a delegation may wait for a human reply before its run is given up. */
    awaitingInputTimeoutMs: LockableField<number>;
  };
  /** The default limits of runs. Only set by environment variables. */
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
  /** The rendered message, as the agent gets it. */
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
  oidcIssuerUrl?: string | null;
  oidcClientId?: string | null;
  oidcClientSecret?: string | null;
  oidcRedirectUrl?: string | null;
  pushoverApiToken?: string | null;
  pushoverUserKey?: string | null;
  pushoverNotifyOnCompleted?: boolean | null;
  /** null (or blank) resets to the built-in template. */
  messageTemplate?: string | null;
}
