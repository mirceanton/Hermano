import type { AlertDetail, Delegation } from "@hermano/shared"
import { Link } from "react-router"
import { DelegationStatusText } from "@/components/outcome-text"
import { Panel, PanelTitle } from "@/components/ui/panel"
import { agentNameOf, formatDuration, formatExactTime, formatRelativeTime, formatSpan } from "@/lib/format"

const ROW = "flex flex-wrap items-baseline gap-x-4 gap-y-0.5 border-t py-2 first:border-t-0 last:pb-0"
const LINK = "underline decoration-input underline-offset-[3px] hover:decoration-current"

/** The runs before the latest one, newest first. */
export function EarlierRuns({ runs }: { runs: Delegation[] }) {
  if (runs.length === 0) return null
  return (
    <Panel>
      <PanelTitle className="mb-1">Earlier runs</PanelTitle>
      <ul>
        {runs.map((run) => {
          const agent = agentNameOf(run.rule)
          const duration = formatDuration(run.delegatedAt, run.dispatchedAt, run.completedAt)
          return (
            <li key={run.id} className={ROW}>
              <span className="w-32">
                <DelegationStatusText state={run.state} outcome={run.outcome} waitingForSlot={run.waitingForSlot} />
              </span>
              <span className="min-w-0 flex-1 basis-48 text-muted-foreground wrap-anywhere">
                {run.rule.name === "manual" ? "Handed over by hand" : run.rule.name}
                {agent && `, ${agent}`}
                {duration && `, ${duration}`}
              </span>
              <span className="text-[13px] text-muted-foreground" title={formatExactTime(run.delegatedAt)}>
                {formatRelativeTime(run.delegatedAt)}
              </span>
              <Link to={`/delegations/${run.id}`} className={LINK}>
                Transcript
              </Link>
            </li>
          )
        })}
      </ul>
    </Panel>
  )
}

/** The other times that the same alert fired. */
export function EarlierEpisodes({ episodes }: { episodes: AlertDetail["relatedEpisodes"] }) {
  if (episodes.length === 0) return null
  return (
    <Panel>
      <PanelTitle className="mb-1">This alert before</PanelTitle>
      <ul>
        {episodes.map((episode) => (
          <li key={episode.id} className={ROW}>
            <Link to={`/alerts/${episode.id}`} title={formatExactTime(episode.startsAt)} className={LINK}>
              Started {formatRelativeTime(episode.startsAt)}
            </Link>
            <span className="min-w-0 flex-1 text-muted-foreground">
              <span title={formatExactTime(episode.resolvedAt)}>{episode.resolvedAt ? `lasted ${formatSpan(episode.resolvedAt - episode.startsAt)}` : "still firing"}</span>
              {episode.timesFired > 1 && `, fired ${episode.timesFired} times`}
            </span>
            {episode.latestDelegationState ? (
              <DelegationStatusText state={episode.latestDelegationState} outcome={episode.latestDelegationOutcome} waitingForSlot={episode.latestDelegationWaitingForSlot} />
            ) : (
              <span className="text-muted-foreground">Not handed over</span>
            )}
          </li>
        ))}
      </ul>
    </Panel>
  )
}

export function Timeline({ events }: { events: AlertDetail["timeline"] }) {
  if (events.length === 0) return null
  return (
    <Panel>
      <details>
        <summary className="text-[15px] font-semibold">Timeline</summary>
        <ol className="mt-2">
          {events.map((event, i) => (
            <li key={i} className="flex items-baseline justify-between gap-3 border-t py-1.5 first:border-t-0 last:pb-0">
              <span className="min-w-0 wrap-anywhere">{event.label}</span>
              <span className="shrink-0 text-[13px] text-muted-foreground" title={formatExactTime(event.at)}>
                {formatRelativeTime(event.at)}
              </span>
            </li>
          ))}
        </ol>
      </details>
    </Panel>
  )
}
