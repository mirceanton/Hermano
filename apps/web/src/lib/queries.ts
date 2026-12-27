import { keepPreviousData, queryOptions, useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query"
import type { DelegationConversation, HitlDecision, RuleUpdateInput, SettingsUpdateInput } from "@hermano/shared"
import {
  cancelDelegation,
  createRule,
  approveAllRemaining,
  delegateAlert,
  deleteRule,
  fetchAlert,
  fetchAlertHistory,
  fetchFiringAlerts,
  fetchAuthMe,
  fetchDelegationConversation,
  fetchDelegations,
  fetchMcpServerStatus,
  fetchOverview,
  fetchProfiles,
  fetchRules,
  fetchSettings,
  fetchTemplateVariables,
  logout,
  previewMessageTemplate,
  recheckMcpServer,
  submitDecision,
  updateRule,
  updateSettings,
  type AlertHistoryFilters,
  type DelegateOptions,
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
function mcpServerStatusOptions(name: string) {
  return queryOptions({
    queryKey: ["mcp-servers", name],
    queryFn: ({ signal }) => fetchMcpServerStatus(name, signal),
    refetchInterval: (query) => (query.state.data?.status === "checking" ? CHECKING_INTERVAL_MS : false),
    refetchOnWindowFocus: false,
  })
}

export function useMcpServerStatus(name: string) {
  return useQuery(mcpServerStatusOptions(name))
}

/** The status of each server, in the order of the names; undefined until it is known. */
export function useMcpServerStatuses(names: string[]) {
  return useQueries({ queries: names.map(mcpServerStatusOptions) }).map(({ data }) => data)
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

export function useFiringAlerts() {
  return useQuery({
    queryKey: ["alerts", "firing"],
    queryFn: fetchFiringAlerts,
    refetchInterval: REFETCH_INTERVAL_MS,
  })
}

export function useAlertHistory(filters: AlertHistoryFilters = {}) {
  return useQuery({
    queryKey: ["alerts", "history", filters],
    queryFn: () => fetchAlertHistory(filters),
    refetchInterval: REFETCH_INTERVAL_MS,
    // While another page or filter loads, the list stays as it was.
    placeholderData: keepPreviousData,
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
    mutationFn: (options?: DelegateOptions) => delegateAlert(id, options),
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
    // While another page or filter loads, the list stays as it was.
    placeholderData: keepPreviousData,
  })
}

export function conversationKey(id: number) {
  return ["delegations", "conversation", id]
}

/** A delegation's conversation. With `refresh`, it is asked for again regularly until the delegation has finished. */
export function useDelegationConversation(id: number, refresh: boolean) {
  return useQuery({
    queryKey: conversationKey(id),
    queryFn: () => fetchDelegationConversation(id),
    enabled: Number.isFinite(id),
    refetchInterval: (query) => (!refresh || query.state.data?.delegation.state === "finished" ? false : REFETCH_INTERVAL_MS),
  })
}

/** Responding to the agent resumes its delegation: show the updated conversation and refresh everything that reflects the state. */
function useConversationMutation<T>(id: number, mutationFn: (variables: T) => Promise<DelegationConversation>) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn,
    onSuccess: (conversation) => {
      queryClient.setQueryData(conversationKey(id), conversation)
      void queryClient.invalidateQueries({ queryKey: ["delegations"] })
      void queryClient.invalidateQueries({ queryKey: ["alerts"] })
      void queryClient.invalidateQueries({ queryKey: ["overview"] })
    },
  })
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
    mutationFn: createRule,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["rules"] })
    },
  })
}

export function useUpdateRule() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ id, patch }: { id: number; patch: RuleUpdateInput }) => updateRule(id, patch),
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
