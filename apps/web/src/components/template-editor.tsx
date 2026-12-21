import { useEffect, useState } from "react"
import { Textarea } from "@/components/ui/textarea"
import { useAlerts, useTemplatePreview, useTemplateVariables } from "@/lib/queries"

const PREVIEW_DEBOUNCE_MS = 300

interface TemplateEditorProps {
  value: string
  onChange: (value: string) => void
  /** What an empty value renders as (the default template, for a rule override). */
  fallback?: string
  placeholder?: string
  ruleName?: string
}

/**
 * A Mustache-style message template editor: the textarea, the variables it
 * supports, and a live preview rendered by the server against a real alert.
 */
export function TemplateEditor({ value, onChange, fallback = "", placeholder, ruleName }: TemplateEditorProps) {
  const [alertId, setAlertId] = useState<number | undefined>(undefined)
  const [debounced, setDebounced] = useState(value)
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), PREVIEW_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [value])

  const { data: variables } = useTemplateVariables()
  const { data: firing } = useAlerts({ status: "firing" })
  const preview = useTemplatePreview({ template: debounced.trim() ? debounced : fallback, alertId, ruleName })

  return (
    <div className="flex flex-col gap-3">
      <Textarea
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        rows={8}
        spellCheck={false}
        className="font-mono text-xs"
      />

      <details className="text-xs text-muted-foreground">
        <summary className="cursor-pointer">Template variables</summary>
        <ul className="mt-2 flex flex-col gap-1">
          {(variables ?? []).map((v) => (
            <li key={v.name}>
              <code className="rounded bg-muted px-1 py-0.5">{`{{${v.name}}}`}</code> — {v.description}
            </li>
          ))}
        </ul>
        <p className="mt-2">Unknown variables render as empty. The outcome-reporting footer is always appended and can't be edited.</p>
      </details>

      <div className="flex flex-col gap-1.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-sm font-medium">Preview</span>
          {firing && firing.data.length > 0 && (
            <select
              aria-label="Alert to preview against"
              value={alertId ?? ""}
              onChange={(e) => setAlertId(e.target.value === "" ? undefined : Number(e.target.value))}
              className="h-7 max-w-56 rounded-lg border border-input bg-transparent px-2 text-xs outline-none dark:bg-input/30"
            >
              <option value="">Latest alert</option>
              {firing.data.map((alert) => (
                <option key={alert.id} value={alert.id}>
                  {alert.alertName}
                </option>
              ))}
            </select>
          )}
        </div>
        {preview.isError ? (
          <p className="text-xs text-muted-foreground">
            {preview.error.message}
          </p>
        ) : (
          <pre className="max-h-64 overflow-auto rounded-lg border bg-muted/40 p-2.5 text-xs whitespace-pre-wrap">
            {preview.data?.message ?? "…"}
          </pre>
        )}
      </div>
    </div>
  )
}
