import { useEffect, useState } from "react"
import { NativeSelect } from "@/components/ui/native-select"
import { Textarea } from "@/components/ui/textarea"
import { alertTitle } from "@/lib/format"
import { useFiringAlerts, useTemplatePreview, useTemplateVariables } from "@/lib/queries"

const PREVIEW_DEBOUNCE_MS = 300

interface TemplateEditorProps {
  value: string
  onChange: (value: string) => void
  /** Names the text field for screen readers. */
  label?: string
  /** What an empty value renders as (the default template, for a rule override). */
  fallback?: string
  placeholder?: string
  ruleName?: string
}

/**
 * A Mustache-style message template editor: the textarea, the variables it
 * supports, and a live preview rendered by the server against a real alert.
 */
export function TemplateEditor({ value, onChange, label = "Message template", fallback = "", placeholder, ruleName }: TemplateEditorProps) {
  const [alertId, setAlertId] = useState<number | undefined>(undefined)
  const [debounced, setDebounced] = useState({ value, ruleName })
  useEffect(() => {
    const timer = setTimeout(() => setDebounced({ value, ruleName }), PREVIEW_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [value, ruleName])

  const { data: variables } = useTemplateVariables()
  const { data: firing } = useFiringAlerts()
  const preview = useTemplatePreview({ template: debounced.value.trim() ? debounced.value : fallback, alertId, ruleName: debounced.ruleName })

  return (
    <div className="flex flex-col gap-3">
      <Textarea
        aria-label={label}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        rows={8}
        spellCheck={false}
        className="font-mono text-[13px] md:text-[13px]"
      />

      <details className="text-[13px] text-muted-foreground">
        <summary className="w-fit font-medium text-foreground">Template variables</summary>
        <dl className="mt-2 grid gap-x-4 gap-y-1 sm:grid-cols-[auto_minmax(0,1fr)]">
          {(variables ?? []).map((variable) => (
            <div key={variable.name} className="contents">
              <dt>
                <code className="text-foreground">{`{{${variable.name}}}`}</code>
              </dt>
              <dd className="max-sm:mb-1.5">{variable.description}</dd>
            </div>
          ))}
        </dl>
        <p className="mt-2">Unknown variables are left out.</p>
      </details>

      <div>
        <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
          <span className="font-semibold">Preview</span>
          {firing && firing.data.length > 0 && (
            <NativeSelect aria-label="Alert to preview" value={alertId ?? ""} onChange={(e) => setAlertId(e.target.value === "" ? undefined : Number(e.target.value))} className="max-w-64">
              <option value="">Latest alert</option>
              {firing.data.map((alert) => (
                <option key={alert.id} value={alert.id}>
                  {alertTitle(alert)}
                </option>
              ))}
            </NativeSelect>
          )}
        </div>
        {preview.isError ? (
          <p className="text-[13px] text-muted-foreground">{preview.error.message}</p>
        ) : (
          <pre className="max-h-64 overflow-auto rounded-md bg-well px-3 py-2.5 text-[13px] wrap-anywhere whitespace-pre-wrap">{preview.data?.message ?? "…"}</pre>
        )}
      </div>
    </div>
  )
}
