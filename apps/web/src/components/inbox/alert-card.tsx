import { escapeDeceptiveProse, type AlertListItem, type DelegationOutcome, type DelegationRule, type LatestDelegationSummary } from "@hermano/shared"
import { LoaderCircle } from "lucide-react"
import { useId, useRef, useState, type ReactNode } from "react"
import { Link } from "react-router"
import { Decision } from "@/components/decision"
import { Clamp } from "@/components/inbox/clamp"
import { runProgress } from "@/components/inbox/progress"
import { outcomeText, outcomeTextClass } from "@/components/outcome-text"
import { SeverityIcon } from "@/components/severity-icon"
import { SummaryMarkdown } from "@/components/summary-markdown"
import { exactToolLabel } from "@/components/tool-call-box"
import { Button, buttonVariants } from "@/components/ui/button"
import { alertTitle, formatExactTime, formatShortMs } from "@/lib/format"
import type { AlertStanding } from "@/lib/inbox"
import { useAlert, useDelegateAlert } from "@/lib/queries"
import { severityName, severityTextClass } from "@/lib/severity"
import { cn } from "@/lib/utils"

/** Where an alert with a card stands. `cleared` is one that no longer fires, whose card stays because the person acted on it. */
export type CardStanding = AlertStanding | "cleared"

const HOUR = 60 * 60_000

const STOPPED: Partial<Record<DelegationOutcome, string>> = {
  failed: "The run failed.",
  timed_out: "The run was stopped because its time was up.",
  limit_exceeded: "The agent stopped before it was done.",
  cancelled: "The run was cancelled.",
  dispatch_failed: "The agent couldn't be started.",
}

/** The stored summaries that say no more than STOPPED does. */
const SAYS_NOTHING_NEW = new Set(["cancelled by user"])

function capitalized(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1)
}

function Buttons({ children, details }: { children?: ReactNode; details: ReactNode }) {
  return (
    <div className="mt-auto flex flex-wrap items-center gap-2 pt-1">
      {children}
      <div className="ml-auto">{details}</div>
    </div>
  )
}

/** What the agent asks for and why, above the exact calls and questions. */
function Asking({ input, now }: { input: NonNullable<LatestDelegationSummary["pendingInput"]>; now: number }) {
  const tools = input.requests.flatMap((request) => (request.type === "approval_request" ? request.tools : []))
  const explanation = input.explanation?.trim()
  return (
    <>
      {(tools.length > 0 || explanation) && (
        <Clamp>
          <p className="whitespace-pre-wrap">
            {tools.length > 0 && <b className="font-semibold">The agent wants to run {tools.length === 1 ? exactToolLabel(tools[0]!) : `${tools.length} tools`}. </b>}
            {explanation && <>It says: “{escapeDeceptiveProse(explanation)}”</>}
          </p>
        </Clamp>
      )}
      {input.answerBy - now < HOUR && (
        <p className="text-warning">It waits until {new Date(input.answerBy).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}, then the run ends.</p>
      )}
    </>
  )
}

/** The agent's text for the person. Markdown that has to start a line, such as a list, gets one of its own. */
function YourStep({ followUp }: { followUp: string }) {
  const startsBlock = /^\s*(?:[-*+#>]+\s|\d+[.)]\s|```)/.test(followUp)
  return (
    <Clamp>
      <SummaryMarkdown text={`**Your step:**${startsBlock ? "\n\n" : " "}${followUp.trim()}`} />
    </Clamp>
  )
}

interface AlertCardProps {
  alert: AlertListItem
  standing: CardStanding
  now: number
  /** The rule that caused the latest run, if it still exists. */
  rule: DelegationRule | undefined
  /** The person does something on the card, so it must not go away by itself. */
  onTouch: () => void
  onDismiss: () => void
  onRaiseLimit: (rule: DelegationRule) => void
}

export function AlertCard({ alert: listed, standing, now, rule, onTouch, onDismiss, onRaiseLimit }: AlertCardProps) {
  const cleared = standing === "cleared"
  // The list only has firing alerts, so one that has cleared is followed on its own.
  const followed = useAlert(cleared ? listed.id : NaN).data
  const alert = followed ?? listed
  const latest = alert.latestDelegation
  const again = useDelegateAlert(alert.id)
  const [refused, setRefused] = useState<string | null>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const headingId = useId()
  if (!latest) return null

  const title = alertTitle(alert)
  // Until the list has the run that was just started, it still has the one before.
  const starting = again.isPending || (again.isSuccess && latest.id < (again.data.latestDelegation?.id ?? 0))
  // What the card had when the person acted on it is out of date by now.
  const outdated = cleared && !followed
  const working = !outdated && latest.state !== "finished" && latest.state !== "awaiting_input"
  const over = !outdated && latest.state === "finished" && (cleared || standing === "done")

  function answered() {
    setRefused(null)
    heading.current?.focus()
  }

  function tryAgain() {
    setRefused(null)
    again.mutateAsync({}).then(
      () => heading.current?.focus(),
      () => {},
    )
  }

  const details = (
    <Link to={`/alerts/${alert.id}`} aria-label={`Details: ${title}`} className={buttonVariants({ variant: "link", size: "inline" })}>
      Details
    </Link>
  )
  const dismiss = (
    <Button
      variant="outline"
      aria-label={`Dismiss: ${title}`}
      onClick={(e) => {
        // For the card, any other click is a reason to stay.
        e.stopPropagation()
        onDismiss()
      }}
    >
      Dismiss
    </Button>
  )
  const againError = again.isError && (
    <p role="alert" className="break-words text-critical">
      {again.error.message}
    </p>
  )

  let body: ReactNode
  if (outdated) {
    body = (
      <>
        <p>The alert has cleared.</p>
        <Buttons details={details}>{dismiss}</Buttons>
      </>
    )
  } else if (latest.pendingInput) {
    body = (
      <>
        <Asking input={latest.pendingInput} now={now} />
        <Decision delegationId={latest.id} requests={latest.pendingInput.requests} onAnswered={answered} onFailed={(error) => setRefused(error.message)} extra={details} />
      </>
    )
  } else if (latest.state !== "finished") {
    body = (
      <>
        {refused && <p className="break-words text-warning">Your answer wasn't used: {refused}</p>}
        <p>The agent carries on. You can carry on with something else.</p>
        <p className="break-words text-muted-foreground">{runProgress(latest)}</p>
        <Buttons details={details} />
      </>
    )
  } else if (over) {
    body = (
      <>
        {refused && <p className="break-words text-warning">Your answer wasn't used: {refused}</p>}
        <p>{cleared ? "The alert has cleared." : "The alert is still firing. It clears once Alertmanager sees the change."}</p>
        {latest.summary && (
          <Clamp>
            <SummaryMarkdown text={capitalized(latest.summary)} />
          </Clamp>
        )}
        {latest.followUp && <YourStep followUp={latest.followUp} />}
        <Buttons details={details}>{dismiss}</Buttons>
      </>
    )
  } else {
    const { outcome, summary, followUp } = latest
    const reason = outcome === "unreported" ? "The agent ended without saying how it went." : outcome && STOPPED[outcome]
    const canRaise = (outcome === "limit_exceeded" || outcome === "timed_out") && rule
    body = (
      <>
        {reason && <p className="font-semibold">{reason}</p>}
        {summary && !SAYS_NOTHING_NEW.has(summary) && (
          <Clamp>
            <SummaryMarkdown text={capitalized(summary)} />
          </Clamp>
        )}
        {followUp && <YourStep followUp={followUp} />}
        {againError}
        <Buttons details={details}>
          <Button disabled={starting} onClick={tryAgain}>
            {outcome === "needs_human" ? "Done, check again" : "Try again"}
          </Button>
          {canRaise && (
            <Button variant="outline" onClick={() => onRaiseLimit(rule)}>
              Raise the limit
            </Button>
          )}
        </Buttons>
      </>
    )
  }

  return (
    <article
      aria-labelledby={headingId}
      className="flex min-w-0 flex-col rounded-xl border bg-card only:col-span-full"
      // Not in the capture phase: rendering before the event reaches a radio button would undo the pick.
      onClick={onTouch}
      onChange={onTouch}
    >
      <div className="flex items-center gap-2 border-b px-3.5 py-2 text-[13px] font-medium">
        {working ? (
          <>
            <LoaderCircle aria-hidden="true" className="size-3.5 shrink-0 animate-spin text-info" />
            <span className="text-info">The agent is on it</span>
          </>
        ) : over && latest.outcome ? (
          <span className={outcomeTextClass(latest.outcome)}>{outcomeText(latest.outcome)}</span>
        ) : (
          <>
            <span aria-hidden="true" className="contents">
              <SeverityIcon severity={alert.severity} />
            </span>
            <span className={cn("min-w-0 truncate", severityTextClass(alert.severity))} title={alert.alertName}>
              {severityName(alert.severity)}: {alert.alertName}
            </span>
          </>
        )}
        <span className="ml-auto shrink-0 font-mono text-xs font-normal text-muted-foreground" title={`Firing since ${formatExactTime(alert.startsAt)}`}>
          {formatShortMs((alert.resolvedAt ?? now) - alert.startsAt)}
        </span>
      </div>
      <div className="flex flex-1 flex-col gap-2.5 px-3.5 py-3">
        <h2 ref={heading} id={headingId} tabIndex={-1} className="text-[15px] leading-snug font-semibold break-words">
          {title}
        </h2>
        {body}
      </div>
    </article>
  )
}
