import type { Delegation, HitlRequest } from "@hermano/shared"
import { ArrowLeft, CheckCheck } from "lucide-react"
import { Link, useParams } from "react-router"
import { ConversationView } from "@/components/conversation-view"
import { HitlRequestForm } from "@/components/hitl-form"
import { DelegationReport, DelegationTokens } from "@/components/delegation-report"
import { SLOT_REASON, StatusBadge } from "@/components/status-badge"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { agentNameOf } from "@/lib/format"
import { useApproveAllRemaining, useDelegationConversation } from "@/lib/queries"
import { YOLO_WARNING } from "@/lib/yolo"

/** Approves what the agent is waiting on, if it's a tool approval, and everything it asks to approve for the rest of the run. */
function ApproveAllButton({ delegationId }: { delegationId: number }) {
  const approveAll = useApproveAllRemaining(delegationId)
  return (
    <div className="mt-4 flex items-center gap-3">
      <Button
        variant="outline"
        disabled={approveAll.isPending}
        onClick={() => {
          if (window.confirm(`Approve this and every later tool approval in this run without asking again? Questions still wait for you. ${YOLO_WARNING}`)) {
            approveAll.mutate()
          }
        }}
      >
        <CheckCheck className="size-4" /> Approve all remaining
      </Button>
      {approveAll.isError && <p className="text-sm text-destructive">{approveAll.error.message}</p>}
    </div>
  )
}

/** Identifies a request, so that answering one leaves what was filled in for the others alone. */
function requestKey(request: HitlRequest): string {
  return `${request.type}:${request.type === "approval_request" ? request.tools.map((tool) => tool.id).join() : request.id}`
}

/** What a delegation that isn't waiting for a person is doing. */
function progressText({ state, waitingForSlot }: Delegation): string {
  if (waitingForSlot) return `${state === "pending" ? "Queued: the run starts" : "Waiting to continue: the run goes on"} when it is its turn. ${SLOT_REASON[waitingForSlot]}`
  return state === "pending" ? "Starting." : "Still running."
}

/** The chat view of one delegation: what Hermano sent, what the agent did and said, and the outcome it ended with. */
export function DelegationChatPage() {
  const { id } = useParams()
  const { data, isPending, error } = useDelegationConversation(Number(id))

  if (isPending) return <Skeleton className="h-64" />
  if (error || !data) return <p className="text-sm text-destructive">{error?.message ?? "Delegation not found."}</p>

  const { delegation, entries, pendingRequests, alertName } = data
  const running = delegation.state !== "finished"

  return (
    <div className="mx-auto max-w-3xl">
      <Link to={`/alerts/${delegation.alertId}`} className="mb-4 inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
        <ArrowLeft className="size-4" /> {alertName}
      </Link>
      <div className="mb-6 flex flex-wrap items-center gap-2">
        <h1 className="text-xl font-semibold">Conversation</h1>
        <StatusBadge state={delegation.state} outcome={delegation.outcome} waitingForSlot={delegation.waitingForSlot} />
        <span className="text-sm text-muted-foreground">
          via {delegation.rule.name === "manual" ? "manual delegation" : delegation.rule.name}
          {agentNameOf(delegation.rule) && ` → ${agentNameOf(delegation.rule)}`}
        </span>
      </div>

      <ConversationView entries={entries} />

      {pendingRequests.map((request) => (
        <HitlRequestForm key={requestKey(request)} delegationId={delegation.id} request={request} />
      ))}
      {pendingRequests.length > 1 && <p className="mt-4 text-sm text-muted-foreground">The agent continues once all of these are answered.</p>}

      {running && delegation.state !== "pending" && !delegation.yolo && <ApproveAllButton delegationId={delegation.id} />}
      {running && delegation.yolo && <p className="mt-4 text-sm text-muted-foreground">Yolo mode is on: tool approvals are approved automatically.</p>}

      {running && delegation.state !== "awaiting_input" && (
        <p className="mt-4 text-sm text-muted-foreground">{progressText(delegation)} This updates automatically.</p>
      )}

      {delegation.outcome ? (
        <div className="mt-8 border-t pt-4">
          <DelegationReport delegation={delegation} />
        </div>
      ) : (
        <div className="mt-4">
          <DelegationTokens delegation={delegation} />
        </div>
      )}
    </div>
  )
}
