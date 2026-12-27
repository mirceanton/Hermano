import { escapeDeceptive, type AlertListItem, type DelegationRule, type LabelMap, type ProfilesResponse } from "@hermano/shared"
import { useQueryClient } from "@tanstack/react-query"
import { useMemo, useRef, useState } from "react"
import { Link } from "react-router"
import { FilterChips } from "@/components/filter-chips"
import { PageHeader } from "@/components/page-header"
import { RuleSheet } from "@/components/rule-sheet"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Panel, PanelTitle } from "@/components/ui/panel"
import { SkeletonRows } from "@/components/ui/skeleton"
import { Cell, ColumnHeader, RowHeader, Table } from "@/components/ui/table"
import { alertTitle } from "@/lib/format"
import { coveringRule, labelsOf } from "@/lib/inbox"
import { useFiringAlerts, useProfiles, useRules, useUpdateRule } from "@/lib/queries"

type Status = "all" | "on" | "off"

/** What the rule sheet is open for: a rule, or a new one with what it starts from. */
type Editing = { rule: DelegationRule } | { initial?: { matchers: LabelMap; labels: LabelMap } }

function groupBy<T, K>(items: readonly T[], keyOf: (item: T) => K): Map<K, T[]> {
  const groups = new Map<K, T[]>()
  for (const item of items) groups.set(keyOf(item), [...(groups.get(keyOf(item)) ?? []), item])
  return groups
}

/** The labels that all of the alerts have with the same value. */
function commonLabels(alerts: readonly AlertListItem[]): LabelMap {
  const [first, ...others]: LabelMap[] = alerts.map(labelsOf)
  return Object.fromEntries(Object.entries(first ?? {}).filter(([key, value]) => others.every((labels) => labels[key] === value)))
}

/** The firing alerts that no enabled rule matches, those of the same name as one line. */
function UncoveredAlerts({ alerts, onCreate }: { alerts: AlertListItem[]; onCreate: (initial: { matchers: LabelMap; labels: LabelMap }) => void }) {
  const byName = [...groupBy(alerts, (alert) => alert.alertName)]
  if (byName.length === 0) return null
  return (
    <Panel className="mb-5 pb-1" aria-labelledby="uncovered-title">
      <PanelTitle id="uncovered-title" className="pb-2.5 text-warning">
        {alerts.length === 1 ? "1 firing alert has no rule" : `${alerts.length} firing alerts have no rule`}
      </PanelTitle>
      <ul>
        {byName.map(([alertName, group]) => {
          const [only] = group
          const title = group.length === 1 && only ? alertTitle(only) : `${alertName}, ${group.length} alerts`
          return (
            <li key={alertName} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-t py-2">
              <span className="min-w-0 wrap-anywhere">
                {group.length === 1 && only ? (
                  <Link to={`/alerts/${only.id}`} className="underline-offset-[3px] hover:underline">
                    {title}
                  </Link>
                ) : (
                  title
                )}
              </span>
              <Button variant="outline" aria-label={`Create a rule: ${title}`} onClick={() => onCreate({ matchers: { alertname: alertName }, labels: commonLabels(group) })}>
                Create a rule
              </Button>
            </li>
          )
        })}
      </ul>
    </Panel>
  )
}

function ProfileText({ rule, profiles }: { rule: DelegationRule; profiles: ProfilesResponse | undefined }) {
  if (rule.profile == null) {
    const defaultProfile = profiles?.profiles.find((profile) => profile.isDefault)
    if (profiles && !defaultProfile) return <span className="text-critical">no default profile</span>
    return defaultProfile ? `default (${defaultProfile.name})` : "default"
  }
  const isMissing = profiles && !profiles.profiles.some((profile) => profile.name === rule.profile)
  return (
    <>
      {rule.profile}
      {isMissing && <span className="block text-critical">not in the config file</span>}
    </>
  )
}

function FiringNow({ alerts }: { alerts: AlertListItem[] }) {
  const [first] = alerts
  if (!first) return <span className="text-muted-foreground">None</span>
  return (
    <Link to={alerts.length === 1 ? `/alerts/${first.id}` : "/"} className="underline decoration-input underline-offset-[3px] hover:decoration-current">
      {alerts.length === 1 ? "1 alert" : `${alerts.length} alerts`}
    </Link>
  )
}

function RuleRow({ rule, profiles, firing, onEdit, onToggled }: {
  rule: DelegationRule
  profiles: ProfilesResponse | undefined
  /** The firing alerts this rule applies to; undefined while loading. */
  firing: AlertListItem[] | undefined
  onEdit: () => void
  onToggled: () => void
}) {
  const queryClient = useQueryClient()
  const updateRule = useUpdateRule()
  const enabled = updateRule.isPending ? (updateRule.variables.patch.enabled ?? rule.enabled) : rule.enabled

  function toggle(next: boolean) {
    // The checkbox stays usable, so that it keeps the focus.
    if (updateRule.isPending) return
    updateRule.mutate(
      { id: rule.id, patch: { enabled: next } },
      {
        onSuccess: (updated) => {
          queryClient.setQueryData<DelegationRule[]>(["rules"], (rules) => rules?.map((other) => (other.id === updated.id ? updated : other)))
          onToggled()
        },
      },
    )
  }

  return (
    <>
      <tr className="hover:bg-muted/40">
        <RowHeader className="wrap-anywhere">
          <button type="button" className="text-left font-semibold underline-offset-[3px] hover:underline" onClick={onEdit}>
            {rule.name}
          </button>
        </RowHeader>
        <Cell className="wrap-anywhere">
          {Object.entries(rule.matchers).map(([key, value]) => (
            <code key={key} className="block">
              {escapeDeceptive(key)} = {escapeDeceptive(value)}
            </code>
          ))}
        </Cell>
        <Cell className="wrap-anywhere max-lg:hidden">
          <ProfileText rule={rule} profiles={profiles} />
        </Cell>
        <Cell className="max-lg:hidden">{rule.yolo ? "Automatic" : "Ask me"}</Cell>
        <Cell className="max-lg:hidden">{firing && <FiringNow alerts={firing} />}</Cell>
        <Cell>
          <input
            type="checkbox"
            className="block size-[17px] max-md:size-6"
            aria-label={`${rule.name} is on`}
            aria-busy={updateRule.isPending}
            checked={enabled}
            onChange={(e) => toggle(e.target.checked)}
          />
        </Cell>
        <Cell className="max-md:hidden">
          <Button variant="link" size="inline" className="text-[13px]" aria-label={`Edit ${rule.name}`} onClick={onEdit}>
            Edit
          </Button>
        </Cell>
      </tr>
      {updateRule.error && (
        <tr>
          <td colSpan={7} className="px-3.5 pb-2">
            <p role="alert" className="text-critical">
              The rule couldn't be turned {updateRule.variables.patch.enabled ? "on" : "off"}: {updateRule.error.message}
            </p>
          </td>
        </tr>
      )}
    </>
  )
}

function matchesSearch(rule: DelegationRule, query: string): boolean {
  const conditions = Object.entries(rule.matchers).flatMap(([key, value]) => [`${key} = ${value}`, `${key}=${value}`])
  return [rule.name, rule.profile ?? "default", ...conditions].some((text) => text.toLowerCase().includes(query))
}

export function RulesPage() {
  const { data: rules, error: rulesError } = useRules()
  const { data: firing } = useFiringAlerts()
  const { data: profiles } = useProfiles()

  const [search, setSearch] = useState("")
  const [status, setStatus] = useState<Status>("all")
  const [editing, setEditing] = useState<Editing | null>(null)
  const newRuleButton = useRef<HTMLButtonElement>(null)
  const searchField = useRef<HTMLInputElement>(null)

  /** The firing alerts by the ID of the rule that applies to them; null for those without one. */
  const alertsByRule = useMemo(() => (rules && firing ? groupBy(firing.data, (alert) => coveringRule(alert, rules)?.id ?? null) : undefined), [rules, firing])

  const found = useMemo(() => (rules ?? []).filter((rule) => matchesSearch(rule, search.trim().toLowerCase())), [rules, search])
  const shown = status === "all" ? found : found.filter((rule) => rule.enabled === (status === "on"))
  const onCount = found.filter((rule) => rule.enabled).length

  function closeSheet() {
    setEditing(null)
    // What the sheet was opened from may be gone, with the rule that was deleted.
    setTimeout(() => {
      if (document.activeElement === document.body) newRuleButton.current?.focus()
    }, 50)
  }

  return (
    <>
      <PageHeader
        title="Rules"
        description="A rule hands matching alerts to the agent. If several match, the one with the most conditions applies, then the oldest."
        actions={
          <Button ref={newRuleButton} onClick={() => setEditing({})}>
            New rule
          </Button>
        }
      />

      {alertsByRule && <UncoveredAlerts alerts={alertsByRule.get(null) ?? []} onCreate={(initial) => setEditing({ initial })} />}

      {rulesError && (
        <p role="alert" className="mb-3.5 text-critical">
          The rules couldn't be loaded: {rulesError.message}
        </p>
      )}
      {!rules && !rulesError && <SkeletonRows />}
      {rules?.length === 0 && <Panel>There are no rules yet. Until there is one, nothing is handed to the agent unless you do it by hand.</Panel>}

      {rules && rules.length > 0 && (
        <>
          <div className="mb-3.5 flex flex-wrap gap-3">
            <Input ref={searchField} type="search" aria-label="Search rules" placeholder="Search names and conditions" value={search} onChange={(e) => setSearch(e.target.value)} className="max-w-[300px]" />
            <FilterChips
              label="Show"
              options={[
                { value: "all", label: "All", count: found.length },
                { value: "on", label: "On", count: onCount },
                { value: "off", label: "Off", count: found.length - onCount },
              ]}
              value={status}
              onChange={setStatus}
            />
          </div>

          {shown.length > 0 ? (
            <Table>
              <thead>
                <tr>
                  <ColumnHeader className="w-[38%] lg:w-[24%]">Rule</ColumnHeader>
                  <ColumnHeader>When</ColumnHeader>
                  <ColumnHeader className="w-[14%] max-lg:hidden">Profile</ColumnHeader>
                  <ColumnHeader className="w-[11%] max-lg:hidden">Approvals</ColumnHeader>
                  <ColumnHeader className="w-[10%] max-lg:hidden">Firing now</ColumnHeader>
                  <ColumnHeader className="w-12">On</ColumnHeader>
                  <ColumnHeader className="w-14 max-md:hidden">
                    <span className="sr-only">Actions</span>
                  </ColumnHeader>
                </tr>
              </thead>
              <tbody>
                {shown.map((rule) => (
                  <RuleRow
                    key={rule.id}
                    rule={rule}
                    profiles={profiles}
                    firing={alertsByRule && (alertsByRule.get(rule.id) ?? [])}
                    onEdit={() => setEditing({ rule })}
                    // With a filter on, the rule leaves the list and takes the focus with it.
                    onToggled={() => status !== "all" && searchField.current?.focus()}
                  />
                ))}
              </tbody>
            </Table>
          ) : (
            <Panel>
              No rule matches.{" "}
              <Button
                variant="link"
                size="inline"
                onClick={() => {
                  setSearch("")
                  setStatus("all")
                  searchField.current?.focus()
                }}
              >
                Clear search and filter
              </Button>
            </Panel>
          )}
        </>
      )}

      {editing && ("rule" in editing ? <RuleSheet key={editing.rule.id} rule={editing.rule} onClose={closeSheet} /> : <RuleSheet key="new" initial={editing.initial} onClose={closeSheet} />)}
    </>
  )
}
