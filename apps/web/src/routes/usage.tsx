import { DELEGATION_OUTCOMES, outcomeIs, type DelegationOutcome, type OverviewStats, type RunUsage } from "@hermano/shared"
import type { ReactNode } from "react"
import { Link } from "react-router"
import { PageHeader } from "@/components/page-header"
import { buttonVariants } from "@/components/ui/button"
import { Panel, PanelTitle } from "@/components/ui/panel"
import { Skeleton } from "@/components/ui/skeleton"
import { tokenCount, UsageByRule } from "@/components/usage-by-rule"
import { formatMs, formatSpan } from "@/lib/format"
import { useOverview } from "@/lib/queries"
import { cn } from "@/lib/utils"

const OUTCOME_LABEL: Record<DelegationOutcome, string> = {
  resolved: "Resolved",
  mitigated: "Mitigated",
  no_action_needed: "Nothing to do",
  needs_human: "Left to you",
  failed: "Failed",
  timed_out: "Timed out",
  limit_exceeded: "Limit reached",
  cancelled: "Stopped",
  dispatch_failed: "Couldn't start",
  unreported: "No report",
}

/** The longest bar leaves room for its count. */
const LONGEST_BAR_PERCENT = 85

function OutcomeBars({ counts }: { counts: OverviewStats["outcomeCounts"] }) {
  const outcomes = DELEGATION_OUTCOMES.filter((outcome) => counts[outcome] > 0)
  const highest = Math.max(...outcomes.map((outcome) => counts[outcome]))
  return (
    <Panel>
      <PanelTitle>How runs ended</PanelTitle>
      <ul className="mt-2">
        {outcomes.map((outcome) => (
          <li key={outcome}>
            <Link
              to={`/delegations?status=${outcome}`}
              className="group grid min-h-7.5 grid-cols-[100px_minmax(0,1fr)] items-center gap-3.5 max-md:min-h-10 sm:grid-cols-[150px_minmax(0,1fr)]"
            >
              <span className="underline-offset-[3px] group-hover:underline">{OUTCOME_LABEL[outcome]}</span>
              <span className="flex items-center gap-2.5">
                <span
                  className={cn("h-4 min-w-1 rounded-sm", outcomeIs("successful", outcome) ? "bg-success-fill" : "bg-input")}
                  style={{ width: `${(counts[outcome] / highest) * LONGEST_BAR_PERCENT}%` }}
                />
                {counts[outcome].toLocaleString("en-US")}
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </Panel>
  )
}

function Total({ label, value, children }: { label: string; value: string; children?: ReactNode }) {
  return (
    <div>
      <dt className="text-[13px] text-muted-foreground">{label}</dt>
      <dd>
        <span className="text-base font-semibold">{value}</span>
        {children && <span className="block text-[13px] text-muted-foreground">{children}</span>}
      </dd>
    </div>
  )
}

function Totals({ usage }: { usage: RunUsage }) {
  const { tokensIncomplete, avgRunTimeMs } = usage
  return (
    <Panel aria-label="Totals">
      <dl className="grid grid-cols-2 gap-x-6 gap-y-3 lg:grid-cols-4">
        <Total label="Runs" value={usage.runs.toLocaleString("en-US")} />
        <Total label="Run time" value={avgRunTimeMs == null ? "—" : formatSpan(usage.totalRunTimeMs)}>
          {avgRunTimeMs != null && `${formatMs(avgRunTimeMs)} per run`}
        </Total>
        <Total label="Tokens" value={tokenCount(usage.totalTokens, tokensIncomplete)}>
          {usage.totalTokens != null && `${tokenCount(usage.inputTokens, tokensIncomplete)} input, ${tokenCount(usage.outputTokens, tokensIncomplete)} output`}
        </Total>
        <Total label="Tokens per run" value={tokenCount(usage.avgTokensPerRun, usage.avgTokensIncomplete)} />
      </dl>
    </Panel>
  )
}

function UsageContent({ stats }: { stats: OverviewStats }) {
  const { outcomeCounts, usage } = stats
  const sum = (outcomes: DelegationOutcome[]) => outcomes.reduce((total, outcome) => total + outcomeCounts[outcome], 0)
  const finished = sum(DELEGATION_OUTCOMES)
  const successful = sum(DELEGATION_OUTCOMES.filter((outcome) => outcomeIs("successful", outcome)))
  const isIncomplete = [usage.total, ...usage.byRule].some((entry) => entry.tokensIncomplete || entry.avgTokensIncomplete)

  return (
    <>
      <PageHeader
        title={finished > 0 ? `${successful} of ${finished} finished ${finished === 1 ? "run" : "runs"} ended well` : "Usage"}
        description={
          <>
            {finished > 0 ? "That is resolved, mitigated or nothing to do, over all time." : "No run has finished yet."} {stats.openAlerts}{" "}
            {stats.openAlerts === 1 ? "alert is" : "alerts are"} firing now, and {stats.totalResolved} {stats.totalResolved === 1 ? "has" : "have"} resolved in total.
          </>
        }
      />
      <div className="flex flex-col gap-3">
        {finished > 0 && <OutcomeBars counts={outcomeCounts} />}
        <Totals usage={usage.total} />
      </div>
      <section className="mt-7">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-x-4">
          <PanelTitle>Cost by rule</PanelTitle>
          <Link to="/delegations" className={buttonVariants({ variant: "link", size: "inline" })}>
            All runs
          </Link>
        </div>
        {usage.byRule.length > 0 ? <UsageByRule usage={usage} /> : <p className="text-muted-foreground">Nothing has run yet.</p>}
        <p className="mt-2 text-[13px] text-muted-foreground">
          Run time leaves out waiting for you or for a free slot. Averages cover finished runs.
          {isIncomplete && " ≥ marks counts that are too low, because the LLM gateway didn't report the usage of every run."}
        </p>
      </section>
    </>
  )
}

export function UsagePage() {
  const { data: stats, error } = useOverview()
  if (stats) return <UsageContent stats={stats} />
  return (
    <>
      <PageHeader title="Usage" />
      {error ? (
        <p role="alert" className="text-critical">
          Couldn't load the usage: {error.message}
        </p>
      ) : (
        <div className="flex flex-col gap-3">
          <Skeleton className="h-64" />
          <Skeleton className="h-20" />
          <Skeleton className="h-64" />
        </div>
      )}
    </>
  )
}
