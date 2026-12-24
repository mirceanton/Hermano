import type { AlertListItem, DelegationOutcome, RunUsage } from "@hermano/shared"
import { useState } from "react"
import { Link, useNavigate } from "react-router"
import { RuleDialog } from "@/components/rule-dialog"
import { isRetryableOutcome, StatusBadge } from "@/components/status-badge"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { UsageByRule } from "@/components/usage-by-rule"
import { formatMs, formatRelativeTime, formatTokenCount, truncate } from "@/lib/format"
import { useAlerts, useDelegateAlert, useOverview } from "@/lib/queries"
import { severityTextClass } from "@/lib/severity"

function StatTile({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="flex-1 min-w-[130px] border-r border-border py-3 px-4 last:border-r-0">
      <div className="font-heading text-2xl font-extrabold">{value}</div>
      <div className="mt-0.5 text-[10.5px] tracking-wide text-muted-foreground uppercase">{label}</div>
    </div>
  )
}

const OUTCOME_TILES: Array<{ outcome: DelegationOutcome; label: string }> = [
  { outcome: "resolved", label: "Resolved" },
  { outcome: "mitigated", label: "Mitigated" },
  { outcome: "no_action_needed", label: "No Action Needed" },
  { outcome: "needs_human", label: "Needs Human" },
  { outcome: "failed", label: "Failed" },
  { outcome: "timed_out", label: "Timed Out" },
  { outcome: "limit_exceeded", label: "Limit Exceeded" },
  { outcome: "cancelled", label: "Cancelled" },
  { outcome: "dispatch_failed", label: "Dispatch Failed" },
  { outcome: "unreported", label: "Unreported" },
]

function UsageTiles({ usage }: { usage: RunUsage }) {
  const { totalTokens, avgTokensPerRun, tokensIncomplete, avgTokensIncomplete, avgRunTimeMs } = usage
  return (
    <>
      <div className="mb-6 flex flex-wrap rounded-xl border">
        <StatTile label="Runs" value={usage.runs} />
        <StatTile label="Total Run Time" value={avgRunTimeMs == null ? "—" : formatMs(usage.totalRunTimeMs)} />
        <StatTile label="Avg Run Time" value={avgRunTimeMs == null ? "—" : formatMs(avgRunTimeMs)} />
      </div>
      <div className="mb-6 flex flex-wrap rounded-xl border">
        <StatTile label="Total Tokens" value={formatTokenCount(totalTokens, tokensIncomplete)} />
        <StatTile label="Input Tokens" value={formatTokenCount(usage.inputTokens, tokensIncomplete)} />
        <StatTile label="Output Tokens" value={formatTokenCount(usage.outputTokens, tokensIncomplete)} />
        <StatTile label="Avg Tokens / Run" value={formatTokenCount(avgTokensPerRun, avgTokensIncomplete)} />
      </div>
    </>
  )
}

function AwaitingInputPanel({ count }: { count: number }) {
  if (count === 0) return null

  return (
    <Link
      to="/delegations?status=awaiting_input"
      className="mb-6 flex flex-col items-center gap-1.5 rounded-xl border border-amber-500/50 bg-amber-500/10 p-4 text-center transition-colors hover:border-amber-500"
    >
      <div className="text-[11px] font-bold tracking-wide text-amber-700 uppercase dark:text-amber-400">
        Awaiting your input
      </div>
      <div className="font-heading text-3xl font-extrabold">{count}</div>
      <div className="text-sm text-muted-foreground">delegation(s) waiting for a reply — view them →</div>
    </Link>
  )
}

function NeedsAttentionPanel({ undelegated, failed }: { undelegated: number; failed: number }) {
  if (!undelegated && !failed) {
    return (
      <div className="mb-6 rounded-xl border p-4 text-sm text-muted-foreground">
        All clear — nothing needs attention right now.
      </div>
    )
  }

  return (
    <div className="mb-6 flex flex-wrap rounded-xl border">
      {undelegated > 0 && (
        <div className="flex min-w-[240px] flex-1 flex-col items-center gap-1.5 p-4 text-center">
          <div className="text-[11px] font-bold tracking-wide text-red-600 uppercase dark:text-red-400">
            ▲ Needs attention
          </div>
          <div className="font-heading text-3xl font-extrabold">{undelegated}</div>
          <div className="text-sm text-muted-foreground">active alert(s) not yet delegated</div>
        </div>
      )}
      {failed > 0 && (
        <div className="flex min-w-[240px] flex-1 flex-col items-center gap-1.5 border-t p-4 text-center sm:border-t-0 sm:border-l">
          <div className="text-[11px] font-bold tracking-wide text-red-600 uppercase dark:text-red-400">
            ▲ Needs attention
          </div>
          <div className="font-heading text-3xl font-extrabold">{failed}</div>
          <div className="text-sm text-muted-foreground">failed or timed-out delegation(s)</div>
        </div>
      )}
    </div>
  )
}

function AlertCard({ alert, onForwardKind }: { alert: AlertListItem; onForwardKind: (alert: AlertListItem) => void }) {
  const navigate = useNavigate()
  const delegateNow = useDelegateAlert(alert.id)
  const latest = alert.latestDelegation

  return (
    <div
      className="flex cursor-pointer flex-col gap-2.5 rounded-xl border p-3 transition-colors hover:border-foreground/20"
      onClick={() => navigate(`/alerts/${alert.id}`)}
    >
      <div className="flex items-start justify-between gap-2">
        <div className={`truncate font-heading text-base font-extrabold ${severityTextClass(alert.severity)}`}>
          {alert.alertName}
        </div>
        {latest && <StatusBadge state={latest.state} outcome={latest.outcome} waitingForSlot={latest.waitingForSlot} />}
      </div>

      <div className="flex gap-3 text-[11px] text-muted-foreground">
        <span>{alert.timesFired}× fired</span>
        <span>
          first {formatRelativeTime(alert.firstFiredAt)} · last {formatRelativeTime(alert.lastFiredAt)}
        </span>
      </div>

      <p className="m-0 line-clamp-2 min-h-[36px] text-[13px] leading-[18px] text-foreground/85">
        {truncate(alert.annotations.summary ?? "", 140)}
      </p>

      <div className="flex min-h-[34px] flex-wrap items-center justify-between gap-2" onClick={(e) => e.stopPropagation()}>
        <Button type="button" variant="ghost" size="sm" onClick={() => onForwardKind(alert)}>
          Forward this kind →
        </Button>
        {!latest && (
          <Button type="button" size="sm" disabled={delegateNow.isPending} onClick={() => delegateNow.mutate()}>
            Delegate now
          </Button>
        )}
        {isRetryableOutcome(latest?.outcome) && (
          <Button type="button" size="sm" disabled={delegateNow.isPending} onClick={() => delegateNow.mutate()}>
            Retry
          </Button>
        )}
      </div>
      {delegateNow.isError && (
        <p role="alert" className="text-sm text-destructive">
          {delegateNow.error.message}
        </p>
      )}
    </div>
  )
}

export function OverviewPage() {
  const { data: stats } = useOverview()
  const { data: active, isPending } = useAlerts({ status: "firing" })
  const [forwardAlert, setForwardAlert] = useState<AlertListItem | null>(null)

  const alerts = active?.data ?? []

  return (
    <div>
      {stats && <AwaitingInputPanel count={stats.awaitingInput} />}
      {stats && <NeedsAttentionPanel undelegated={stats.undelegatedActive} failed={stats.failedActive} />}

      {stats && (
        <div className="mb-6 flex flex-wrap rounded-xl border">
          <StatTile label="Open Alerts" value={stats.openAlerts} />
          <StatTile label="Resolved" value={stats.totalResolved} />
          <StatTile
            label="Active Rules"
            value={
              <>
                {stats.activeRules}
                <span className="text-base font-normal text-muted-foreground">/{stats.totalRules}</span>
              </>
            }
          />
        </div>
      )}

      {stats && (
        <div className="mb-6 flex flex-wrap rounded-xl border">
          <StatTile
            label="Success Rate"
            value={stats.successRate === null ? "—" : `${Math.round(stats.successRate * 100)}%`}
          />
          {OUTCOME_TILES.map(({ outcome, label }) => (
            <StatTile key={outcome} label={label} value={stats.outcomeCounts[outcome]} />
          ))}
        </div>
      )}

      {stats && <UsageTiles usage={stats.usage.total} />}

      <div className="mt-8 mb-4 flex items-center gap-2.5">
        <h2 className="m-0 text-lg font-semibold">Active Alerts</h2>
        <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">{alerts.length}</span>
      </div>

      {isPending && (
        <div className="grid grid-cols-[repeat(auto-fill,minmax(300px,1fr))] gap-4">
          {Array.from({ length: 3 }).map((_, i) => (
            <Skeleton key={i} className="h-36 rounded-xl" />
          ))}
        </div>
      )}

      {!isPending && alerts.length === 0 && <p className="text-sm text-muted-foreground">No alerts currently firing.</p>}

      {alerts.length > 0 && (
        <div className="grid grid-cols-[repeat(auto-fill,minmax(300px,1fr))] gap-4">
          {alerts.map((alert) => (
            <AlertCard key={alert.id} alert={alert} onForwardKind={setForwardAlert} />
          ))}
        </div>
      )}

      {stats && stats.usage.byRule.length > 0 && (
        <>
          <h2 className="mt-8 mb-4 text-lg font-semibold">Usage by Rule</h2>
          <UsageByRule rules={stats.usage.byRule} />
          <p className="mt-2 text-xs text-muted-foreground">
            All time. Run time leaves out waiting for input or for a free slot; averages cover finished runs.
            {stats.usage.total.tokensIncomplete && " ≥ marks counts where some usage is unknown."}
          </p>
        </>
      )}

      {forwardAlert && (
        <RuleDialog
          key={forwardAlert.id}
          open
          onOpenChange={(open) => !open && setForwardAlert(null)}
          initial={{ name: `forward ${forwardAlert.alertName}`, matchers: { alertname: forwardAlert.alertName } }}
        />
      )}
    </div>
  )
}
