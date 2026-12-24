import type { Delegation, HitlRequest } from "@hermano/shared"
import { ArrowLeft, CheckCheck } from "lucide-react"
import { useEffect, useRef } from "react"
import { Link, useParams } from "react-router"
import { ConversationView } from "@/components/conversation-view"
import { HitlRequestForm } from "@/components/hitl-form"
import { DelegationHeader } from "@/components/delegation-header"
import { DelegationReport } from "@/components/delegation-report"
import { SLOT_REASON } from "@/components/status-badge"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { useLiveDelegation } from "@/lib/delegation-stream"
import { useApproveAllRemaining } from "@/lib/queries"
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

/** How far from the end of the page still counts as being there. */
const AT_END_PX = 120

/** Keeps the end of the page in view as it grows, for as long as the person has scrolled there. */
function useFollowEnd(content: unknown) {
  const atEnd = useRef(false)
  useEffect(() => {
    const update = () => {
      const { scrollHeight, clientHeight, scrollTop } = document.documentElement
      atEnd.current = scrollTop > 0 && scrollHeight - clientHeight - scrollTop < AT_END_PX
    }
    window.addEventListener("scroll", update, { passive: true })
    return () => window.removeEventListener("scroll", update)
  }, [])
  useEffect(() => {
    if (atEnd.current) window.scrollTo({ top: document.documentElement.scrollHeight })
  }, [content])
}

/** Keyed by the delegation, as each has a stream of its own. */
export function DelegationDetailPage() {
  const { id } = useParams()
  return <DelegationDetail key={id} id={Number(id)} />
}

/** Everything about one delegation: its details, the outcome it ended with, and what the agent does and says, as it happens, with what it asks. */
function DelegationDetail({ id }: { id: number }) {
  const { data, live, isPending, error } = useLiveDelegation(id)
  useFollowEnd(live ?? data)

  if (isPending && !data) return <Skeleton className="h-64" />
  if (!data) return <p className="text-sm text-destructive">{error?.message ?? "Delegation not found."}</p>

  const { delegation, entries, pendingRequests } = data
  const running = delegation.state !== "finished"

  return (
    <div className="mx-auto max-w-3xl">
      <Link to="/delegations" className="mb-4 inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
        <ArrowLeft className="size-4" /> Delegations
      </Link>

      <DelegationHeader conversation={data} />

      {delegation.outcome && (
        <div className="mb-8">
          <DelegationReport delegation={delegation} />
        </div>
      )}

      <h2 className="mb-2 text-sm font-semibold text-muted-foreground uppercase">Conversation</h2>
      <ConversationView entries={entries} live={live} />

      {pendingRequests.map((request) => (
        <HitlRequestForm key={requestKey(request)} delegationId={delegation.id} request={request} />
      ))}
      {pendingRequests.length > 1 && <p className="mt-4 text-sm text-muted-foreground">The agent continues once all of these are answered.</p>}

      {running && delegation.state !== "pending" && !delegation.yolo && <ApproveAllButton delegationId={delegation.id} />}

      {running && delegation.state !== "awaiting_input" && !live && <p className="mt-4 text-sm text-muted-foreground">{progressText(delegation)}</p>}
    </div>
  )
}
