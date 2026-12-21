import type { LabelMap } from "./label-map.js";

/** Where a delegation is in its lifecycle. `finished` is the only terminal state. */
export type DelegationState = "pending" | "running" | "awaiting_input" | "finished";

/** Outcomes the agent reports itself. */
export type AgentDelegationOutcome = "resolved" | "mitigated" | "no_action_needed" | "needs_human" | "failed";

/** Outcomes Hermano sets when the agent didn't (or couldn't) report one. */
export type HermanoDelegationOutcome = "timed_out" | "cancelled" | "dispatch_failed" | "unreported";

/** How a finished delegation ended. Null until the delegation's state is `finished`. */
export type DelegationOutcome = AgentDelegationOutcome | HermanoDelegationOutcome;

export interface RuleSnapshot {
  name: string;
  /** Absent for "manual" delegations (operator-triggered, not caused by any rule). */
  matchers?: LabelMap;
  /** Name of the agent profile this delegation was routed to, frozen at match time. Absent when it went to the default agent endpoint (Settings → Agent). */
  profile?: string;
}

/**
 * A named A2A agent a delegation rule can route to, identified by the URL of
 * its agent card. Rules with no profile use the default endpoint configured
 * under Settings → Agent.
 */
export interface HermesProfile {
  id: number;
  name: string;
  url: string;
  /** Never the actual token — just whether one is configured for this profile. */
  apiKeySet: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface HermesProfileCreateInput {
  name: string;
  /** The agent card URL. */
  url: string;
  apiKey?: string | null;
}

export interface HermesProfileUpdateInput {
  name?: string;
  url?: string;
  /** A new token to store, or null to clear the stored one. Omit to keep it as is. */
  apiKey?: string | null;
}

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
  /** The agent profile matching alerts are routed to; null = the default agent endpoint. */
  profileId: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface Delegation {
  id: number;
  alertId: number;
  triggerId: number | null;
  ruleId: number | null;
  rule: RuleSnapshot;
  state: DelegationState;
  outcome: DelegationOutcome | null;
  runId: string | null;
  delegatedAt: number;
  dispatchedAt: number | null;
  completedAt: number | null;
  summary: string | null;
  createdAt: number;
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
  latestDelegationOutcome: DelegationOutcome | null;
}

export interface AlertDetail extends AlertListItem {
  triggers: AlertTrigger[];
  delegations: Delegation[];
  timeline: TimelineEvent[];
  /** Other episodes of this same fingerprint, most recent first. */
  relatedEpisodes: RelatedEpisode[];
}

export interface OverviewStats {
  openAlerts: number;
  totalResolved: number;
  dispatched: number;
  completed: number;
  failed: number;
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
    agentUrl: LockableField<string>;
    /** Never the actual key — just whether one is currently configured (env or DB). */
    agentApiKeySet: boolean;
    agentApiKeyLocked: boolean;
    dispatchTimeoutMs: LockableField<number>;
    pollIntervalMs: LockableField<number>;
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

export interface SettingsUpdateInput {
  publicUrl?: string | null;
  hermesAgentUrl?: string | null;
  hermesAgentApiKey?: string | null;
  hermesDispatchTimeoutMs?: number | null;
  hermesPollIntervalMs?: number | null;
  oidcIssuerUrl?: string | null;
  oidcClientId?: string | null;
  oidcClientSecret?: string | null;
  oidcRedirectUrl?: string | null;
  pushoverApiToken?: string | null;
  pushoverUserKey?: string | null;
  pushoverNotifyOnCompleted?: boolean | null;
}
