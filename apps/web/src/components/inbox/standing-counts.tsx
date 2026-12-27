import type { AlertStanding, InboxAlert } from "@/lib/inbox"
import { cn } from "@/lib/utils"

const COUNTS: ReadonlyArray<{ name: string; standings: readonly AlertStanding[]; className: string }> = [
  { name: "Agent needs you", standings: ["decide", "your_turn", "stopped"], className: "text-critical" },
  { name: "No rule", standings: ["no_rule"], className: "text-warning" },
  { name: "With the agent", standings: ["working", "rule_waiting"], className: "text-info" },
  { name: "Done, still firing", standings: ["done"], className: "text-success" },
]

/** How many firing alerts stand where. */
export function StandingCounts({ alerts }: { alerts: InboxAlert[] }) {
  return (
    <dl className="grid grid-cols-4 divide-x rounded-xl border bg-card">
      {COUNTS.map(({ name, standings, className }) => {
        const count = alerts.filter(({ standing }) => standings.includes(standing)).length
        return (
          <div key={name} className="flex min-w-0 flex-col-reverse justify-end px-2.5 py-2 md:px-3.5">
            <dt className="text-[13px] leading-snug text-muted-foreground">{name}</dt>
            <dd className={cn("font-mono text-xl leading-snug font-medium md:text-[22px]", count > 0 ? className : "text-muted-foreground")}>{count}</dd>
          </div>
        )
      })}
    </dl>
  )
}
