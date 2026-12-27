import { escapeDeceptive, labelMapsEqual, matchesLabels, matchRule, type AlertListItem, type DelegationRule, type LabelMap, type RuleInput, type SettingsResponse } from "@hermano/shared"
import { useEffect, useId, useMemo, useState, type FormEvent, type KeyboardEvent, type ReactNode } from "react"
import { flushSync } from "react-dom"
import { TemplateEditor } from "@/components/template-editor"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { OptionRow } from "@/components/ui/option-row"
import { Sheet } from "@/components/ui/sheet"
import { Skeleton } from "@/components/ui/skeleton"
import { alertTitle } from "@/lib/format"
import { labelsOf } from "@/lib/inbox"
import { useCreateRule, useDeleteRule, useFiringAlerts, useProfiles, useRules, useSettings, useUpdateRule } from "@/lib/queries"
import { severityName } from "@/lib/severity"
import { YOLO_WARNING } from "@/lib/yolo"

const MINUTE = 60_000
const HOUR = 60 * MINUTE
/** How many conditions are offered per label, so that there is room for more than alert names, and in total. */
const MAX_PER_LABEL = 4
const MAX_SUGGESTIONS = 8
const TIME_ERROR = "Use a number above zero, such as 30 or 1.5, or leave this empty."
const COUNT_ERROR = "Use a whole number above zero, or leave this empty."

/** The overrides of the default limits. Durations are entered in `unit`s of so many milliseconds. */
const LIMITS = [
  { field: "dispatchTimeoutMs", label: "Run time (minutes)", unit: MINUTE, defaultOf: (settings: SettingsResponse) => settings.agent.dispatchTimeoutMs.value },
  { field: "awaitingInputTimeoutMs", label: "Waiting for your answer (hours)", unit: HOUR, defaultOf: (settings: SettingsResponse) => settings.agent.awaitingInputTimeoutMs.value },
  { field: "maxTurns", label: "Turns", unit: null, defaultOf: (settings: SettingsResponse) => settings.limits.maxTurns },
  { field: "maxTokens", label: "Tokens", unit: null, defaultOf: (settings: SettingsResponse) => settings.limits.maxTokens },
] as const

type Limit = (typeof LIMITS)[number]
type LimitField = Limit["field"]

function limitText(value: number | null | undefined, unit: number | null): string {
  if (value == null) return ""
  return String(unit ? Number((value / unit).toFixed(4)) : value)
}

/** An empty field means "use the default" (null); one that can't be used is NaN. */
function parseLimit(text: string, unit: number | null): number | null {
  const trimmed = text.trim()
  if (!trimmed) return null
  if (!(unit ? /^(\d+(\.\d*)?|\.\d+)$/ : /^\d+$/).test(trimmed)) return Number.NaN
  const value = unit ? Math.round(Number(trimmed) * unit) : Number(trimmed)
  return Number.isSafeInteger(value) && value > 0 ? value : Number.NaN
}

interface Draft {
  matchers: LabelMap
  /** A condition that is typed but not added yet. */
  label: string
  value: string
  /** Null = the default profile. */
  profile: string | null
  yolo: boolean
  /** Null until the person types one: the suggested name applies. */
  name: string | null
  enabled: boolean
  limits: Record<LimitField, string>
  messageTemplate: string
}

function draftOf(rule: DelegationRule | undefined, initial: { name?: string; matchers?: LabelMap } | undefined): Draft {
  return {
    matchers: rule?.matchers ?? initial?.matchers ?? {},
    label: "",
    value: "",
    profile: rule?.profile ?? null,
    yolo: rule?.yolo ?? false,
    name: rule?.name ?? initial?.name ?? null,
    enabled: rule?.enabled ?? true,
    limits: Object.fromEntries(LIMITS.map(({ field, unit }) => [field, limitText(rule?.[field], unit)])) as Draft["limits"],
    messageTemplate: rule?.messageTemplate ?? "",
  }
}

/** The conditions to save, with the one that is typed but not added yet. */
function allMatchers({ matchers, label, value }: Draft): LabelMap {
  return label.trim() && value.trim() ? { ...matchers, [label.trim()]: value.trim() } : matchers
}

function suggestedName(matchers: LabelMap): string {
  const { alertname, severity, ...others } = matchers
  const details = Object.entries(others).map(([key, value]) => `${key} ${value}`)
  if (alertname && severity) details.unshift(severity)
  const subject = alertname ?? (severity ? `${severityName(severity)} alerts` : details.length > 0 ? "Alerts" : "")
  return details.length > 0 ? `${subject} (${details.join(", ")})` : subject
}

/** What the draft changes about the rule. Untouched fields are left out, so that they keep their exact values. */
function changesOf(draft: Draft, original: Draft, name: string): Partial<RuleInput> {
  const changes: Partial<RuleInput> = {}
  const matchers = allMatchers(draft)
  if (!labelMapsEqual(matchers, original.matchers)) changes.matchers = matchers
  if (name.trim() !== original.name) changes.name = name.trim()
  if (draft.profile !== original.profile) changes.profile = draft.profile
  if (draft.yolo !== original.yolo) changes.yolo = draft.yolo
  if (draft.enabled !== original.enabled) changes.enabled = draft.enabled
  if (draft.messageTemplate !== original.messageTemplate) changes.messageTemplate = draft.messageTemplate.trim() ? draft.messageTemplate : null
  for (const { field, unit } of LIMITS) {
    if (draft.limits[field] !== original.limits[field]) changes[field] = parseLimit(draft.limits[field], unit)
  }
  return changes
}

type Problems = Partial<Record<"conditions" | "name" | LimitField, string>>

/** Conditions worth offering: the most telling labels first, then those that most of the alerts have. */
function suggestionsFrom(alerts: readonly AlertListItem[], matchers: LabelMap): Array<[string, string]> {
  const matching = alerts.filter((alert) => matchesLabels(labelsOf(alert), matchers))
  const counts = new Map<string, { pair: [string, string]; count: number }>()
  for (const alert of matching.length > 0 ? matching : alerts) {
    for (const pair of Object.entries(labelsOf(alert))) {
      const key = JSON.stringify(pair)
      counts.set(key, { pair, count: (counts.get(key)?.count ?? 0) + 1 })
    }
  }
  const rank = (key: string) => (key === "alertname" ? 0 : key === "severity" ? 1 : 2)
  const perLabel = new Map<string, number>()
  return [...counts.values()]
    .sort((a, b) => rank(a.pair[0]) - rank(b.pair[0]) || b.count - a.count)
    .map(({ pair }) => pair)
    .filter(([key]) => {
      const seen = perLabel.get(key) ?? 0
      perLabel.set(key, seen + 1)
      return seen < MAX_PER_LABEL
    })
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <fieldset className="min-w-0">
      <legend className="mb-2 text-[15px] leading-snug font-semibold">{title}</legend>
      {children}
    </fieldset>
  )
}

function FieldError({ id, children }: { id: string; children: string | undefined }) {
  if (!children) return null
  return (
    <p id={id} role="alert" className="mt-1.5 text-[13px] text-critical">
      {children}
    </p>
  )
}

/** Which firing alerts the conditions match, and for which of them this rule is the one that applies. */
function MatchResult({ matchers, ruleId, enabled }: { matchers: LabelMap; ruleId: number | undefined; enabled: boolean }) {
  const { data: firing, error } = useFiringAlerts()
  const { data: rules } = useRules()
  const isEmpty = Object.keys(matchers).length === 0

  // A new rule is the newest one, so it comes last among equally specific ones.
  const candidate = { id: ruleId ?? Number.MAX_SAFE_INTEGER, name: "", matchers }
  const others = (rules ?? []).filter((rule) => rule.enabled && rule.id !== ruleId)
  const matches = (firing?.data ?? [])
    .filter((alert) => matchesLabels(labelsOf(alert), matchers))
    .map((alert) => {
      const winner = matchRule(labelsOf(alert), [candidate, ...others])
      return { alert, otherRule: winner && winner !== candidate ? winner.name : null }
    })
  const count = matches.length === 1 ? "1 firing alert" : `${matches.length} firing alerts`

  return (
    <div role="status" className="mt-3 rounded-md bg-well px-3.5 py-2.5">
      {isEmpty ? (
        <p>Add a condition to see which alerts match.</p>
      ) : !firing ? (
        <p>{error ? `The firing alerts couldn't be loaded: ${error.message}` : "Looking for matching alerts…"}</p>
      ) : matches.length === 0 ? (
        <p className="font-semibold">Matches no firing alert</p>
      ) : (
        <>
          <p className="font-semibold">Matches {count}</p>
          <ul className="mt-1 max-h-48 overflow-y-auto text-[13px]">
            {matches.map(({ alert, otherRule }) => (
              <li key={alert.id} className="py-px wrap-anywhere">
                {alertTitle(alert)}
                {otherRule != null && <span className="text-muted-foreground"> (the rule “{otherRule}” applies instead)</span>}
              </li>
            ))}
          </ul>
        </>
      )}
      {matches.length > 0 && (
        <p className="mt-1.5 text-[13px] text-muted-foreground">
          {enabled ? "Alerts that weren't handed over yet go to the agent with Alertmanager's next notification." : "The rule is off, so it hands none of them over."}
        </p>
      )}
    </div>
  )
}

interface RuleSheetProps {
  /** The rule to edit. Without one, a new rule is created. */
  rule?: DelegationRule | undefined
  /** What a new rule starts with. `labels` are those of the alert it is made for, each offered as a condition. */
  initial?: { name?: string; matchers?: LabelMap; labels?: LabelMap } | undefined
  /** Opens the sheet at the limits. */
  showLimits?: boolean | undefined
  onClose: () => void
}

/** Creates, changes and deletes a rule. It is open for as long as it is mounted. */
export function RuleSheet({ rule, initial, showLimits = false, onClose }: RuleSheetProps) {
  const id = useId()
  const [original] = useState(() => draftOf(rule, initial))
  const [draft, setDraft] = useState(original)
  const [showMore, setShowMore] = useState(() => showLimits || original.messageTemplate !== "" || Object.values(original.limits).some(Boolean))
  const [submitted, setSubmitted] = useState(false)
  const [deleteStep, setDeleteStep] = useState<"offered" | "asked" | "declined">("offered")

  const { data: settings } = useSettings()
  const { data: rules } = useRules()
  const { data: firing } = useFiringAlerts()
  const profiles = useProfiles()
  const createRule = useCreateRule()
  const updateRule = useUpdateRule()
  const deleteRule = useDeleteRule()
  const isPending = createRule.isPending || updateRule.isPending || deleteRule.isPending
  const error = createRule.error ?? updateRule.error ?? deleteRule.error

  // The form rather than its first button, which removes a condition. A frame later, so that the sheet has noted where the focus was and can return it.
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      if (showLimits) document.getElementById(`${id}-${LIMITS[0].field}`)?.focus()
      else document.getElementById(`${id}-form`)?.focus({ preventScroll: true })
    })
    return () => cancelAnimationFrame(frame)
  }, [id, showLimits])

  const matchers = allMatchers(draft)
  const name = draft.name ?? suggestedName(matchers)

  function update(changes: Partial<Draft>) {
    setDraft((current) => ({ ...current, ...changes }))
  }

  // Conditions

  const alertLabels = useMemo(() => (initial?.labels ? { ...initial.matchers, ...initial.labels } : null), [initial])
  const alerts = useMemo(() => firing?.data ?? [], [firing])
  const suggestions = useMemo(() => {
    const isNew = ([key, value]: [string, string]) => value !== "" && !Object.hasOwn(draft.matchers, key)
    return alertLabels ? Object.entries(alertLabels).filter(isNew) : suggestionsFrom(alerts, draft.matchers).filter(isNew).slice(0, MAX_SUGGESTIONS)
  }, [alertLabels, alerts, draft.matchers])

  const knownLabels = useMemo(() => {
    const values = new Map<string, Set<string>>([["alertname", new Set()]])
    for (const labels of [...alerts.map(labelsOf), alertLabels ?? {}]) {
      for (const [key, value] of Object.entries(labels)) values.set(key, (values.get(key) ?? new Set()).add(value))
    }
    return values
  }, [alerts, alertLabels])

  const canAdd = draft.label.trim() !== "" && draft.value.trim() !== ""

  function addTyped() {
    update({ matchers, label: "", value: "" })
    document.getElementById(`${id}-label`)?.focus()
  }

  function handleConditionKey(event: KeyboardEvent) {
    if (event.key !== "Enter" || event.nativeEvent.isComposing || !canAdd) return
    event.preventDefault()
    addTyped()
  }

  function removeCondition(key: string) {
    const { [key]: _, ...rest } = draft.matchers
    update({ matchers: rest })
    document.getElementById(`${id}-label`)?.focus()
  }

  // Saving

  function findProblems(): Problems {
    const problems: Problems = {}
    const twin = rules?.find((other) => other.id !== rule?.id && labelMapsEqual(other.matchers, matchers))
    if (Boolean(draft.label.trim()) !== Boolean(draft.value.trim())) problems.conditions = "This condition needs both a label and a value. Complete it or clear it."
    else if (Object.keys(matchers).length === 0) problems.conditions = "Add at least one condition."
    else if (twin) problems.conditions = `The rule “${twin.name}” already has exactly these conditions.`
    if (!name.trim()) problems.name = "Give the rule a name."
    for (const { field, unit } of LIMITS) {
      if (draft.limits[field] !== original.limits[field] && Number.isNaN(parseLimit(draft.limits[field], unit))) problems[field] = unit ? TIME_ERROR : COUNT_ERROR
    }
    return problems
  }
  const problems = submitted ? findProblems() : {}

  function handleSubmit(event: FormEvent) {
    event.preventDefault()
    if (isPending) return
    const found = findProblems()
    const order = ["conditions", "name", ...LIMITS.map(({ field }) => field)] as const
    const first = order.find((field) => found[field])
    if (first) {
      flushSync(() => {
        setSubmitted(true)
        if (first !== "conditions" && first !== "name") setShowMore(true)
      })
      const target = first === "conditions" ? (draft.label.trim() && !draft.value.trim() ? "value" : "label") : first
      document.getElementById(`${id}-${target}`)?.focus()
      return
    }

    const changes = changesOf(draft, original, name)
    if (!rule) createRule.mutate({ ...changes, name: name.trim(), matchers, enabled: draft.enabled }, { onSuccess: onClose })
    else if (Object.keys(changes).length > 0) updateRule.mutate({ id: rule.id, patch: changes }, { onSuccess: onClose })
    else onClose()
  }

  function requestClose() {
    if (isPending) return
    const isChanged = JSON.stringify(draft) !== JSON.stringify(original)
    if (isChanged && !window.confirm("Close without saving your changes?")) return
    onClose()
  }

  // Profiles

  const defaultProfile = profiles.data?.profiles.find((profile) => profile.isDefault)
  const missingProfile = profiles.data && original.profile != null && !profiles.data.profiles.some((profile) => profile.name === original.profile) ? original.profile : null
  const profileOption = (value: string | null, label: ReactNode) => (
    <OptionRow key={value ?? ""} type="radio" name={`${id}-profile`} checked={draft.profile === value} onChange={() => update({ profile: value })}>
      {label}
    </OptionRow>
  )

  return (
    <Sheet
      open
      onOpenChange={(open) => !open && requestClose()}
      title={rule ? "Edit rule" : "New rule"}
      footer={
        <>
          {error && (
            <p role="alert" className="mb-2.5 text-critical">
              {error.message}
            </p>
          )}
          {rule && deleteStep === "asked" ? (
            <div className="flex flex-wrap items-center gap-2.5">
              <p className="mr-auto">Delete this rule? This can't be undone.</p>
              <Button variant="destructive" disabled={isPending} onClick={() => deleteRule.mutate(rule.id, { onSuccess: onClose })}>
                Delete rule
              </Button>
              <Button variant="outline" autoFocus disabled={isPending} onClick={() => setDeleteStep("declined")}>
                Keep it
              </Button>
            </div>
          ) : (
            <div className="flex flex-wrap gap-2.5">
              <Button type="submit" form={`${id}-form`} disabled={isPending}>
                {rule ? "Save rule" : "Create rule"}
              </Button>
              <Button variant="outline" disabled={isPending} onClick={requestClose}>
                Cancel
              </Button>
              {rule && (
                <Button
                  variant="destructive"
                  className="ml-auto"
                  autoFocus={deleteStep === "declined"}
                  disabled={isPending}
                  onClick={() => {
                    createRule.reset()
                    updateRule.reset()
                    setDeleteStep("asked")
                  }}
                >
                  Delete…
                </Button>
              )}
            </div>
          )}
        </>
      }
    >
      <form id={`${id}-form`} noValidate tabIndex={-1} onSubmit={handleSubmit} className="flex flex-col gap-5 focus-visible:outline-none">
        <Section title="When an alert has">
          <ul>
            {Object.entries(draft.matchers).map(([key, value]) => (
              <li key={key} className="flex items-center justify-between gap-3 border-b py-1.5">
                <span className="min-w-0 wrap-anywhere">
                  <code>{escapeDeceptive(key)}</code> is <code>{escapeDeceptive(value)}</code>
                </span>
                <Button variant="link" size="inline" className="text-[13px]" aria-label={`Remove the condition on ${key}`} onClick={() => removeCondition(key)}>
                  Remove
                </Button>
              </li>
            ))}
          </ul>

          {suggestions.length > 0 && (
            <div className="mt-3">
              <p id={`${id}-suggestions`} className="mb-1.5 text-[13px] text-muted-foreground">
                {alertLabels ? "Narrow it down with this alert's labels" : "From alerts firing now"}
              </p>
              <div role="group" aria-labelledby={`${id}-suggestions`} className="flex flex-wrap gap-2">
                {suggestions.map(([key, value]) => (
                  <button
                    key={JSON.stringify([key, value])}
                    type="button"
                    className="min-h-8 max-w-full rounded-md border px-2.5 py-1 text-left text-[13px] wrap-anywhere transition-colors hover:bg-muted max-md:min-h-10"
                    onClick={() => {
                      update({ matchers: { ...draft.matchers, [key]: value } })
                      // The chip is gone now.
                      document.getElementById(`${id}-label`)?.focus({ preventScroll: true })
                    }}
                  >
                    {escapeDeceptive(key)} is {escapeDeceptive(value)}
                  </button>
                ))}
              </div>
            </div>
          )}

          <div className="mt-3 flex flex-wrap gap-2" onKeyDown={handleConditionKey}>
            <Input
              id={`${id}-label`}
              aria-label="Label"
              placeholder="Label"
              className="w-auto flex-[1_1_110px]"
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              list={`${id}-labels`}
              value={draft.label}
              onChange={(e) => update({ label: e.target.value })}
              aria-invalid={problems.conditions != null || undefined}
              aria-describedby={problems.conditions && `${id}-conditions-error`}
            />
            <Input
              id={`${id}-value`}
              aria-label="Value"
              placeholder="Exact value"
              className="w-auto flex-[2_1_130px]"
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              list={`${id}-values`}
              value={draft.value}
              onChange={(e) => update({ value: e.target.value })}
              aria-invalid={problems.conditions != null || undefined}
              aria-describedby={problems.conditions && `${id}-conditions-error`}
            />
            <Button variant="outline" disabled={!canAdd} onClick={addTyped}>
              {Object.hasOwn(draft.matchers, draft.label.trim()) ? "Replace" : "Add"}
            </Button>
          </div>
          <datalist id={`${id}-labels`}>
            {[...knownLabels.keys()].sort().map((key) => (
              <option key={key} value={key} />
            ))}
          </datalist>
          <datalist id={`${id}-values`}>
            {[...(knownLabels.get(draft.label.trim()) ?? [])].sort().map((value) => (
              <option key={value} value={value} />
            ))}
          </datalist>
          <FieldError id={`${id}-conditions-error`}>{problems.conditions}</FieldError>

          <MatchResult matchers={matchers} ruleId={rule?.id} enabled={draft.enabled} />
        </Section>

        <Section title="Hand it to">
          {profiles.data ? (
            <div className="flex flex-col gap-1.5">
              {profileOption(
                null,
                <>
                  <span className="font-semibold">Default profile</span>
                  {defaultProfile ? <span className="text-muted-foreground">, now {defaultProfile.name}</span> : <span className="text-critical">, but there is none in the config file</span>}
                </>,
              )}
              {profiles.data.profiles.map((profile) =>
                profileOption(
                  profile.name,
                  <>
                    <span className="font-semibold">{profile.name}</span>
                    <span className="text-muted-foreground">, {profile.model}</span>
                  </>,
                ),
              )}
              {missingProfile != null &&
                profileOption(
                  missingProfile,
                  <>
                    <span className="font-semibold">{missingProfile}</span>
                    <span className="text-critical">, not in the config file</span>
                  </>,
                )}
            </div>
          ) : profiles.error ? (
            <p role="alert" className="text-critical">
              The profiles couldn't be loaded: {profiles.error.message}
            </p>
          ) : (
            <Skeleton className="h-20" />
          )}
        </Section>

        <Section title="When a tool needs approval">
          <div className="flex flex-col gap-1.5">
            <OptionRow type="radio" name={`${id}-approvals`} checked={!draft.yolo} onChange={() => update({ yolo: false })}>
              Ask me
            </OptionRow>
            <OptionRow type="radio" name={`${id}-approvals`} checked={draft.yolo} onChange={() => update({ yolo: true })}>
              Approve automatically
              <span className="block text-[13px] text-muted-foreground">{YOLO_WARNING} Questions still come to you.</span>
            </OptionRow>
          </div>
        </Section>

        <div>
          <label htmlFor={`${id}-name`} className="mb-1.5 block text-[15px] leading-snug font-semibold">
            Rule name
          </label>
          <Input
            id={`${id}-name`}
            className="scroll-my-12"
            autoComplete="off"
            value={name}
            onChange={(e) => update({ name: e.target.value })}
            aria-invalid={problems.name != null || undefined}
            aria-describedby={problems.name && `${id}-name-error`}
          />
          <FieldError id={`${id}-name-error`}>{problems.name}</FieldError>
          <label className="mt-3 flex items-start gap-2.5">
            <input type="checkbox" className="mt-0.5" checked={draft.enabled} onChange={(e) => update({ enabled: e.target.checked })} />
            <span>
              On
              <span className="block text-[13px] text-muted-foreground">While a rule is off, it hands nothing over.</span>
            </span>
          </label>
        </div>

        <div>
          <Button variant="link" size="inline" aria-expanded={showMore} aria-controls={`${id}-more`} className="aria-expanded:bg-transparent" onClick={() => setShowMore(!showMore)}>
            {showMore ? "Fewer options" : "More options"}
          </Button>
          <div id={`${id}-more`} hidden={!showMore} className="mt-3">
            <fieldset className="min-w-0">
              <legend className="font-semibold">Limits</legend>
              <p className="text-[13px] text-muted-foreground">A run that reaches one is stopped. Leave a field empty to use the default.</p>
              <div className="mt-2.5 grid gap-x-4 gap-y-3 sm:grid-cols-2">
                {LIMITS.map(({ field, label, unit, defaultOf }) => (
                  <div key={field}>
                    <label htmlFor={`${id}-${field}`} className="mb-1 block">
                      {label}
                    </label>
                    <Input
                      id={`${id}-${field}`}
                      className="scroll-my-12"
                      autoComplete="off"
                      inputMode={unit ? "decimal" : "numeric"}
                      placeholder={settings ? `${limitText(defaultOf(settings), unit)} (default)` : "Default"}
                      value={draft.limits[field]}
                      onChange={(e) => update({ limits: { ...draft.limits, [field]: e.target.value } })}
                      aria-invalid={problems[field] != null || undefined}
                      aria-describedby={problems[field] && `${id}-${field}-error`}
                    />
                    <FieldError id={`${id}-${field}-error`}>{problems[field]}</FieldError>
                  </div>
                ))}
              </div>
            </fieldset>
            <div className="mt-5">
              <h3 className="mb-1.5 font-semibold">Message to the agent</h3>
              {showMore && (
                <TemplateEditor
                  label="Message to the agent"
                  value={draft.messageTemplate}
                  onChange={(messageTemplate) => update({ messageTemplate })}
                  fallback={settings?.messageTemplate.value}
                  ruleName={name.trim() || undefined}
                  placeholder="Empty: uses the message template from Settings"
                />
              )}
            </div>
          </div>
        </div>
      </form>
    </Sheet>
  )
}
