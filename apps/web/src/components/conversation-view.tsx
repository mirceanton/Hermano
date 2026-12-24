import type { ConversationEntry, ConversationPart } from "@hermano/shared"
import { Brain, Wrench } from "lucide-react"
import { HitlRequestSummary } from "@/components/hitl-request"
import { Json } from "@/components/json"
import { SummaryMarkdown } from "@/components/summary-markdown"
import { formatExactTime, formatRelativeTime } from "@/lib/format"
import { cn } from "@/lib/utils"

function Part({ part }: { part: ConversationPart }) {
  switch (part.type) {
    case "text":
      return <SummaryMarkdown text={part.text} />
    case "reasoning":
      return (
        <div className="border-l-2 border-dashed pl-3 text-muted-foreground italic">
          <div className="mb-1 flex items-center gap-1 text-xs font-medium uppercase not-italic">
            <Brain className="size-3" /> Reasoning
          </div>
          <SummaryMarkdown text={part.text} />
        </div>
      )
    case "tool_call":
      return (
        <div className="flex flex-col gap-1">
          <div className="flex items-center gap-1 text-xs font-medium text-muted-foreground uppercase">
            <Wrench className="size-3" /> Tool call: <code className="normal-case">{part.name || "unknown"}</code>
          </div>
          <Json value={part.args} exact />
        </div>
      )
    case "tool_result":
      return (
        <div className="flex flex-col gap-1">
          <div className="flex items-center gap-1 text-xs font-medium text-muted-foreground uppercase">
            <Wrench className="size-3" /> Result: <code className="normal-case">{part.name || "unknown"}</code>
          </div>
          {/* A person's answers are repeated with the questions, which the model wrote. */}
          <Json value={part.result} exact={part.name === "ask_user"} />
        </div>
      )
    case "approval_request":
    case "question_request":
    case "sign_in_request":
      return <HitlRequestSummary request={part} />
  }
}

function senderLabel(entry: ConversationEntry): string {
  if (entry.role === "system") return "Hermano"
  if (entry.role === "user") return entry.author ?? "Hermano → agent"
  return "Agent"
}

/** One message of the conversation: Hermano's and humans' on the right, the agent's on the left, system notes centred. */
function Entry({ entry }: { entry: ConversationEntry }) {
  return (
    <div className={cn("flex flex-col gap-1", entry.role === "user" && "items-end", entry.role === "system" && "items-center")}>
      <div className="text-xs text-muted-foreground">
        {senderLabel(entry)} ·{" "}
        <span title={formatExactTime(entry.at)}>{formatRelativeTime(entry.at)}</span>
      </div>
      <div
        className={cn(
          "flex max-w-[85%] flex-col gap-2 rounded-xl border px-3 py-2",
          entry.role === "user" && "bg-primary/5",
          entry.role === "system" && "border-dashed text-sm text-muted-foreground",
        )}
      >
        {entry.parts.map((part, i) => (
          <Part key={i} part={part} />
        ))}
      </div>
    </div>
  )
}

export function ConversationView({ entries }: { entries: ConversationEntry[] }) {
  if (entries.length === 0) return <p className="text-sm text-muted-foreground">Nothing has been said yet.</p>
  return (
    <div className="flex flex-col gap-4">
      {entries.map((entry) => (
        <Entry key={entry.id} entry={entry} />
      ))}
    </div>
  )
}
