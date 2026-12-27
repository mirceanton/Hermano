import { matchRule, outcomeIs, type AlertListItem, type DelegationRule } from "@hermano/shared"
import { useMemo } from "react"
import { useFiringAlerts, useRules } from "@/lib/queries"
import { severityLevel } from "@/lib/severity"

/**
 * Where a firing alert stands, from the point of view of the person looking at it:
 *
 * - `decide`: the agent asks for approvals or answers.
 * - `your_turn`: the agent finished and left something to a person, or didn't say how it went.
 * - `stopped`: the run ended before the agent was done, and can simply be tried again.
 * - `no_rule`: nobody is on it, and no rule will change that.
 * - `rule_waiting`: nobody is on it yet, but a rule hands it over with Alertmanager's next notification.
 * - `working`: the agent is on it, or it waits for its turn.
 * - `done`: the agent says it is dealt with, but it is still firing.
 */
export type AlertStanding = "decide" | "your_turn" | "stopped" | "no_rule" | "rule_waiting" | "working" | "done"

/** The labels that rules are matched against. */
export function labelsOf(alert: Pick<AlertListItem, "alertName" | "labels">) {
  return { alertname: alert.alertName, ...alert.labels }
}

/** The enabled rule that applies to an alert, if any. */
export function coveringRule(alert: Pick<AlertListItem, "alertName" | "labels">, rules: readonly DelegationRule[]): DelegationRule | null {
  return matchRule(labelsOf(alert), rules.filter((rule) => rule.enabled))
}

export function alertStanding(alert: AlertListItem, rules: readonly DelegationRule[]): AlertStanding {
  const latest = alert.latestDelegation
  if (!latest) return coveringRule(alert, rules) ? "rule_waiting" : "no_rule"
  if (latest.state === "awaiting_input") return "decide"
  if (latest.state !== "finished") return "working"
  if (outcomeIs("retryable", latest.outcome)) return "stopped"
  return outcomeIs("needsAttention", latest.outcome) ? "your_turn" : "done"
}

const NEEDS_YOU: ReadonlySet<AlertStanding> = new Set(["decide", "your_turn", "stopped", "no_rule"])

export function needsYou(standing: AlertStanding): boolean {
  return NEEDS_YOU.has(standing)
}

export interface InboxAlert {
  alert: AlertListItem
  standing: AlertStanding
}

const SEVERITY_ORDER = { critical: 0, warning: 1, other: 2 } as const

/** Every firing alert with where it stands: the most severe first, then the one that has been firing longest. `alerts` is undefined while loading. */
export function useInbox(): { alerts: InboxAlert[] | undefined; error: Error | null } {
  const firing = useFiringAlerts()
  const rules = useRules()
  const alerts = useMemo(() => {
    if (!firing.data || !rules.data) return undefined
    return firing.data.data
      .map((alert) => ({ alert, standing: alertStanding(alert, rules.data) }))
      .sort((a, b) => SEVERITY_ORDER[severityLevel(a.alert.severity)] - SEVERITY_ORDER[severityLevel(b.alert.severity)] || a.alert.startsAt - b.alert.startsAt || a.alert.id - b.alert.id)
  }, [firing.data, rules.data])
  return { alerts, error: firing.error ?? rules.error }
}
