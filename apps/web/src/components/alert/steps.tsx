import { escapeDeceptive, type ConversationEntry, type LiveTurn } from "@hermano/shared"
import { LoaderCircle } from "lucide-react"
import type { ReactNode } from "react"
import { Json } from "@/components/json"
import { SummaryMarkdown } from "@/components/summary-markdown"
import { ToolArgs } from "@/components/tool-args"
import { exactToolLabel } from "@/components/tool-call-box"
import { formatExactTime, formatRelativeTime, truncate } from "@/lib/format"

interface CallStep {
  type: "call"
  name: string
  args: unknown
  /** Absent until there is one. */
  result?: { value: unknown }
  at: number
}

/** `from` is who said it, unless it was the agent. */
type Step = CallStep | { type: "text"; from: string | null; text: string; at: number }

/** What happened in a run: tool calls with their results, and what was said. Leaves out the messages to the agent and its reasoning. */
export function stepsOf(entries: readonly ConversationEntry[]): Step[] {
  const steps: Step[] = []
  // Models may use the ID of a call again in a later turn, so a result belongs to the last call that has it.
  const open = new Map<string, CallStep>()
  for (const { role, author, parts, at } of entries) {
    if (role === "user" && author === null) continue
    for (const part of parts) {
      if (part.type === "text") steps.push({ type: "text", from: role === "system" ? "Hermano" : author, text: part.text, at })
      if (part.type === "tool_call") {
        const step: CallStep = { type: "call", name: part.name, args: part.args, at }
        steps.push(step)
        open.set(part.id, step)
      }
      if (part.type === "tool_result") {
        const step = open.get(part.id)
        if (step) step.result = { value: part.result }
        else steps.push({ type: "call", name: part.name, args: undefined, result: { value: part.result }, at })
        open.delete(part.id)
      }
    }
  }
  return steps
}

const PREVIEW_LENGTH = 140

/** Every value within the arguments of a call, however deep. */
function leaves(value: unknown): string[] {
  if (value === null || typeof value !== "object") return value === undefined ? [] : [String(value)]
  return Object.values(value).flatMap(leaves)
}

/** The arguments of a call in a line, as a hint at what is in the details. */
function argsPreview(args: unknown): string {
  return escapeDeceptive(truncate(leaves(args).join(", ").replace(/\s+/g, " "), PREVIEW_LENGTH))
}

function Time({ at }: { at: number }) {
  return (
    <span className="shrink-0 text-[13px] text-muted-foreground" title={formatExactTime(at)}>
      {formatRelativeTime(at)}
    </span>
  )
}

function Call({ step }: { step: CallStep }) {
  return (
    <details>
      <summary className="flex items-baseline gap-2 marker:content-none [&::-webkit-details-marker]:hidden">
        <svg viewBox="0 0 8 8" className="size-2 shrink-0 self-center text-muted-foreground in-open:rotate-90" aria-hidden="true">
          <path d="M1.5 0 7 4 1.5 8z" fill="currentColor" />
        </svg>
        <code className="min-w-0 flex-1 truncate font-mono text-[13px]">
          {exactToolLabel(step)} <span className="text-muted-foreground">{argsPreview(step.args)}</span>
        </code>
        <Time at={step.at} />
      </summary>
      <div className="mt-2 mb-1 flex flex-col gap-2">
        {step.args !== undefined && <ToolArgs args={step.args} />}
        {step.result ? (
          <div>
            <div className="mb-1 text-[13px] text-muted-foreground">Result</div>
            <Json value={step.result.value} exact={step.name === "ask_user"} />
          </div>
        ) : (
          <p className="text-[13px] text-muted-foreground">No result yet.</p>
        )}
      </div>
    </details>
  )
}

function Line({ children }: { children: ReactNode }) {
  return <li className="border-t py-2 first:border-t-0 last:pb-0">{children}</li>
}

/** The steps of a run as a compact list, with the turn that is being written at its end. */
export function Steps({ steps, live }: { steps: Step[]; live: LiveTurn | null }) {
  return (
    <ol>
      {steps.map((step, i) => (
        <Line key={i}>
          {step.type === "call" ? (
            <Call step={step} />
          ) : (
            <div className="flex items-baseline gap-3">
              <div className="min-w-0 flex-1">
                {step.from && <div className="text-[13px] text-muted-foreground wrap-anywhere">{step.from}</div>}
                <SummaryMarkdown text={step.text} />
              </div>
              <Time at={step.at} />
            </div>
          )}
        </Line>
      ))}
      {live && (
        <Line>
          {live.text && <SummaryMarkdown text={live.text} />}
          <p className="flex min-w-0 items-center gap-2 text-[13px] text-muted-foreground">
            <LoaderCircle className="size-3 shrink-0 animate-spin" aria-hidden="true" />
            <span className="min-w-0 wrap-anywhere">
              {live.tools.length > 0 ? `Calling ${live.tools.map((name) => exactToolLabel({ name })).join(", ")}` : live.text ? "Writing" : "Thinking"}
            </span>
          </p>
        </Line>
      )}
    </ol>
  )
}
