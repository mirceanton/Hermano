import type { AlertListItem, DelegationRule } from "@hermano/shared"
import { useQueryClient } from "@tanstack/react-query"
import { useRef, useState } from "react"
import { Link } from "react-router"
import { AlertCard, type CardStanding } from "@/components/inbox/alert-card"
import { FiringChart } from "@/components/inbox/firing-chart"
import { NoRulePanel } from "@/components/inbox/no-rule-panel"
import { QuietPanel } from "@/components/inbox/quiet-panel"
import { StandingCounts } from "@/components/inbox/standing-counts"
import { useNow } from "@/components/inbox/use-now"
import { PageHeader } from "@/components/page-header"
import { RuleSheet } from "@/components/rule-sheet"
import { Button } from "@/components/ui/button"
import { Panel, PanelTitle } from "@/components/ui/panel"
import { Skeleton } from "@/components/ui/skeleton"
import { labelsOf, needsYou, useInbox, type AlertStanding, type InboxAlert } from "@/lib/inbox"
import { useProfiles, useRules } from "@/lib/queries"

const WITH_CARD: ReadonlySet<AlertStanding> = new Set(["decide", "your_turn", "stopped"])

function inboxTitle(count: number): string {
  if (count === 0) return "Nothing needs you"
  return count === 1 ? "1 alert needs you" : `${count} alerts need you`
}

/** An alert name as words, e.g. "Kube pod crash looping". */
function readableName(alertName: string): string {
  const words = alertName
    .replace(/([a-z\d])([A-Z])|([A-Z])(?=[A-Z][a-z])/g, "$1$3 $2")
    .split(/[\s_-]+/)
    .filter(Boolean)
  return words.map((word, i) => (i === 0 || word === word.toUpperCase() ? word : word.toLowerCase())).join(" ")
}

interface Card {
  alert: AlertListItem
  standing: CardStanding
}

/**
 * The alerts with a card. One that the person did something on keeps its card, whatever becomes of the alert, until
 * it is dismissed. While the page is open cards keep their order and new ones come last, so that nothing moves in
 * under the pointer.
 */
function useCards(alerts: InboxAlert[]) {
  const [kept, setKept] = useState<ReadonlyMap<number, AlertListItem>>(new Map())
  const [order, setOrder] = useState<number[]>([])

  const cards = new Map<number, Card>()
  for (const entry of alerts) if (WITH_CARD.has(entry.standing) || (kept.has(entry.alert.id) && entry.alert.latestDelegation)) cards.set(entry.alert.id, entry)
  const firing = new Set(alerts.map(({ alert }) => alert.id))
  for (const [id, alert] of kept) if (!firing.has(id)) cards.set(id, { alert, standing: "cleared" })

  const inOrder = [...order.filter((id) => cards.has(id)), ...[...cards.keys()].filter((id) => !order.includes(id))]
  if (inOrder.join() !== order.join()) setOrder(inOrder)

  return {
    cards: inOrder.map((id) => cards.get(id)!),
    keep: (alert: AlertListItem) => setKept((current) => new Map(current).set(alert.id, alert)),
    dismiss: (id: number) => setKept((current) => new Map([...current].filter(([other]) => other !== id))),
  }
}

function NothingFiring({ anyRules }: { anyRules: boolean }) {
  return (
    <Panel>
      <PanelTitle>No alert is firing</PanelTitle>
      <p className="mt-1 text-muted-foreground">
        {anyRules ? (
          <>
            New ones show up here. Those that have resolved are in the{" "}
            <Link to="/alerts" className="text-foreground underline underline-offset-[3px]">
              history
            </Link>
            .
          </>
        ) : (
          <>
            Alerts show up here once Alertmanager sends them. To have the agent look into them by itself,{" "}
            <Link to="/rules" className="text-foreground underline underline-offset-[3px]">
              create a rule
            </Link>
            .
          </>
        )}
      </p>
    </Panel>
  )
}

function InboxSkeleton() {
  return (
    <div role="status" aria-label="Loading alerts" className="flex flex-col gap-3">
      <Skeleton className="h-[68px]" />
      <div className="grid gap-3 min-[1100px]:grid-cols-2">
        <Skeleton className="h-60" />
        <Skeleton className="h-60" />
      </div>
      <Skeleton className="h-40" />
    </div>
  )
}

type OpenSheet = { rule: DelegationRule; showLimits: true } | { initial: { name: string; matchers: Record<string, string>; labels: Record<string, string> } }

function InboxContent({ alerts, rules, focusTitle }: { alerts: InboxAlert[]; rules: DelegationRule[]; focusTitle: () => void }) {
  const now = useNow()
  const profiles = useProfiles()
  const { cards, keep, dismiss } = useCards(alerts)
  const [sheet, setSheet] = useState<OpenSheet | null>(null)
  const opener = useRef<Element | null>(null)

  function openSheet(next: OpenSheet) {
    opener.current = document.activeElement
    setSheet(next)
  }

  /** The focus goes back to the button that opened the sheet, or to the title if the new rule took it away. */
  function closeSheet() {
    setSheet(null)
    requestAnimationFrame(() => {
      if (opener.current instanceof HTMLElement && opener.current.isConnected) opener.current.focus()
      else focusTitle()
    })
  }

  const carded = new Set(cards.map(({ alert }) => alert.id))
  const others = (...standings: AlertStanding[]) => alerts.filter(({ alert, standing }) => !carded.has(alert.id) && standings.includes(standing)).map(({ alert }) => alert)
  const [noRule, withAgent, done] = [others("no_rule"), others("working", "rule_waiting"), others("done")]

  return (
    <div className="flex flex-col gap-3">
      {alerts.length > 0 && <StandingCounts alerts={alerts} />}
      {cards.length > 0 && (
        <div className="grid gap-3 min-[1100px]:grid-cols-2">
          {cards.map(({ alert, standing }) => (
            <AlertCard
              key={alert.id}
              alert={alert}
              standing={standing}
              now={now}
              rule={rules.find((rule) => rule.id === alert.latestDelegation?.ruleId)}
              onTouch={() => keep(alert)}
              onDismiss={() => {
                dismiss(alert.id)
                focusTitle()
              }}
              onRaiseLimit={(rule) => openSheet({ rule, showLimits: true })}
            />
          ))}
        </div>
      )}
      {noRule.length > 0 && (
        <NoRulePanel
          alerts={noRule}
          rules={rules}
          profiles={profiles.data}
          now={now}
          onHanded={focusTitle}
          onCreateRule={(alert) => openSheet({ initial: { name: readableName(alert.alertName), matchers: { alertname: alert.alertName }, labels: labelsOf(alert) } })}
        />
      )}
      {(withAgent.length > 0 || done.length > 0) && (
        <div className="grid gap-3 md:grid-cols-2">
          {withAgent.length > 0 && <QuietPanel title="With the agent" alerts={withAgent} now={now} />}
          {done.length > 0 && <QuietPanel title="Done, still firing" alerts={done} now={now} />}
        </div>
      )}
      {alerts.length > 0 ? <FiringChart alerts={alerts} now={now} /> : <NothingFiring anyRules={rules.length > 0} />}
      {sheet && <RuleSheet {...sheet} onClose={closeSheet} />}
    </div>
  )
}

export function InboxPage() {
  const { alerts, error } = useInbox()
  const rules = useRules()
  const queryClient = useQueryClient()
  const title = useRef<HTMLSpanElement>(null)

  function retry() {
    void queryClient.refetchQueries({ queryKey: ["alerts", "firing"] })
    void queryClient.refetchQueries({ queryKey: ["rules"] })
  }

  return (
    <>
      <PageHeader
        title={
          <span ref={title} tabIndex={-1} className="outline-none">
            {alerts ? inboxTitle(alerts.filter(({ standing }) => needsYou(standing)).length) : "Inbox"}
          </span>
        }
      />
      {error && (
        <Panel role="alert" className="mb-3 flex flex-wrap items-center justify-between gap-3">
          <p className="min-w-0 break-words">
            <span className="text-critical">{alerts ? "Couldn't refresh the alerts." : "Couldn't load the alerts."}</span> {error.message}
          </p>
          <Button variant="outline" onClick={retry}>
            Try again
          </Button>
        </Panel>
      )}
      {alerts && rules.data ? <InboxContent alerts={alerts} rules={rules.data} focusTitle={() => title.current?.focus()} /> : !error && <InboxSkeleton />}
    </>
  )
}
