import { escapeDeceptive } from "@hermano/shared"
import { cn } from "@/lib/utils"

/**
 * A value as pretty-printed JSON (strings as they are), scrollable when long.
 * With `exact`, for something a person decides on, nothing is out of view and
 * characters that could disguise the content are written out.
 */
export function Json({ value, exact = false }: { value: unknown; exact?: boolean }) {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2)
  return (
    <pre className={cn("rounded bg-muted p-2 text-xs whitespace-pre-wrap", exact ? "break-all" : "max-h-64 overflow-auto")}>
      {exact ? escapeDeceptive(text) : text}
    </pre>
  )
}
