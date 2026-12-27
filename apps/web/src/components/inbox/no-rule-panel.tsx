import { matchRule, type AlertListItem, type DelegationRule, type ProfilesResponse } from "@hermano/shared"
import { Link } from "react-router"
import { Button } from "@/components/ui/button"
import { Panel, PanelTitle } from "@/components/ui/panel"
import { alertTitle, formatExactTime, formatShortMs } from "@/lib/format"
import { labelsOf } from "@/lib/inbox"
import { useDelegateAlert } from "@/lib/queries"
import { severityName } from "@/lib/severity"

/** Who gets an alert that no enabled rule covers, as the server decides it: a disabled rule that matches still tells who knows about it. */
function handTo(alert: AlertListItem, rules: readonly DelegationRule[], profiles: ProfilesResponse | undefined): { profile: string } | { problem: string | null } {
  if (!profiles) return { problem: null }
  const rule = matchRule(labelsOf(alert), rules)
  const profile = rule?.profile ?? profiles.profiles.find((candidate) => candidate.isDefault)?.name
  if (!profile) return { problem: profiles.profiles.length > 0 ? "There is no default profile to hand it to." : "There is no profile to hand it to. Profiles come from the config file." }
  if (!profiles.profiles.some((candidate) => candidate.name === profile)) return { problem: `The rule “${rule?.name}” names the profile ${profile}, which isn't in the config file.` }
  return { profile }
}

interface RowProps {
  alert: AlertListItem
  rules: readonly DelegationRule[]
  profiles: ProfilesResponse | undefined
  now: number
  onHanded: () => void
  onCreateRule: () => void
}

function Row({ alert, rules, profiles, now, onHanded, onCreateRule }: RowProps) {
  const delegate = useDelegateAlert(alert.id)
  const target = handTo(alert, rules, profiles)
  const title = alertTitle(alert)
  const profile = "profile" in target ? target.profile : null
  const problem = delegate.error?.message ?? ("problem" in target ? target.problem : null)

  return (
    <li className="flex flex-wrap items-center justify-between gap-x-5 gap-y-2 border-t py-2">
      <div className="min-w-0 flex-[1_1_300px]">
        <Link to={`/alerts/${alert.id}`} className="font-medium break-words underline-offset-[3px] hover:underline">
          {title}
        </Link>
        <p className="text-[13px] text-muted-foreground" title={`Since ${formatExactTime(alert.startsAt)}`}>
          {severityName(alert.severity)}, firing for {formatShortMs(now - alert.startsAt)}
        </p>
        {problem && (
          <p role={delegate.isError ? "alert" : undefined} className={delegate.isError ? "text-[13px] break-words text-critical" : "text-[13px] break-words text-muted-foreground"}>
            {problem}
          </p>
        )}
      </div>
      <div className="flex flex-wrap gap-2">
        <Button
          variant="outline"
          disabled={!profile || delegate.isPending || delegate.isSuccess}
          aria-label={`Hand to ${profile ?? "agent"}: ${title}`}
          // Leaves the profile to the server, which then also applies the other settings of that rule.
          onClick={() => void delegate.mutateAsync({}).then(onHanded, () => {})}
        >
          Hand to {profile ?? "agent"}
        </Button>
        <Button variant="outline" aria-label={`Create a rule: ${title}`} onClick={onCreateRule}>
          Create a rule
        </Button>
      </div>
    </li>
  )
}

export function NoRulePanel({ alerts, onCreateRule, ...row }: Omit<RowProps, "alert" | "onCreateRule"> & { alerts: AlertListItem[]; onCreateRule: (alert: AlertListItem) => void }) {
  return (
    <Panel className="pb-1.5">
      <PanelTitle className="pb-2.5 text-warning">
        {alerts.length === 1 ? "No rule covers this alert, so nobody is on it" : `No rule covers these ${alerts.length} alerts, so nobody is on them`}
      </PanelTitle>
      <ul>
        {alerts.map((alert) => (
          <Row key={alert.id} alert={alert} onCreateRule={() => onCreateRule(alert)} {...row} />
        ))}
      </ul>
    </Panel>
  )
}
