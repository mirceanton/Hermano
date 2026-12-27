import { useState } from "react"
import { Link } from "react-router"
import { Button } from "@/components/ui/button"
import { Panel, PanelTitle } from "@/components/ui/panel"
import { alertTitle, formatExactTime, formatShortMs } from "@/lib/format"
import type { InboxAlert } from "@/lib/inbox"
import { severityLevel } from "@/lib/severity"
import { cn } from "@/lib/utils"

const SPAN_MS = 60 * 60_000
const FEW = 12

const KINDS = {
  critical: { name: "Critical", fill: "bg-critical-fill" },
  warning: { name: "Warning", fill: "bg-warning-fill" },
  other: { name: "Other severity", fill: "bg-input" },
  agent: { name: "With the agent", fill: "bg-info-fill" },
  done: { name: "Done", fill: "bg-success-fill" },
} as const

function kindOf({ alert, standing }: InboxAlert): keyof typeof KINDS {
  if (standing === "done") return "done"
  return standing === "working" || standing === "rule_waiting" ? "agent" : severityLevel(alert.severity)
}

/** Every firing alert as a bar from when it began to now, longest first. */
export function FiringChart({ alerts, now }: { alerts: InboxAlert[]; now: number }) {
  const [all, setAll] = useState(false)
  const rows = alerts.toSorted((a, b) => a.alert.startsAt - b.alert.startsAt)
  const kinds = new Set(rows.map(kindOf))
  return (
    <Panel>
      <div className="mb-2 flex flex-wrap justify-between gap-x-4 gap-y-1">
        <PanelTitle>Firing over the last hour</PanelTitle>
        <ul aria-hidden="true" className="flex flex-wrap gap-x-3.5 gap-y-0.5 text-[13px] text-muted-foreground">
          {Object.entries(KINDS).map(
            ([kind, { name, fill }]) =>
              kinds.has(kind as keyof typeof KINDS) && (
                <li key={kind} className="flex items-center gap-1.5">
                  <span className={cn("size-[9px] rounded-[2px]", fill)} />
                  {name}
                </li>
              ),
          )}
        </ul>
      </div>
      <ul>
        {(all ? rows : rows.slice(0, FEW)).map((entry) => {
          const { alert } = entry
          const { name, fill } = KINDS[kindOf(entry)]
          const length = now - alert.startsAt
          return (
            <li key={alert.id}>
              <Link
                to={`/alerts/${alert.id}`}
                title={`Firing since ${formatExactTime(alert.startsAt)}`}
                className="group grid min-h-[27px] grid-cols-[minmax(0,1fr)_34px] items-center gap-x-2.5 gap-y-1 text-[13px] max-md:min-h-11 max-md:content-center md:grid-cols-[minmax(0,330px)_minmax(0,1fr)_40px] md:gap-x-3.5"
              >
                <span className="truncate underline-offset-[3px] group-hover:underline">{alertTitle(alert)}</span>
                <span className="sr-only">, {name}, firing for </span>
                <span className="text-right font-mono text-xs text-muted-foreground md:order-last">{formatShortMs(length)}</span>
                <span aria-hidden="true" className="relative h-2 rounded-[2px] bg-well max-md:col-span-full md:h-3">
                  <span className="absolute inset-y-0 left-1/2 w-px bg-border" />
                  <span className={cn("absolute inset-y-0 right-0 min-w-0.5 rounded-[2px]", fill)} style={{ width: `${Math.min(1, Math.max(0, length / SPAN_MS)) * 100}%` }} />
                </span>
              </Link>
            </li>
          )
        })}
      </ul>
      <div aria-hidden="true" className="mt-1 flex justify-between font-mono text-xs text-muted-foreground md:mr-[54px] md:ml-[344px]">
        <span>1h ago</span>
        <span>30m</span>
        <span>now</span>
      </div>
      {rows.length > FEW && (
        <Button variant="link" size="inline" className="mt-2" aria-expanded={all} onClick={() => setAll(!all)}>
          {all ? `Show the longest ${FEW}` : `Show all ${rows.length}`}
        </Button>
      )}
    </Panel>
  )
}
