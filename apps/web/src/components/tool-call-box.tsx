import { escapeDeceptive, type HitlTool } from "@hermano/shared"
import { SignInLink } from "@/components/hitl-request"
import { KeyValue, KeyValues } from "@/components/key-values"
import { ToolArgs } from "@/components/tool-args"
import { toolLabel } from "@/lib/format"

type FlatValue = string | number | boolean

/** The arguments as name and value, if every value is simple enough to be shown exactly that way. */
function flatArgs(args: unknown): Array<[string, FlatValue]> | null {
  if (!args || typeof args !== "object" || Array.isArray(args)) return null
  const entries = Object.entries(args)
  // An argument of that name would look like the row with the tool.
  if (entries.some(([name]) => name.trim().toLowerCase() === "tool")) return null
  return entries.every(([, value]) => ["string", "number", "boolean"].includes(typeof value)) ? entries : null
}

/** A value on its own. Text that would read as nothing, as another type or with less space around it is put in quotes. */
function exactValue(value: FlatValue): string {
  if (typeof value !== "string") return String(value)
  const ambiguous = value !== value.trim() || value.startsWith('"') || /^(|true|false|null|[-+]?[\d.]+(e[-+]?\d+)?)$/i.test(value)
  return escapeDeceptive(ambiguous ? JSON.stringify(value) : value)
}

/** The name of a tool as people read it, with anything that could disguise it written out. */
export function exactToolLabel(tool: Pick<HitlTool, "name">): string {
  return toolLabel(escapeDeceptive(tool.name)) || "unknown tool"
}

/** A tool call that a person decides on, complete and exact. */
export function ToolCallBox({ tool }: { tool: HitlTool }) {
  const args = flatArgs(tool.args)
  return (
    <div className="flex flex-col gap-2 rounded-md border bg-well px-3 py-2.5">
      <KeyValues className="text-[13px]">
        <KeyValue label="Tool">
          <code className="break-words">{exactToolLabel(tool)}</code>
        </KeyValue>
        {args?.map(([name, value]) => (
          <KeyValue key={name} label={escapeDeceptive(name)}>
            <code className="break-words whitespace-pre-wrap">{exactValue(value)}</code>
          </KeyValue>
        ))}
        {args?.length === 0 && <KeyValue label="Arguments">none</KeyValue>}
      </KeyValues>
      {!args && <ToolArgs args={tool.args} />}
      {tool.signIn && <SignInLink signIn={tool.signIn} />}
    </div>
  )
}
