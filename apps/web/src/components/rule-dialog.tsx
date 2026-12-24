import type { LabelMap } from "@hermano/shared"
import { useState, type FormEvent } from "react"
import { MatcherBuilder } from "@/components/matcher-builder"
import { Button } from "@/components/ui/button"
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { TemplateEditor } from "@/components/template-editor"
import { useCreateRule, useAgents, useProfiles, useSettings, useUpdateRule } from "@/lib/queries"
import { YOLO_WARNING } from "@/lib/yolo"

/** An empty field means "use the global value" (null); anything but a positive whole number is NaN. */
function parseOverride(value: string): number | null {
  if (!value.trim()) return null
  const number = Number(value)
  return Number.isSafeInteger(number) && number > 0 ? number : Number.NaN
}

/** Reads the value of the "Handled by" field; an empty one means the default. */
function parseHandler(value: string): { agentId: number | null; profile: string | null } {
  if (value.startsWith("profile:")) return { agentId: null, profile: value.slice("profile:".length) }
  if (value.startsWith("agent:")) return { agentId: Number(value.slice("agent:".length)), profile: null }
  return { agentId: null, profile: null }
}

interface RuleDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Present when editing an existing rule; absent for create (optionally pre-filled via initial). */
  rule?: { id: number; name: string; matchers: LabelMap; enabled: boolean; agentId: number | null; profile: string | null; messageTemplate: string | null; yolo: boolean; dispatchTimeoutMs: number | null; awaitingInputTimeoutMs: number | null; maxTurns: number | null; maxTokens: number | null }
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
  const [handler, setHandler] = useState(rule?.profile != null ? `profile:${rule.profile}` : rule?.agentId != null ? `agent:${rule.agentId}` : "")
  // Empty = use the default template (Settings → Message template).
  const [messageTemplate, setMessageTemplate] = useState(rule?.messageTemplate ?? "")
  const [yolo, setYolo] = useState(rule?.yolo ?? false)
  // Empty = use the global timeout (Settings → Dispatch).
  const [dispatchTimeoutMs, setDispatchTimeoutMs] = useState(rule?.dispatchTimeoutMs?.toString() ?? "")
  const [awaitingInputTimeoutMs, setAwaitingInputTimeoutMs] = useState(rule?.awaitingInputTimeoutMs?.toString() ?? "")
  // Empty = use the default limit (HERMANO_MAX_TURNS / HERMANO_MAX_TOKENS).
  const [maxTurns, setMaxTurns] = useState(rule?.maxTurns?.toString() ?? "")
  const [maxTokens, setMaxTokens] = useState(rule?.maxTokens?.toString() ?? "")
  const [error, setError] = useState<string | null>(null)

  const { data: agents } = useAgents()
  const { data: settings } = useSettings()
  const { data: profilesResponse } = useProfiles()
  const profiles = profilesResponse?.profiles ?? []
  const defaultAgent = agents?.find((agent) => agent.isDefault)
  const defaultProfile = profiles.find((profile) => profile.isDefault)
  // A rule can name a profile that has since been removed from the config file.
  const missingProfile = profilesResponse && rule?.profile != null && !profiles.some((profile) => profile.name === rule.profile) ? rule.profile : null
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

    const timeouts = { dispatchTimeoutMs: parseOverride(dispatchTimeoutMs), awaitingInputTimeoutMs: parseOverride(awaitingInputTimeoutMs) }
    if (Number.isNaN(timeouts.dispatchTimeoutMs) || Number.isNaN(timeouts.awaitingInputTimeoutMs)) {
      setError("Timeouts must be positive whole numbers of milliseconds, or empty.")
      return
    }
    const limits = { maxTurns: parseOverride(maxTurns), maxTokens: parseOverride(maxTokens) }
    if (Number.isNaN(limits.maxTurns) || Number.isNaN(limits.maxTokens)) {
      setError("Limits must be positive whole numbers, or empty.")
      return
    }

    const { agentId, profile } = parseHandler(handler)
    const promise = isEdit
      ? updateRule.mutateAsync({ id: rule.id, patch: { name: trimmedName, matchers, enabled, agentId, profile, messageTemplate: messageTemplate.trim() ? messageTemplate : null, yolo, ...timeouts, ...limits },
        })
      : createRule.mutateAsync({ name: trimmedName, matchers, enabled, agentId, profile, messageTemplate: messageTemplate.trim() ? messageTemplate : null, yolo, ...timeouts, ...limits })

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
            Alerts whose labels match every matcher below are handled by an agent from now on — already-firing alerts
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
            <label htmlFor="rule-handler" className="text-sm font-medium">
              Handled by
            </label>
            <select
              id="rule-handler"
              value={handler}
              onChange={(e) => setHandler(e.target.value)}
              className="h-8 w-full rounded-lg border border-input bg-transparent px-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 dark:bg-input/30"
            >
              <option value="">
                {defaultProfile ? `Default profile (${defaultProfile.name})` : defaultAgent ? `Default agent (${defaultAgent.name})` : "Default (none configured)"}
              </option>
              {(profiles.length > 0 || missingProfile != null) && (
                <optgroup label="Profiles">
                  {missingProfile != null && <option value={`profile:${missingProfile}`}>{missingProfile} (not in the config file)</option>}
                  {profiles.map((profile) => (
                    <option key={profile.name} value={`profile:${profile.name}`}>
                      {profile.name}
                    </option>
                  ))}
                </optgroup>
              )}
              {agents && agents.length > 0 && (
                <optgroup label="A2A agents">
                  {agents.map((agent) => (
                    <option key={agent.id} value={`agent:${agent.id}`}>
                      {agent.name}
                    </option>
                  ))}
                </optgroup>
              )}
            </select>
            <p className="text-xs text-muted-foreground">
              Which profile (from the config file) or A2A agent (from Settings) handles alerts matching this rule.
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
                Automatically approve the agent's tool approvals. Questions and sign-in links still wait for you. {YOLO_WARNING}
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
            <label className="space-y-1.5 text-sm">
              Turn limit
              <Input
                type="number"
                min={1}
                inputMode="numeric"
                value={maxTurns}
                onChange={(e) => setMaxTurns(e.target.value)}
                placeholder={settings ? `Default: ${settings.limits.maxTurns}` : "Default"}
              />
            </label>
            <label className="space-y-1.5 text-sm">
              Token limit
              <Input
                type="number"
                min={1}
                inputMode="numeric"
                value={maxTokens}
                onChange={(e) => setMaxTokens(e.target.value)}
                placeholder={settings ? `Default: ${settings.limits.maxTokens}` : "Default"}
              />
            </label>
            <p className="col-span-2 -mt-1 text-xs text-muted-foreground">
              A run that reaches a limit is stopped. Leave empty to use the defaults. They apply to profiles only, not to A2A agents.
            </p>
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
