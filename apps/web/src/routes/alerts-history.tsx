import type { AlertListItem } from "@hermano/shared"
import { useState } from "react"
import { useNavigate } from "react-router"
import { Pager } from "@/components/pager"
import { RuleDialog } from "@/components/rule-dialog"
import { StatusBadge } from "@/components/status-badge"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Skeleton } from "@/components/ui/skeleton"
import { formatExactTime, formatRelativeTime, truncate } from "@/lib/format"
import { usePage, useSearchTerm } from "@/lib/paging"
import { useAlerts } from "@/lib/queries"
import { severityTextClass } from "@/lib/severity"

type SeverityFilter = "all" | "critical" | "warning"

export function AlertsHistoryPage() {
  const [search, setSearch] = useState("")
  const [severity, setSeverity] = useState<SeverityFilter>("all")
  const [forwardAlert, setForwardAlert] = useState<AlertListItem | null>(null)

  const searchTerm = useSearchTerm(search)
  const [page, setPage] = usePage(severity, searchTerm)
  const isFiltered = severity !== "all" || searchTerm !== ""

  const { data, isPending, isPlaceholderData } = useAlerts({ status: "resolved", page, severity: severity === "all" ? undefined : severity, search: searchTerm })
  const rows = data?.data ?? []
  // An empty list says nothing about the filters that are still loading.
  const isLoading = isPending || (isPlaceholderData && rows.length === 0)
  const navigate = useNavigate()

  return (
    <div>
      <h1 className="mb-6 text-xl font-semibold">Alert History</h1>

      <div className="mb-4 flex flex-wrap items-center gap-3">
        <Input
          type="search"
          placeholder="Search by name or label…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className="max-w-xs"
        />
        <div className="flex items-center gap-1 rounded-lg bg-muted p-[3px]">
          {(["all", "critical", "warning"] as const).map((s) => (
            <button
              key={s}
              type="button"
              onClick={() => setSeverity(s)}
              className={`rounded-md px-3 py-1 text-sm font-medium capitalize transition-colors ${
                severity === s ? "bg-background shadow-sm" : "text-muted-foreground hover:text-foreground"
              }`}
            >
              {s}
            </button>
          ))}
        </div>
      </div>

      {isLoading && (
        <div className="flex flex-col gap-2">
          {Array.from({ length: 5 }).map((_, i) => (
            <Skeleton key={i} className="h-10" />
          ))}
        </div>
      )}

      {!isLoading && rows.length === 0 && (
        <p className="text-sm text-muted-foreground">{isFiltered ? "No resolved alerts match your filters." : "No resolved alerts yet."}</p>
      )}

      {rows.length > 0 && (
        <div className="overflow-x-auto rounded-xl border">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b bg-muted/50 text-left text-xs text-muted-foreground uppercase">
                <th className="px-3 py-2 font-medium">Alert</th>
                <th className="px-3 py-2 font-medium">Summary</th>
                <th className="px-3 py-2 font-medium">Fired</th>
                <th className="px-3 py-2 font-medium">Resolved</th>
                <th className="px-3 py-2 font-medium">Delegation</th>
                <th className="px-3 py-2 font-medium">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((alert) => (
                <tr
                  key={alert.id}
                  className="cursor-pointer border-b last:border-b-0 hover:bg-muted/40"
                  onClick={() => navigate(`/alerts/${alert.id}`)}
                >
                  <td className="px-3 py-2">
                    <div className="flex items-center gap-1.5">
                      <span className={`font-medium ${severityTextClass(alert.severity)}`}>{alert.alertName}</span>
                      {alert.episodeCount > 1 && (
                        <Badge variant="outline" title="This alert has recurred as a separate episode after previously resolving">
                          {alert.episodeCount}× recurring
                        </Badge>
                      )}
                    </div>
                    <div className="text-xs text-muted-foreground">{alert.timesFired}× fired</div>
                  </td>
                  <td className="max-w-xs px-3 py-2 text-muted-foreground">
                    {truncate(alert.annotations.summary ?? "", 80)}
                  </td>
                  <td className="px-3 py-2 whitespace-nowrap text-muted-foreground" title={formatExactTime(alert.startsAt)}>
                    {formatRelativeTime(alert.startsAt)}
                  </td>
                  <td className="px-3 py-2 whitespace-nowrap text-muted-foreground" title={formatExactTime(alert.resolvedAt)}>
                    {formatRelativeTime(alert.resolvedAt)}
                  </td>
                  <td className="px-3 py-2">
                    {alert.latestDelegation ? <StatusBadge state={alert.latestDelegation.state} outcome={alert.latestDelegation.outcome} waitingForSlot={alert.latestDelegation.waitingForSlot} /> : "—"}
                  </td>
                  <td className="px-3 py-2 text-right whitespace-nowrap" onClick={(e) => e.stopPropagation()}>
                    <Button type="button" variant="ghost" size="sm" onClick={() => setForwardAlert(alert)}>
                      Forward this kind →
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <Pager list={data} page={page} onPageChange={setPage} />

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
