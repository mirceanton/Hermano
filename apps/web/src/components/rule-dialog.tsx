import type { LabelMap } from "@hermano/shared"
import { useState, type FormEvent } from "react"
import { MatcherBuilder } from "@/components/matcher-builder"
import { Button } from "@/components/ui/button"
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { TemplateEditor } from "@/components/template-editor"
import { useCreateRule, useAgents, useSettings, useUpdateRule } from "@/lib/queries"

/** An empty field means "use the global timeout" (null); anything but a positive whole number is NaN. */
function parseTimeout(value: string): number | null {
  if (!value.trim()) return null
  const ms = Number(value)
  return Number.isInteger(ms) && ms > 0 ? ms : Number.NaN
}

interface RuleDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Present when editing an existing rule; absent for create (optionally pre-filled via initial). */
  rule?: { id: number; name: string; matchers: LabelMap; enabled: boolean; agentId: number | null; messageTemplate: string | null; yolo: boolean; dispatchTimeoutMs: number | null; awaitingInputTimeoutMs: number | null }
  initial?: { name?: string; matchers?: LabelMap }
}

/**
 * Single reusable create/edit dialog, used by both the Rules page's
 * add/edit actions and the Overview page's "Forward this kind" quick
 * action (which pre-fills name/matchers from a specific alert).
 */
export function RuleDialog({ open, onOpenChange, rule, initial }: RuleDialogProps) {
  const isEdit = rule != null
  const [name, setName] = useState(rule?.name ?? initial?.name ?? "")
  const [matchers, setMatchers] = useState<LabelMap>(rule?.matchers ?? initial?.matchers ?? {})
  const [enabled, setEnabled] = useState(rule?.enabled ?? true)
  // null = the default agent endpoint (Settings → Agent).
  const [agentId, setAgentId] = useState<number | null>(rule?.agentId ?? null)
  // Empty = use the default template (Settings → Message template).
  const [messageTemplate, setMessageTemplate] = useState(rule?.messageTemplate ?? "")
  const [yolo, setYolo] = useState(rule?.yolo ?? false)
  // Empty = use the global timeout (Settings → Dispatch).
  const [dispatchTimeoutMs, setDispatchTimeoutMs] = useState(rule?.dispatchTimeoutMs?.toString() ?? "")
  const [awaitingInputTimeoutMs, setAwaitingInputTimeoutMs] = useState(rule?.awaitingInputTimeoutMs?.toString() ?? "")
  const [error, setError] = useState<string | null>(null)

  const { data: agents } = useAgents()
  const { data: settings } = useSettings()
  const defaultAgent = agents?.find((agent) => agent.isDefault)
  const createRule = useCreateRule()
  const updateRule = useUpdateRule()
  const pending = createRule.isPending || updateRule.isPending

  function handleSubmit(e: FormEvent) {
    e.preventDefault()
    setError(null)

    const trimmedName = name.trim()
    if (!trimmedName) {
      setError("Name is required.")
      return
    }
    if (Object.keys(matchers).length === 0) {
      setError("At least one matcher is required.")
      return
    }

    const timeouts = { dispatchTimeoutMs: parseTimeout(dispatchTimeoutMs), awaitingInputTimeoutMs: parseTimeout(awaitingInputTimeoutMs) }
    if (Number.isNaN(timeouts.dispatchTimeoutMs) || Number.isNaN(timeouts.awaitingInputTimeoutMs)) {
      setError("Timeouts must be positive whole numbers of milliseconds, or empty.")
      return
    }

    const promise = isEdit
      ? updateRule.mutateAsync({ id: rule.id, patch: { name: trimmedName, matchers, enabled, agentId, messageTemplate: messageTemplate.trim() ? messageTemplate : null, yolo, ...timeouts },
        })
      : createRule.mutateAsync({ name: trimmedName, matchers, enabled, agentId, messageTemplate: messageTemplate.trim() ? messageTemplate : null, yolo, ...timeouts })

    promise
      .then(() => onOpenChange(false))
      .catch((err: unknown) => setError(err instanceof Error ? err.message : "Something went wrong."))
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{isEdit ? "Edit rule" : "Add rule"}</DialogTitle>
          <DialogDescription>
            Alerts whose labels match every matcher below get forwarded to the agent from now on — already-firing alerts
            of that kind get delegated the next time Alertmanager re-notifies about them. If several rules match an alert,
            the one with the most matchers wins.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={handleSubmit} className="flex flex-col gap-4">
          <div className="flex flex-col gap-1.5">
            <label htmlFor="rule-name" className="text-sm font-medium">
              Name
            </label>
            <Input
              id="rule-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. forward KubePodCrashLooping"
              autoFocus
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <span className="text-sm font-medium">Matchers</span>
            <MatcherBuilder value={matchers} onChange={setMatchers} />
          </div>
          <div className="flex flex-col gap-1.5">
            <label htmlFor="rule-agent" className="text-sm font-medium">
              Agent
            </label>
            <select
              id="rule-agent"
              value={agentId ?? ""}
              onChange={(e) => setAgentId(e.target.value === "" ? null : Number(e.target.value))}
              className="h-8 w-full rounded-lg border border-input bg-transparent px-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 dark:bg-input/30"
            >
              <option value="">{defaultAgent ? `Default agent (${defaultAgent.name})` : "Default agent (none configured)"}</option>
              {(agents ?? []).map((agent) => (
                <option key={agent.id} value={agent.id}>
                  {agent.name}
                </option>
              ))}
            </select>
            <p className="text-xs text-muted-foreground">
              Which agent handles alerts matching this rule; leave empty to use the default agent. Agents are managed under Settings.
            </p>
          </div>
          <div className="flex flex-col gap-1.5">
            <span className="text-sm font-medium">Message template</span>
            <TemplateEditor
              value={messageTemplate}
              onChange={setMessageTemplate}
              fallback={settings?.messageTemplate.value}
              ruleName={name.trim() || undefined}
              placeholder="Empty: use the default template from Settings"
            />
          </div>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={enabled}
              onChange={(e) => setEnabled(e.target.checked)}
              className="size-4 rounded border-input"
            />
            Enabled
          </label>
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" checked={yolo} onChange={(e) => setYolo(e.target.checked)} className="mt-0.5 size-4 rounded border-input" />
            <span>
              Yolo mode
              <span className="block text-xs text-muted-foreground">
                Automatically approve the agent's tool approvals. Questions and sign-in links still wait for you.
              </span>
            </span>
          </label>
          <div className="grid grid-cols-2 gap-3">
            <label className="space-y-1.5 text-sm">
              Dispatch timeout (ms)
              <Input
                type="number"
                min={1}
                inputMode="numeric"
                value={dispatchTimeoutMs}
                onChange={(e) => setDispatchTimeoutMs(e.target.value)}
                placeholder={settings ? `Global: ${settings.agent.dispatchTimeoutMs.value}` : "Global"}
              />
            </label>
            <label className="space-y-1.5 text-sm">
              Awaiting-input timeout (ms)
              <Input
                type="number"
                min={1}
                inputMode="numeric"
                value={awaitingInputTimeoutMs}
                onChange={(e) => setAwaitingInputTimeoutMs(e.target.value)}
                placeholder={settings ? `Global: ${settings.agent.awaitingInputTimeoutMs.value}` : "Global"}
              />
            </label>
            <p className="col-span-2 -mt-1 text-xs text-muted-foreground">Leave empty to use the global timeouts from Settings.</p>
          </div>
          {error && <p className="text-sm text-destructive">{error}</p>}
          <DialogFooter>
            <DialogClose render={<Button type="button" variant="outline" />}>Cancel</DialogClose>
            <Button type="submit" disabled={pending}>
              {isEdit ? "Save changes" : "Add rule"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
