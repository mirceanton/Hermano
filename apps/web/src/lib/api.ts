import type {
  AlertDetail,
  AlertHandling,
  AlertHistoryPage,
  AlertHistorySort,
  AlertListItem,
  AuthMe,
  DelegationConversation,
  HitlDecision,
  DelegationLogEntry,
  DelegationOutcome,
  DelegationRule,
  DelegationState,
  McpServerStatus,
  MessageTemplatePreview,
  OverviewStats,
  Paginated,
  ProfilesResponse,
  RuleCreateInput,
  RuleUpdateInput,
  SettingsResponse,
  SettingsUpdateInput,
  TemplateVariable,
} from "@hermano/shared"

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, init)
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null
    throw new Error(body?.error ?? `Request to ${path} failed with status ${res.status}`)
  }
  if (res.status === 204) return undefined as T
  return res.json() as Promise<T>
}

export function fetchOverview(): Promise<OverviewStats> {
  return request<OverviewStats>("/api/overview")
}

/** Every firing alert. */
export function fetchFiringAlerts(): Promise<Paginated<AlertListItem>> {
  return request<Paginated<AlertListItem>>("/api/alerts?status=firing")
}

export interface AlertHistoryFilters {
  page?: number
  severity?: string | undefined
  search?: string | undefined
  handling?: AlertHandling | undefined
  sort?: AlertHistorySort
  order?: "asc" | "desc"
}

/** A page of the alerts that have resolved. */
export function fetchAlertHistory(filters: AlertHistoryFilters = {}): Promise<AlertHistoryPage> {
  const params = new URLSearchParams({ status: "resolved" })
  for (const [name, value] of Object.entries(filters)) if (value) params.set(name, String(value))
  return request<AlertHistoryPage>(`/api/alerts?${params.toString()}`)
}

export function fetchAlert(id: number): Promise<AlertDetail> {
  return request<AlertDetail>(`/api/alerts/${id}`)
}

export interface DelegateOptions {
  /** Approve the agent's tool approvals automatically. */
  yolo?: boolean
  /** The profile to use instead of the one the server picks (the alert's `manualRoute`). */
  profile?: string
}

/** Delegates an alert by hand. */
export function delegateAlert(id: number, options: DelegateOptions = {}): Promise<AlertDetail> {
  return request<AlertDetail>(`/api/alerts/${id}/delegate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(options),
  })
}

export function cancelDelegation(id: number): Promise<AlertDetail> {
  return request<AlertDetail>(`/api/alerts/${id}/delegation/cancel`, { method: "POST" })
}

export interface DelegationFilters {
  page?: number
  status?: DelegationState | DelegationOutcome
  search?: string
}

export function fetchDelegations(filters: DelegationFilters = {}): Promise<Paginated<DelegationLogEntry>> {
  const params = new URLSearchParams()
  if (filters.page) params.set("page", String(filters.page))
  if (filters.status) params.set("status", filters.status)
  if (filters.search) params.set("search", filters.search)
  const query = params.toString()
  return request<Paginated<DelegationLogEntry>>(`/api/delegations${query ? `?${query}` : ""}`)
}

export function fetchDelegationConversation(id: number): Promise<DelegationConversation> {
  return request<DelegationConversation>(`/api/delegations/${id}/conversation`)
}

/** Approves the tool approval the agent is waiting on, if any, and every later one in the run; returns the updated conversation. */
export function approveAllRemaining(id: number): Promise<DelegationConversation> {
  return request<DelegationConversation>(`/api/delegations/${id}/approve-all`, { method: "POST" })
}

/** Answers the structured request (tool approval, question) the agent is waiting on; returns the updated conversation. */
export function submitDecision(id: number, decision: HitlDecision): Promise<DelegationConversation> {
  return request<DelegationConversation>(`/api/delegations/${id}/decision`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(decision),
  })
}

export function fetchRules(): Promise<DelegationRule[]> {
  return request<DelegationRule[]>("/api/rules")
}

export function createRule(input: RuleCreateInput): Promise<DelegationRule> {
  return request<DelegationRule>("/api/rules", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  })
}

export function updateRule(id: number, patch: RuleUpdateInput): Promise<DelegationRule> {
  return request<DelegationRule>(`/api/rules/${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  })
}

export function deleteRule(id: number): Promise<void> {
  return request<void>(`/api/rules/${id}`, { method: "DELETE" })
}

export function fetchProfiles(signal?: AbortSignal): Promise<ProfilesResponse> {
  return request<ProfilesResponse>("/api/profiles", { signal })
}

/** An MCP server's live status and tools; "checking" until the server has them. */
export function fetchMcpServerStatus(name: string, signal?: AbortSignal): Promise<McpServerStatus> {
  return request<McpServerStatus>(`/api/mcp-servers/${encodeURIComponent(name)}/status`, { signal })
}

/** Starts checking an MCP server again, even if it was checked just now. */
export function recheckMcpServer(name: string): Promise<McpServerStatus> {
  return request<McpServerStatus>(`/api/mcp-servers/${encodeURIComponent(name)}/status`, { method: "POST" })
}

export function fetchAuthMe(): Promise<AuthMe> {
  return request<AuthMe>("/api/auth/me")
}

export function logout(): Promise<void> {
  return request<void>("/auth/logout", { method: "POST" })
}

export function fetchSettings(): Promise<SettingsResponse> {
  return request<SettingsResponse>("/api/settings")
}

export function updateSettings(patch: SettingsUpdateInput): Promise<SettingsResponse> {
  return request<SettingsResponse>("/api/settings", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  })
}

export function fetchTemplateVariables(): Promise<TemplateVariable[]> {
  return request<TemplateVariable[]>("/api/message-template/variables")
}

export function previewMessageTemplate(input: { template: string; alertId?: number; ruleName?: string }): Promise<MessageTemplatePreview> {
  return request<MessageTemplatePreview>("/api/message-template/preview", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  })
}
