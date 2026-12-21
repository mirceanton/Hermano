import type { ConversationEntry, HitlRequestPart } from "@hermano/shared"
import { ArrowLeft, Send } from "lucide-react"
import { useState, type FormEvent } from "react"
import { Link, useParams } from "react-router"
import { ConversationView } from "@/components/conversation-view"
import { HitlRequestForm } from "@/components/hitl-form"
import { DelegationReport } from "@/components/delegation-report"
import { StatusBadge } from "@/components/status-badge"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { Textarea } from "@/components/ui/textarea"
import { agentNameOf } from "@/lib/format"
import { useDelegationConversation, useReplyToDelegation } from "@/lib/queries"

/** Where you answer an agent that is waiting for input; the reply continues the same task. */
function ReplyBox({ delegationId }: { delegationId: number }) {
  const [text, setText] = useState("")
  const reply = useReplyToDelegation(delegationId)

  function handleSubmit(e: FormEvent) {
    e.preventDefault()
    if (!text.trim()) return
    reply.mutate(text, { onSuccess: () => setText("") })
  }

  return (
    <form onSubmit={handleSubmit} className="mt-6 flex flex-col gap-2 rounded-xl border border-primary/50 p-3">
      <label htmlFor="reply" className="text-sm font-medium">
        The agent is waiting for your reply
      </label>
      <Textarea
        id="reply"
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder="Write your reply…"
        disabled={reply.isPending}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) e.currentTarget.form?.requestSubmit()
        }}
      />
      {reply.isError && <p className="text-sm text-destructive">{reply.error.message}</p>}
      <div className="flex items-center gap-3">
        <Button type="submit" disabled={reply.isPending || !text.trim()}>
          <Send className="size-4" /> Send reply
        </Button>
        <span className="text-xs text-muted-foreground">Ctrl/Cmd + Enter to send</span>
      </div>
    </form>
  )
}

/** The structured request the agent is waiting on: the latest thing said, if it carries one. */
function pendingRequest(entries: ConversationEntry[]): HitlRequestPart | undefined {
  const latest = entries.at(-1)
  if (latest?.role !== "agent") return undefined
  return latest.parts.find((part): part is HitlRequestPart => part.type === "approval_request" || part.type === "question_request" || part.type === "sign_in_request")
}

/** The chat view of one delegation: what Hermano sent, what the agent did and said, and the outcome it ended with. */
export function DelegationChatPage() {
  const { id } = useParams()
  const { data, isPending, error } = useDelegationConversation(Number(id))

  if (isPending) return <Skeleton className="h-64" />
  if (error || !data) return <p className="text-sm text-destructive">{error?.message ?? "Delegation not found."}</p>

  const { delegation, entries, alertName } = data
  const running = delegation.state !== "finished"
  const request = pendingRequest(entries)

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

      {delegation.state === "awaiting_input" &&
        (request ? <HitlRequestForm key={request.type + entries.at(-1)?.id} delegationId={delegation.id} request={request} /> : <ReplyBox delegationId={delegation.id} />)}

      {running && delegation.state !== "awaiting_input" && (
        <p className="mt-4 text-sm text-muted-foreground">Still running — this updates automatically.</p>
      )}

      {delegation.outcome && (
        <div className="mt-8 border-t pt-4">
          <DelegationReport delegation={delegation} />
        </div>
      )}
    </div>
  )
}
