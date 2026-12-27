import type { Delegation } from "@hermano/shared"
import { useEffect, useRef } from "react"
import { Link, useParams } from "react-router"
import { ApproveAll } from "@/components/alert/approve-all"
import { ConversationView } from "@/components/conversation-view"
import { Decision } from "@/components/decision"
import { DelegationFacts } from "@/components/delegation-header"
import { DelegationReport } from "@/components/delegation-report"
import { DelegationStatusText, SLOT_REASON } from "@/components/outcome-text"
import { Button } from "@/components/ui/button"
import { Panel, PanelTitle } from "@/components/ui/panel"
import { Skeleton } from "@/components/ui/skeleton"
import { useLiveDelegation } from "@/lib/delegation-stream"

const LINK = "font-medium underline decoration-input underline-offset-[3px] hover:decoration-current"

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

/** Everything about one run: its details, the outcome it ended with, and what the agent does and says, as it happens, with what it asks. */
function DelegationDetail({ id }: { id: number }) {
  const { data, live, isPending, error } = useLiveDelegation(id)
  const title = useRef<HTMLHeadingElement>(null)
  const decision = useRef<HTMLDivElement>(null)
  useFollowEnd(live ?? data)

  if (isPending && !data && !error && Number.isFinite(id)) return <Skeleton className="h-64" />
  if (!data) {
    return (
      <div>
        <Link to="/delegations" className={LINK}>
          All runs
        </Link>
        <p className="mt-3 text-destructive">{error?.message ?? "Run not found."}</p>
      </div>
    )
  }

  const { delegation, alertName, alertActive, entries, pendingRequests } = data
  const running = delegation.state !== "finished"
  const focusTitle = () => title.current?.focus({ preventScroll: true })

  return (
    <div>
      <div className="mb-3 flex items-baseline justify-between gap-5">
        <Link to={`/alerts/${delegation.alertId}`} className={LINK}>
          Back to the alert
        </Link>
        <Link to="/delegations" className={LINK}>
          All runs
        </Link>
      </div>

      <Panel className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h1 ref={title} tabIndex={-1} className="text-xl leading-snug font-semibold">
            Transcript
          </h1>
          <p className="mt-1.5 wrap-anywhere">
            <DelegationStatusText state={delegation.state} outcome={delegation.outcome} waitingForSlot={delegation.waitingForSlot} /> · {alertName} · {alertActive ? "still firing" : "resolved"}
          </p>
        </div>
        {pendingRequests.length > 0 && (
          <Button
            onClick={() => {
              decision.current?.focus({ preventScroll: true })
              decision.current?.scrollIntoView({ block: "center" })
            }}
          >
            Go to what it asks
          </Button>
        )}
      </Panel>

      <div className="mt-3 grid gap-3 min-[1100px]:grid-cols-[minmax(0,1fr)_300px] min-[1100px]:items-start">
        <Panel className="min-[1100px]:order-last">
          <PanelTitle className="mb-2">About this run</PanelTitle>
          <DelegationFacts delegation={delegation} />
        </Panel>

        <div className="flex min-w-0 flex-col gap-3">
          {delegation.outcome && (
            <Panel>
              <PanelTitle className="mb-1.5">Report</PanelTitle>
              <DelegationReport delegation={delegation} />
            </Panel>
          )}

          <Panel>
            <PanelTitle className="mb-3">Conversation</PanelTitle>
            <ConversationView entries={entries} live={live} />
            {running && delegation.state !== "awaiting_input" && !live && <p className="mt-3 border-t pt-3 text-muted-foreground">{progressText(delegation)}</p>}
          </Panel>

          {pendingRequests.length > 0 && (
            <div ref={decision} tabIndex={-1} aria-label="What the agent asks" role="group" className="outline-none">
              <Panel>
                <PanelTitle className="mb-3">The agent waits for you</PanelTitle>
                <Decision delegationId={delegation.id} requests={pendingRequests} onAnswered={focusTitle} />
              </Panel>
            </div>
          )}

          {running && delegation.state !== "pending" && !delegation.yolo && (
            <Panel>
              <ApproveAll delegationId={delegation.id} onApproved={focusTitle} />
            </Panel>
          )}
        </div>
      </div>
    </div>
  )
}
