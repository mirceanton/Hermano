import { outcomeIs, type AlertDetail as Alert, type Delegation, type DelegationRule } from "@hermano/shared"
import { useQueryClient } from "@tanstack/react-query"
import { useEffect, useRef, useState, type ReactNode } from "react"
import { Link, useParams } from "react-router"
import { AboutAlert } from "@/components/alert/about-alert"
import { CasePanel, type CaseActions } from "@/components/alert/case-panel"
import { EarlierEpisodes, EarlierRuns, Timeline } from "@/components/alert/history-panels"
import { Steps, stepsOf } from "@/components/alert/steps"
import { DelegationReport } from "@/components/delegation-report"
import { useNow } from "@/components/inbox/use-now"
import { RuleSheet } from "@/components/rule-sheet"
import { Button } from "@/components/ui/button"
import { Panel, PanelTitle } from "@/components/ui/panel"
import { Skeleton } from "@/components/ui/skeleton"
import { useLiveDelegation } from "@/lib/delegation-stream"
import { alertTitle, formatExactTime, formatRelativeTime, formatSpan } from "@/lib/format"
import { alertStanding, coveringRule, labelsOf, needsYou, useInbox } from "@/lib/inbox"
import { useAlert, useDelegateAlert, useRules } from "@/lib/queries"
import { severityName, severityTextClass } from "@/lib/severity"

const LINK = "font-medium underline decoration-input underline-offset-[3px] hover:decoration-current"

/** The next alert in the inbox that needs a person, starting over at its end. */
function NextLink({ alertId }: { alertId: number }) {
  const { alerts = [] } = useInbox()
  const here = alerts.findIndex(({ alert }) => alert.id === alertId)
  const next = [...alerts.slice(here + 1), ...alerts.slice(0, Math.max(here, 0))].find(({ standing }) => needsYou(standing))
  if (!next) return null
  return (
    <Link to={`/alerts/${next.alert.id}`} className={`${LINK} min-w-0 truncate`}>
      Next: {alertTitle(next.alert)}
    </Link>
  )
}

/** Keyed by the alert, as a link to another one would otherwise take what was entered here, and the error of a failed action, along. */
export function AlertDetailPage() {
  const { id } = useParams<{ id: string }>()
  return <AlertDetail key={id} alertId={Number(id)} />
}

function AlertDetail({ alertId }: { alertId: number }) {
  const { data: alert, isLoading, error } = useAlert(alertId)
  const rules = useRules()
  const delegate = useDelegateAlert(alertId)
  const title = useRef<HTMLHeadingElement>(null)
  const [sheet, setSheet] = useState<{ raise: DelegationRule } | "create" | null>(null)
  const now = useNow()

  // Without its rules, an alert that was never handed over can't be placed.
  if (isLoading || (alert && rules.isLoading)) {
    return (
      <div className="flex flex-col gap-3" role="status" aria-label="Loading">
        <Skeleton className="h-5 w-32" />
        <Skeleton className="h-20" />
        <Skeleton className="h-48" />
      </div>
    )
  }
  if (!alert) {
    return (
      <div>
        <Link to="/" className={LINK}>
          Back to inbox
        </Link>
        <p className="mt-3 text-muted-foreground">{error?.message ?? "Alert not found."}</p>
      </div>
    )
  }

  const resolved = alert.resolvedAt != null
  const latest = alert.delegations.find((run) => run.id === alert.latestDelegation?.id) ?? null
  const focusTitle = () => title.current?.focus()
  const actions: CaseActions = {
    handOver: (options) => delegate.mutate(options, { onSuccess: focusTitle }),
    handingOver: delegate.isPending,
    handOverError: delegate.error,
    createRule: () => setSheet("create"),
    onChanged: focusTitle,
  }
  const view = { alert, rules: rules.data ?? [], actions, now, onRaiseLimit: (rule: DelegationRule) => setSheet({ raise: rule }) }

  return (
    <div>
      <div className="mb-3 flex items-baseline justify-between gap-5">
        <Link to={resolved ? "/alerts" : "/"} className={`${LINK} shrink-0`}>
          {resolved ? "Back to history" : "Back to inbox"}
        </Link>
        <NextLink alertId={alertId} />
      </div>

      <Panel>
        <h1 ref={title} tabIndex={-1} className="text-xl leading-snug font-semibold wrap-anywhere">
          {alertTitle(alert)}
        </h1>
        <p className="mt-1.5 wrap-anywhere">
          <span className={`font-semibold ${severityTextClass(alert.severity)}`}>{severityName(alert.severity)}</span> · {alert.alertName} ·{" "}
          {alert.resolvedAt != null ? (
            <>
              <span title={formatExactTime(alert.resolvedAt)}>resolved {formatRelativeTime(alert.resolvedAt)}</span>,{" "}
              <span title={`Since ${formatExactTime(alert.startsAt)}`}>lasted {formatSpan(alert.resolvedAt - alert.startsAt)}</span>
            </>
          ) : (
            <span title={`Since ${formatExactTime(alert.startsAt)}`}>firing for {formatSpan(now - alert.startsAt)}</span>
          )}
        </p>
      </Panel>

      {latest ? <RunView key={latest.id} {...view} latest={latest} /> : <AlertView {...view} run={null} />}

      {sheet === "create" && <RuleSheet initial={{ name: alert.alertName, matchers: { alertname: alert.alertName }, labels: labelsOf(alert) }} onClose={() => setSheet(null)} />}
      {sheet !== null && sheet !== "create" && <RuleSheet rule={sheet.raise} showLimits onClose={() => setSheet(null)} />}
    </div>
  )
}

interface ViewProps {
  alert: Alert
  rules: DelegationRule[]
  actions: CaseActions
  now: number
  onRaiseLimit: (rule: DelegationRule) => void
}

/** An alert with its latest run as it happens. Keyed by the run, as each has a stream of its own. */
function RunView({ latest, ...view }: ViewProps & { latest: Delegation }) {
  const { data, live, isPending, error } = useLiveDelegation(latest.id)
  const queryClient = useQueryClient()
  // The stream is ahead of the alert, except that nothing follows once a run has finished.
  const run = data && latest.state !== "finished" ? data.delegation : latest

  // The alert is asked for less often than the stream reports.
  const behind = run.state !== latest.state || run.waitingForSlot !== latest.waitingForSlot
  useEffect(() => {
    if (behind) void queryClient.invalidateQueries({ queryKey: ["alerts"] })
  }, [behind, queryClient])

  const steps = stepsOf(data?.entries ?? [])
  const turn = run.state === "finished" ? null : live
  const lastCall = steps.findLast((step) => step.type === "call")

  return (
    <AlertView {...view} run={run} requests={data?.pendingRequests} lastTool={lastCall?.name}>
      <Panel>
        <div className="mb-1 flex flex-wrap items-baseline justify-between gap-x-4">
          <PanelTitle>What the agent did</PanelTitle>
          <Link to={`/delegations/${run.id}`} className={`${LINK} text-[13px]`}>
            Full transcript
          </Link>
        </div>
        {steps.length > 0 || turn ? (
          <Steps steps={steps} live={turn} />
        ) : isPending ? (
          <Skeleton className="mt-2 h-16" />
        ) : (
          <p role={error ? "alert" : undefined} className={error ? "text-destructive" : "text-muted-foreground"}>
            {error?.message ?? (run.state === "finished" ? "No steps were recorded." : "Nothing yet.")}
          </p>
        )}
      </Panel>
    </AlertView>
  )
}

function AlertView({ alert, rules, actions, now, onRaiseLimit, run, requests, lastTool, children }: ViewProps & {
  run: Delegation | null
  requests?: Parameters<typeof CasePanel>[0]["requests"] | undefined
  lastTool?: string | undefined
  /** What the agent did. */
  children?: ReactNode
}) {
  const summary = alert.latestDelegation
  const current = summary && run ? { ...alert, latestDelegation: { ...summary, state: run.state, outcome: run.outcome, waitingForSlot: run.waitingForSlot } } : alert
  const inFlight = run !== null && run.state !== "finished"
  const standing = alert.resolvedAt == null || inFlight ? alertStanding(current, rules) : null
  const covered = coveringRule(alert, rules) !== null
  const limitRule = (run && rules.find((rule) => (run.ruleId !== null ? rule.id === run.ruleId : rule.name === run.rule.basedOn))) ?? null

  // What the first panel already says isn't repeated in the report.
  const stopped = outcomeIs("retryable", run?.outcome)
  const hasReport = run?.outcome && (!stopped || run.rootCause || run.actionsTaken?.length || run.followUp)

  return (
    <div className="mt-3 grid gap-3 min-[1100px]:grid-cols-[minmax(0,1fr)_300px] min-[1100px]:items-start">
      <div className="flex min-w-0 flex-col gap-3">
        <CasePanel
          alert={alert}
          standing={standing}
          run={run}
          requests={requests ?? summary?.pendingInput?.requests ?? []}
          lastTool={lastTool ?? summary?.lastTool ?? null}
          rule={limitRule}
          covered={covered}
          onRaiseLimit={onRaiseLimit}
          actions={actions}
          now={now}
        />
        {run?.rule.name === "manual" && !covered && (
          <p className="px-1">
            You handed this over by hand.{" "}
            <Button variant="link" size="inline" className="whitespace-normal" onClick={actions.createRule}>
              Always do this for {alert.alertName}
            </Button>
          </p>
        )}
        {run && hasReport && (
          <Panel>
            <PanelTitle className="mb-1.5">Agent's report</PanelTitle>
            <DelegationReport delegation={run} omit={stopped ? "summary" : standing === "your_turn" ? "followUp" : undefined} />
          </Panel>
        )}
        {children}
        <EarlierRuns runs={alert.delegations.filter((other) => other.id !== run?.id).reverse()} />
        <EarlierEpisodes episodes={alert.relatedEpisodes} />
        <Timeline events={alert.timeline} />
      </div>
      <AboutAlert alert={alert} run={run} />
    </div>
  )
}
