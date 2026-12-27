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
    <pre className={cn("rounded-md bg-well px-3 py-2 font-mono text-[13px] leading-normal whitespace-pre-wrap", exact ? "break-all" : "max-h-64 overflow-auto wrap-anywhere")}>
      {exact ? escapeDeceptive(text) : text}
    </pre>
  )
}
