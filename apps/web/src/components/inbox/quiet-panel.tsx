import type { AlertListItem } from "@hermano/shared"
import { Link } from "react-router"
import { quietLine } from "@/components/inbox/progress"
import { Panel, PanelTitle } from "@/components/ui/panel"
import { alertTitle, formatExactTime, formatShortMs } from "@/lib/format"

/** Alerts that need nobody right now, each with one line on what is going on. */
export function QuietPanel({ title, alerts, now }: { title: string; alerts: AlertListItem[]; now: number }) {
  return (
    <Panel className="pb-1.5 only:col-span-full">
      <PanelTitle className="pb-2.5">
        {title} <span className="font-medium text-muted-foreground">{alerts.length}</span>
      </PanelTitle>
      <ul>
        {alerts.map((alert) => (
          <li key={alert.id} className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3.5 border-t py-2">
            <Link to={`/alerts/${alert.id}`} className="justify-self-start font-medium break-words underline-offset-[3px] hover:underline">
              {alertTitle(alert)}
            </Link>
            <span className="font-mono text-xs leading-5 text-muted-foreground" title={`Firing since ${formatExactTime(alert.startsAt)}`}>
              {formatShortMs(now - alert.startsAt)}
            </span>
            <p className="col-span-full text-[13px] break-words text-muted-foreground">{quietLine(alert)}</p>
          </li>
        ))}
      </ul>
    </Panel>
  )
}
