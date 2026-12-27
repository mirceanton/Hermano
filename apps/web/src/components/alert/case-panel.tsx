import { escapeDeceptiveProse, outcomeIs, type AlertDetail, type Delegation, type DelegationOutcome, type DelegationRule, type HitlRequest } from "@hermano/shared"
import { LoaderCircle } from "lucide-react"
import type { ReactNode } from "react"
import { Link } from "react-router"
import { ApproveAll } from "@/components/alert/approve-all"
import { HandOver } from "@/components/alert/hand-over"
import { StopAgent } from "@/components/alert/stop-agent"
import { Decision } from "@/components/decision"
import { outcomeText, outcomeTextClass, SLOT_REASON } from "@/components/outcome-text"
import { SummaryMarkdown } from "@/components/summary-markdown"
import { exactToolLabel } from "@/components/tool-call-box"
import { Button } from "@/components/ui/button"
import { Panel, PanelTitle } from "@/components/ui/panel"
import type { DelegateOptions } from "@/lib/api"
import { formatSpan } from "@/lib/format"
import type { AlertStanding } from "@/lib/inbox"

const STOPPED_TITLES: Partial<Record<DelegationOutcome, string>> = {
  cancelled: "The agent was stopped",
  timed_out: "The agent ran out of time",
  limit_exceeded: "The agent reached its limit",
  dispatch_failed: "The agent couldn't start",
  failed: "The agent couldn't finish",
}

export interface CaseActions {
  handOver: (options: DelegateOptions) => void
  handingOver: boolean
  handOverError: Error | null
  createRule: () => void
  /** Moves the focus to the top, after something that removes the control that had it. */
  onChanged: () => void
}

function Buttons({ children }: { children: ReactNode }) {
  return <div className="mt-3.5 flex flex-wrap items-center gap-2.5">{children}</div>
}

function ErrorText({ error }: { error: Error | null }) {
  if (!error) return null
  return (
    <p role="alert" className="mt-2 text-destructive">
      {error.message}
    </p>
  )
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1)
}

/** The first panel of an alert's page: where it stands and what can be done about it now. */
export function CasePanel({ alert, standing, run, requests, lastTool, rule, covered, onRaiseLimit, actions, now }: {
  alert: AlertDetail
  /** Null for a resolved alert that no agent is working on. */
  standing: AlertStanding | null
  /** The latest run, if any. */
  run: Delegation | null
  requests: HitlRequest[]
  lastTool: string | null
  /** The rule whose limits the run had, if it still exists. */
  rule: DelegationRule | null
  /** Whether an enabled rule matches the alert. */
  covered: boolean
  onRaiseLimit: (rule: DelegationRule) => void
  actions: CaseActions
  now: number
}) {
  const { manualRoute: route } = alert
  const rerunButton = (label: string, variant: "default" | "outline" = "default") => (
    <Button variant={variant} disabled={actions.handingOver} onClick={() => actions.handOver({ yolo: false })}>
      {label}
    </Button>
  )
  const rerunWith = (
    <details className="mt-3.5">
      <summary className="text-[13px] font-medium">Run again with another profile</summary>
      <div className="mt-3">
        <HandOver route={route} submitLabel="Run again" pending={actions.handingOver} onSubmit={actions.handOver} />
      </div>
    </details>
  )

  if (standing === "decide" && run) {
    const input = alert.latestDelegation?.pendingInput
    const explanation = input?.explanation?.trim()
    const tools = requests.flatMap((request) => (request.type === "approval_request" ? request.tools : []))
    return (
      <Panel>
        <PanelTitle className="wrap-anywhere">
          {tools.length === 0 ? "The agent has a question" : `The agent wants to run ${tools.length === 1 ? exactToolLabel(tools[0]!) : `${tools.length} tools`}`}
        </PanelTitle>
        <div className="mt-1.5 mb-3 max-w-[80ch]">{explanation && <p className="wrap-anywhere whitespace-pre-wrap">It says: “{escapeDeceptiveProse(explanation)}”</p>}</div>
        <Decision
          delegationId={run.id}
          requests={requests}
          onAnswered={actions.onChanged}
          extra={input && <span className="text-[13px] text-muted-foreground">Waits for you another {formatSpan(input.answerBy - now)}</span>}
        />
        <div className="mt-4 flex flex-col items-start gap-3">
          {!run.yolo && <ApproveAll delegationId={run.id} onApproved={actions.onChanged} />}
          {tools.length > 0 && (
            <Link to="/profiles" className="text-[13px] font-medium underline decoration-input underline-offset-[3px] hover:decoration-current">
              See what the agent may do without asking
            </Link>
          )}
          <StopAgent alertId={alert.id} started onStopped={actions.onChanged} />
        </div>
      </Panel>
    )
  }

  if (standing === "working" && run) {
    const queued = run.waitingForSlot
    const pending = run.state === "pending"
    let title = "The agent is on it"
    if (queued) title = pending ? "Queued" : "Waiting to continue"
    else if (pending) title = "The agent is starting"
    return (
      <Panel>
        <div className="flex items-center gap-2.5">
          {!queued && <LoaderCircle className="size-4 shrink-0 animate-spin text-info" aria-hidden="true" />}
          <PanelTitle>{title}</PanelTitle>
        </div>
        <p className="mt-1.5 text-muted-foreground">
          {queued ? (
            <>
              {pending ? "The run starts" : "The run goes on"} when it is its turn. {SLOT_REASON[queued]}
            </>
          ) : pending ? (
            "It connects to its tools."
          ) : lastTool ? (
            <>
              Last called <code className="font-mono text-[13px] wrap-anywhere text-foreground">{exactToolLabel({ name: lastTool })}</code>
            </>
          ) : (
            "It hasn't called a tool yet."
          )}
        </p>
        <div className="mt-3.5">
          <StopAgent alertId={alert.id} started={!pending} onStopped={actions.onChanged} />
        </div>
      </Panel>
    )
  }

  if (standing === "no_rule" || standing === "rule_waiting") {
    return (
      <Panel>
        <PanelTitle>{standing === "no_rule" ? "No rule covers this alert, so nobody is on it" : "A rule covers this alert"}</PanelTitle>
        {standing === "rule_waiting" && <p className="mt-1.5">The agent takes over with Alertmanager's next notification. You can also start now.</p>}
        <div className="mt-3.5">
          <HandOver
            route={route}
            submitLabel="Hand to agent"
            pending={actions.handingOver}
            onSubmit={actions.handOver}
            extra={
              standing === "no_rule" && (
                <Button variant="outline" onClick={actions.createRule}>
                  Create a rule instead
                </Button>
              )
            }
          />
          <ErrorText error={actions.handOverError} />
        </div>
      </Panel>
    )
  }

  if (standing === "your_turn" && run) {
    return (
      <Panel>
        <PanelTitle>{run.outcome === "unreported" ? "The agent didn't say how it went" : "Left for you"}</PanelTitle>
        <div className="mt-1.5 max-w-[80ch]">
          {run.followUp ? (
            <SummaryMarkdown text={run.followUp} />
          ) : (
            <p>{run.outcome === "unreported" ? "It finished without a report, so check what it did." : "The agent couldn't solve this on its own. It didn't say what is left to do."}</p>
          )}
        </div>
        <Buttons>
          {rerunButton("Run the agent again")}
          <span className="text-[13px] text-muted-foreground">Once you have done it, the agent can check.</span>
        </Buttons>
        <ErrorText error={actions.handOverError} />
        {rerunWith}
      </Panel>
    )
  }

  if (standing === "stopped" && run?.outcome) {
    const limited = run.outcome === "limit_exceeded" || run.outcome === "timed_out"
    return (
      <Panel>
        <PanelTitle>{STOPPED_TITLES[run.outcome] ?? outcomeText(run.outcome)}</PanelTitle>
        <div className="mt-1.5 max-w-[80ch]">{run.summary ? <SummaryMarkdown text={capitalize(run.summary)} /> : <p>It isn't working on this alert anymore.</p>}</div>
        <Buttons>
          {rerunButton("Try again")}
          {limited && rule && (
            <Button variant="outline" onClick={() => onRaiseLimit(rule)}>
              Raise the rule's limit
            </Button>
          )}
        </Buttons>
        <ErrorText error={actions.handOverError} />
        {rerunWith}
      </Panel>
    )
  }

  if (standing === "done" && run?.outcome) {
    return (
      <Panel>
        <PanelTitle className={outcomeTextClass(run.outcome)}>{outcomeText(run.outcome)}</PanelTitle>
        <p className="mt-1.5">The alert is still firing. It moves to History when Alertmanager reports it resolved.</p>
        <Buttons>{rerunButton("Run again", "outline")}</Buttons>
        <ErrorText error={actions.handOverError} />
        {rerunWith}
      </Panel>
    )
  }

  if (run?.outcome) {
    return (
      <Panel>
        <PanelTitle className={outcomeTextClass(run.outcome)}>{outcomeText(run.outcome)}</PanelTitle>
        <div className="mt-1.5 max-w-[80ch]">
          {outcomeIs("retryable", run.outcome) && run.summary ? <SummaryMarkdown text={capitalize(run.summary)} /> : <p>Alertmanager has reported this alert resolved.</p>}
        </div>
      </Panel>
    )
  }

  return (
    <Panel>
      <PanelTitle>Resolved without the agent</PanelTitle>
      <p className="mt-1.5">{covered ? "This alert was never handed over. A rule covers it now." : "This alert was never handed over, and no rule covers it."}</p>
      {!covered && (
        <Buttons>
          <Button variant="outline" onClick={actions.createRule}>
            Create a rule
          </Button>
        </Buttons>
      )}
    </Panel>
  )
}
