import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import type { AgentCreateInput, AgentUpdateInput, DelegationConversation, HitlDecision, LabelMap, SettingsUpdateInput } from "@hermano/shared"
import {
  cancelDelegation,
  createAgent,
  createRule,
  approveAllRemaining,
  delegateAlert,
  deleteAgent,
  deleteRule,
  fetchAlert,
  fetchAlerts,
  fetchAuthMe,
  fetchDelegationConversation,
  fetchDelegations,
  fetchMcpServerStatus,
  fetchOverview,
  fetchProfiles,
  fetchAgents,
  fetchRules,
  fetchSettings,
  fetchTemplateVariables,
  logout,
  previewMessageTemplate,
  recheckMcpServer,
  replyToDelegation,
  submitDecision,
  updateAgent,
  updateRule,
  updateSettings,
  type AlertFilters,
  type DelegationFilters,
} from "./api"

const REFETCH_INTERVAL_MS = 10_000
const CHECKING_INTERVAL_MS = 500

export function useAuthMe() {
  return useQuery({
    queryKey: ["auth", "me"],
    queryFn: fetchAuthMe,
    retry: false,
  })
}

export function useLogout() {
  return useMutation({
    mutationFn: logout,
    onSuccess: () => {
      window.location.href = "/auth/login"
    },
  })
}

/** The config file is only read at startup, so there's nothing to poll for. */
export function useProfiles() {
  return useQuery({
    queryKey: ["profiles"],
    queryFn: ({ signal }) => fetchProfiles(signal),
  })
}

/** An MCP server's live status, polled only while it's being checked: every check opens a new session on the server. */
export function useMcpServerStatus(name: string) {
  return useQuery({
    queryKey: ["mcp-servers", name],
    queryFn: ({ signal }) => fetchMcpServerStatus(name, signal),
    refetchInterval: (query) => (query.state.data?.status === "checking" ? CHECKING_INTERVAL_MS : false),
    refetchOnWindowFocus: false,
  })
}

export function useRecheckMcpServer(name: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: () => recheckMcpServer(name),
    // A status still being fetched is from before this check, and must not overwrite its result.
    onMutate: () => queryClient.cancelQueries({ queryKey: ["mcp-servers", name] }),
    onSuccess: (status) => queryClient.setQueryData(["mcp-servers", name], status),
  })
}

export function useOverview() {
  return useQuery({
    queryKey: ["overview"],
    queryFn: fetchOverview,
    refetchInterval: REFETCH_INTERVAL_MS,
  })
}

export function useAlerts(filters: AlertFilters = {}) {
  return useQuery({
    queryKey: ["alerts", filters],
    queryFn: () => fetchAlerts(filters),
    refetchInterval: REFETCH_INTERVAL_MS,
  })
}

export function useAlert(id: number) {
  return useQuery({
    queryKey: ["alerts", id],
    queryFn: () => fetchAlert(id),
    enabled: Number.isFinite(id),
    refetchInterval: REFETCH_INTERVAL_MS,
  })
}

function useInvalidateAlert(id: number) {
  const queryClient = useQueryClient()
  return () => {
    void queryClient.invalidateQueries({ queryKey: ["alerts", id] })
    void queryClient.invalidateQueries({ queryKey: ["alerts"] })
    void queryClient.invalidateQueries({ queryKey: ["overview"] })
    void queryClient.invalidateQueries({ queryKey: ["delegations"] })
  }
}

export function useDelegateAlert(id: number) {
  const invalidate = useInvalidateAlert(id)
  return useMutation({
    mutationFn: (yolo?: boolean) => delegateAlert(id, yolo ?? false),
    onSuccess: invalidate,
  })
}

export function useCancelDelegation(id: number) {
  const invalidate = useInvalidateAlert(id)
  return useMutation({
    mutationFn: () => cancelDelegation(id),
    onSuccess: invalidate,
  })
}

export function useDelegations(filters: DelegationFilters = {}) {
  return useQuery({
    queryKey: ["delegations", filters],
    queryFn: () => fetchDelegations(filters),
    refetchInterval: REFETCH_INTERVAL_MS,
  })
}

/** A delegation's chat view, refreshed while the delegation is still running and left alone once it has finished. */
export function useDelegationConversation(id: number) {
  return useQuery({
    queryKey: ["delegations", "conversation", id],
    queryFn: () => fetchDelegationConversation(id),
    enabled: Number.isFinite(id),
    refetchInterval: (query) => (query.state.data?.delegation.state === "finished" ? false : REFETCH_INTERVAL_MS),
  })
}

/** Responding to an agent resumes its delegation: show the updated conversation and refresh everything that reflects the state. */
function useConversationMutation<T>(id: number, mutationFn: (variables: T) => Promise<DelegationConversation>) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn,
    onSuccess: (conversation) => {
      queryClient.setQueryData(["delegations", "conversation", id], conversation)
      void queryClient.invalidateQueries({ queryKey: ["delegations"] })
      void queryClient.invalidateQueries({ queryKey: ["alerts"] })
      void queryClient.invalidateQueries({ queryKey: ["overview"] })
    },
  })
}

export function useReplyToDelegation(id: number) {
  return useConversationMutation(id, (text: string) => replyToDelegation(id, text))
}

export function useApproveAllRemaining(id: number) {
  return useConversationMutation(id, () => approveAllRemaining(id))
}

export function useSubmitDecision(id: number) {
  return useConversationMutation(id, (decision: HitlDecision) => submitDecision(id, decision))
}

export function useRules() {
  return useQuery({
    queryKey: ["rules"],
    queryFn: fetchRules,
    refetchInterval: REFETCH_INTERVAL_MS,
  })
}

export function useCreateRule() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (input: { name: string; matchers: LabelMap; enabled: boolean; agentId: number | null; profile: string | null; messageTemplate: string | null; yolo: boolean; dispatchTimeoutMs: number | null; awaitingInputTimeoutMs: number | null; maxTurns: number | null; maxTokens: number | null }) => createRule(input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["rules"] })
    },
  })
}

export function useUpdateRule() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({
      id,
      patch,
    }: {
      id: number
      patch: Partial<{ name: string; matchers: LabelMap; enabled: boolean; agentId: number | null; profile: string | null; messageTemplate: string | null; yolo: boolean; dispatchTimeoutMs: number | null; awaitingInputTimeoutMs: number | null; maxTurns: number | null; maxTokens: number | null }>
    }) => updateRule(id, patch),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["rules"] })
    },
  })
}

export function useDeleteRule() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (id: number) => deleteRule(id),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["rules"] })
    },
  })
}

export function useAgents() {
  return useQuery({
    queryKey: ["agents"],
    queryFn: fetchAgents,
  })
}

export function useCreateAgent() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (input: AgentCreateInput) => createAgent(input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["agents"] })
    },
  })
}

export function useUpdateAgent() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ id, patch }: { id: number; patch: AgentUpdateInput }) => updateAgent(id, patch),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["agents"] })
    },
  })
}

export function useDeleteAgent() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (id: number) => deleteAgent(id),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["agents"] })
    },
  })
}

export function useSettings() {
  return useQuery({
    queryKey: ["settings"],
    queryFn: fetchSettings,
  })
}

export function useUpdateSettings() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (patch: SettingsUpdateInput) => updateSettings(patch),
    onSuccess: (data) => {
      queryClient.setQueryData(["settings"], data)
    },
  })
}

export function useTemplateVariables() {
  return useQuery({
    queryKey: ["message-template", "variables"],
    queryFn: fetchTemplateVariables,
    staleTime: Infinity,
  })
}

/** Renders `template` against a real alert; the server falls back to the latest alert when alertId is unset. */
export function useTemplatePreview(input: { template: string; alertId?: number; ruleName?: string }) {
  return useQuery({
    queryKey: ["message-template", "preview", input],
    queryFn: () => previewMessageTemplate(input),
    retry: false,
  })
}
