import { escapeDeceptive } from "@hermano/shared"
import { Json } from "@/components/json"

interface TextEdit {
  old_text: string
  new_text: string
}

/** Whether a value is a list of text edits and holds nothing else, which would have to be shown too. */
function isEdits(value: unknown): value is TextEdit[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((edit) => edit && typeof edit === "object" && Object.keys(edit).length === 2 && typeof edit.old_text === "string" && typeof edit.new_text === "string")
  )
}

/** Every line with a sign in front, so that empty lines and a line break at the end show. */
function Lines({ text, sign, className }: { text: string; sign: string; className: string }) {
  if (text === "") return null
  return text.split("\n").map((line, i) => (
    <div key={i} className={className}>
      {sign} {escapeDeceptive(line)}
    </div>
  ))
}

/** The arguments of a tool call, complete and exact. Text edits, which are hard to read as JSON, are shown line by line. */
export function ToolArgs({ args }: { args: unknown }) {
  const { edits, ...rest } = args && typeof args === "object" && !Array.isArray(args) ? (args as Record<string, unknown>) : {}
  if (!isEdits(edits)) return <Json value={args} exact />
  return (
    <>
      <Json value={rest} exact />
      {edits.map((edit, i) => (
        <pre key={i} aria-label={`Edit ${i + 1}`} className="rounded-md bg-well px-3 py-2 font-mono text-[13px] leading-normal break-all whitespace-pre-wrap">
          <Lines text={edit.old_text} sign="-" className="text-critical" />
          <Lines text={edit.new_text} sign="+" className="text-success" />
        </pre>
      ))}
    </>
  )
}
