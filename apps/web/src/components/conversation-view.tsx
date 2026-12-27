import type { ConversationEntry, ConversationPart, LiveTurn } from "@hermano/shared"
import { LoaderCircle } from "lucide-react"
import type { ReactNode } from "react"
import { HitlRequestSummary } from "@/components/hitl-request"
import { Json } from "@/components/json"
import { SummaryMarkdown } from "@/components/summary-markdown"
import { ToolArgs } from "@/components/tool-args"
import { exactToolLabel } from "@/components/tool-call-box"
import { formatExactTime, formatRelativeTime } from "@/lib/format"

function ToolHeading({ label, name }: { label: string; name: string }) {
  return (
    <div className="text-muted-foreground">
      {label} <code className="font-mono text-[13px] break-all text-foreground">{exactToolLabel({ name })}</code>
    </div>
  )
}

function Part({ part }: { part: ConversationPart }) {
  switch (part.type) {
    case "text":
      return <SummaryMarkdown text={part.text} />
    case "reasoning":
      return (
        <div className="border-l-2 pl-3 text-muted-foreground">
          <div className="mb-1 text-[13px] font-medium">Reasoning</div>
          <SummaryMarkdown text={part.text} />
        </div>
      )
    case "tool_call":
      return (
        <div className="flex flex-col gap-1">
          <ToolHeading label="Calls" name={part.name} />
          <ToolArgs args={part.args} />
        </div>
      )
    case "tool_result":
      return (
        <div className="flex flex-col gap-1">
          <ToolHeading label="Result of" name={part.name} />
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
  if (entry.role === "user") return entry.author ?? "Hermano, to the agent"
  return "Agent"
}

function Row({ sender, time, children }: { sender: string; time: ReactNode; children: ReactNode }) {
  return (
    <li className="grid gap-x-4 gap-y-1 border-t py-3 first:border-t-0 first:pt-0 last:pb-0 sm:grid-cols-[120px_minmax(0,1fr)]">
      <div className="flex min-w-0 flex-wrap gap-x-2 text-[13px] sm:flex-col">
        <span className="min-w-0 font-medium wrap-anywhere">{sender}</span>
        <span className="text-muted-foreground">{time}</span>
      </div>
      <div className="flex min-w-0 flex-col gap-2">{children}</div>
    </li>
  )
}

/** One message of the conversation. The long ones that Hermano writes to the agent are folded. */
function Entry({ entry }: { entry: ConversationEntry }) {
  const parts = entry.parts.map((part, i) => <Part key={i} part={part} />)
  const toAgent = entry.role === "user" && entry.author === null
  return (
    <Row sender={senderLabel(entry)} time={<span title={formatExactTime(entry.at)}>{formatRelativeTime(entry.at)}</span>}>
      {toAgent ? (
        <details>
          <summary>The message it got</summary>
          <div className="mt-2 flex flex-col gap-2">{parts}</div>
        </details>
      ) : (
        parts
      )}
    </Row>
  )
}

/** The turn the model is writing. Looks like the entry it becomes, so that nothing jumps then. */
function LiveEntry({ turn }: { turn: LiveTurn }) {
  return (
    <Row
      sender="Agent"
      time={
        <span className="inline-flex items-center gap-1.5">
          <LoaderCircle className="size-3 animate-spin" aria-hidden="true" /> {turn.text || turn.tools.length > 0 ? "writing" : "thinking"}
        </span>
      }
    >
      {turn.reasoning && <Part part={{ type: "reasoning", text: turn.reasoning }} />}
      {turn.text && <Part part={{ type: "text", text: turn.text }} />}
      {turn.tools.map((name, i) => (
        <ToolHeading key={i} label="Calls" name={name || "…"} />
      ))}
    </Row>
  )
}

/** Everything that was said in a run, as a log. */
export function ConversationView({ entries, live }: { entries: ConversationEntry[]; live: LiveTurn | null }) {
  if (entries.length === 0 && !live) return <p className="text-muted-foreground">Nothing has been said yet.</p>
  return (
    <ol>
      {entries.map((entry) => (
        <Entry key={entry.id} entry={entry} />
      ))}
      {live && <LiveEntry turn={live} />}
    </ol>
  )
}
