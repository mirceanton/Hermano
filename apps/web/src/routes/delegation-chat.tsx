import { ArrowLeft } from "lucide-react"
import { Link, useParams } from "react-router"
import { ConversationView } from "@/components/conversation-view"
import { DelegationReport } from "@/components/delegation-report"
import { StatusBadge } from "@/components/status-badge"
import { Skeleton } from "@/components/ui/skeleton"
import { agentNameOf } from "@/lib/format"
import { useDelegationConversation } from "@/lib/queries"

/** The chat view of one delegation: what Hermano sent, what the agent did and said, and the outcome it ended with. */
export function DelegationChatPage() {
  const { id } = useParams()
  const { data, isPending, error } = useDelegationConversation(Number(id))

  if (isPending) return <Skeleton className="h-64" />
  if (error || !data) return <p className="text-sm text-destructive">{error?.message ?? "Delegation not found."}</p>

  const { delegation, entries, alertName } = data
  const running = delegation.state !== "finished"

  return (
    <div className="mx-auto max-w-3xl">
      <Link to={`/alerts/${delegation.alertId}`} className="mb-4 inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
        <ArrowLeft className="size-4" /> {alertName}
      </Link>
      <div className="mb-6 flex flex-wrap items-center gap-2">
        <h1 className="text-xl font-semibold">Conversation</h1>
        <StatusBadge state={delegation.state} outcome={delegation.outcome} />
        <span className="text-sm text-muted-foreground">
          via {delegation.rule.name === "manual" ? "manual delegation" : delegation.rule.name}
          {agentNameOf(delegation.rule) && ` → ${agentNameOf(delegation.rule)}`}
        </span>
      </div>

      <ConversationView entries={entries} />

      {running && <p className="mt-4 text-sm text-muted-foreground">Still running — this updates automatically.</p>}

      {delegation.outcome && (
        <div className="mt-8 border-t pt-4">
          <DelegationReport delegation={delegation} />
        </div>
      )}
    </div>
  )
}
