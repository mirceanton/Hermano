import { DELEGATION_OUTCOMES, type DelegationOutcome, type DelegationState } from "@hermano/shared"
import { useState } from "react"
import { Link, useSearchParams } from "react-router"
import { Pager } from "@/components/pager"
import { outcomeLabel, StatusBadge } from "@/components/status-badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Skeleton } from "@/components/ui/skeleton"
import { agentNameOf, formatExactTime, formatRelativeTime } from "@/lib/format"
import { usePage, useSearchTerm } from "@/lib/paging"
import { useDelegations } from "@/lib/queries"

type StatusFilter = "all" | DelegationState | DelegationOutcome

const STATUS_FILTERS: Array<{ label: string; value: StatusFilter }> = [
  { label: "All", value: "all" },
  { label: "Queued or starting", value: "pending" },
  { label: "Running", value: "running" },
  { label: "Awaiting input", value: "awaiting_input" },
  ...DELEGATION_OUTCOMES.map((outcome) => ({ label: outcomeLabel(outcome), value: outcome })),
]

function parseStatusFilter(value: string | null): StatusFilter {
  return STATUS_FILTERS.find((f) => f.value === value)?.value ?? "all"
}

export function DelegationsPage() {
  const [searchParams, setSearchParams] = useSearchParams()
  const status = parseStatusFilter(searchParams.get("status"))
  const setStatus = (value: StatusFilter) =>
    setSearchParams(value === "all" ? {} : { status: value }, { replace: true })
  const [search, setSearch] = useState("")
  const searchTerm = useSearchTerm(search)
  const [page, setPage] = usePage(status, searchTerm)
  const isFiltered = status !== "all" || searchTerm !== ""

  const { data, isPending, isPlaceholderData } = useDelegations({ page, status: status === "all" ? undefined : status, search: searchTerm })
  const rows = data?.data ?? []
  // An empty list says nothing about the filters that are still loading.
  const isLoading = isPending || (isPlaceholderData && rows.length === 0)

  return (
    <div>
      <h1 className="mb-6 text-xl font-semibold">Delegations</h1>

      <div className="mb-4 flex flex-wrap items-center gap-3">
        <Input
          type="search"
          placeholder="Search by alert or rule…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className="max-w-xs"
        />
        <div className="flex flex-wrap items-center gap-1 rounded-lg bg-muted p-[3px]">
          {STATUS_FILTERS.map((f) => (
            <button
              key={f.value}
              type="button"
              onClick={() => setStatus(f.value)}
              className={`rounded-md px-3 py-1 text-sm font-medium transition-colors ${
                status === f.value ? "bg-background shadow-sm" : "text-muted-foreground hover:text-foreground"
              }`}
            >
              {f.label}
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
        <p className="text-sm text-muted-foreground">{isFiltered ? "No delegations match your filters." : "No delegations yet."}</p>
      )}

      {rows.length > 0 && (
        <div className="overflow-x-auto rounded-xl border">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b bg-muted/50 text-left text-xs text-muted-foreground uppercase">
                <th className="px-3 py-2 font-medium">Alert</th>
                <th className="px-3 py-2 font-medium">Rule</th>
                <th className="px-3 py-2 font-medium">Status</th>
                <th className="px-3 py-2 font-medium">Delegated</th>
                <th className="px-3 py-2 font-medium"></th>
              </tr>
            </thead>
            <tbody>
              {rows.map((entry) => (
                <tr key={entry.id} className="border-b last:border-b-0">
                  <td className="px-3 py-2">
                    <div className="font-medium">{entry.alertName}</div>
                    <div className="text-xs text-muted-foreground">{entry.alertActive ? "active" : "resolved"}</div>
                  </td>
                  <td className="px-3 py-2 text-muted-foreground">
                    {entry.rule.name === "manual" ? "Manual" : entry.rule.name}
                    {agentNameOf(entry.rule) && <div className="text-xs">→ {agentNameOf(entry.rule)}</div>}
                  </td>
                  <td className="px-3 py-2">
                    <StatusBadge state={entry.state} outcome={entry.outcome} waitingForSlot={entry.waitingForSlot} />
                  </td>
                  <td className="px-3 py-2 whitespace-nowrap text-muted-foreground" title={formatExactTime(entry.delegatedAt)}>
                    {formatRelativeTime(entry.delegatedAt)}
                  </td>
                  <td className="px-3 py-2 text-right whitespace-nowrap">
                    <Button variant="ghost" size="sm" nativeButton={false} render={<Link to={`/delegations/${entry.id}`} />}>
                      View
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <Pager list={data} page={page} onPageChange={setPage} />
    </div>
  )
}
