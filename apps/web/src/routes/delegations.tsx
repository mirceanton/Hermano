import { DELEGATION_OUTCOMES, type DelegationOutcome, type DelegationState } from "@hermano/shared"
import { useState } from "react"
import { Link, useSearchParams } from "react-router"
import { DelegationStatusText, outcomeText } from "@/components/outcome-text"
import { PageHeader } from "@/components/page-header"
import { Pager } from "@/components/pager"
import { Input } from "@/components/ui/input"
import { NativeSelect } from "@/components/ui/native-select"
import { Panel } from "@/components/ui/panel"
import { Skeleton } from "@/components/ui/skeleton"
import { agentNameOf, formatDuration, formatExactTime, formatRelativeTime } from "@/lib/format"
import { usePage, useSearchTerm } from "@/lib/paging"
import { useDelegations } from "@/lib/queries"

type StatusFilter = "all" | DelegationState | DelegationOutcome

const STATUS_FILTERS: Array<{ label: string; value: StatusFilter }> = [
  { label: "Any status", value: "all" },
  { label: "Queued or starting", value: "pending" },
  { label: "Running", value: "running" },
  { label: "Waits for you", value: "awaiting_input" },
  ...DELEGATION_OUTCOMES.map((outcome) => ({ label: outcomeText(outcome), value: outcome })),
]

function parseStatusFilter(value: string | null): StatusFilter {
  return STATUS_FILTERS.find((f) => f.value === value)?.value ?? "all"
}

const LINK = "font-medium underline decoration-input underline-offset-[3px] hover:decoration-current"
const HEAD = "px-4 py-2 text-left text-[13px] font-medium text-muted-foreground"
const CELL = "px-4 py-2 align-top"

export function DelegationsPage() {
  const [searchParams, setSearchParams] = useSearchParams()
  const status = parseStatusFilter(searchParams.get("status"))
  const setStatus = (value: StatusFilter) => setSearchParams(value === "all" ? {} : { status: value }, { replace: true })
  const [search, setSearch] = useState("")
  const searchTerm = useSearchTerm(search)
  const [page, setPage] = usePage(status, searchTerm)
  const isFiltered = status !== "all" || searchTerm !== ""

  const { data, error, isPending, isPlaceholderData } = useDelegations({ page, status: status === "all" ? undefined : status, search: searchTerm })
  const rows = data?.data ?? []
  // An empty list says nothing about the filters that are still loading.
  const isLoading = isPending || (isPlaceholderData && rows.length === 0)

  return (
    <div>
      <Link to="/usage" className={`${LINK} mb-3 inline-block`}>
        Back to usage
      </Link>
      <PageHeader title="Runs" description="Every time the agent was handed an alert, newest first." />

      <div className="mb-3 flex flex-wrap items-center gap-2.5">
        <Input type="search" aria-label="Search runs" placeholder="Search by alert or rule" value={search} onChange={(e) => setSearch(e.target.value)} className="max-w-xs max-md:max-w-none" />
        <NativeSelect aria-label="Status" value={status} onChange={(e) => setStatus(parseStatusFilter(e.target.value))} className="max-md:w-full">
          {STATUS_FILTERS.map((f) => (
            <option key={f.value} value={f.value}>
              {f.label}
            </option>
          ))}
        </NativeSelect>
      </div>

      {error && (
        <p role="alert" className="mb-3 text-destructive">
          {error.message}
        </p>
      )}

      {isLoading && (
        <div className="flex flex-col gap-2">
          {Array.from({ length: 5 }).map((_, i) => (
            <Skeleton key={i} className="h-10" />
          ))}
        </div>
      )}

      {!isLoading && !error && rows.length === 0 && <p className="text-muted-foreground">{isFiltered ? "No runs match." : "No runs yet."}</p>}

      {rows.length > 0 && (
        <Panel className="p-0">
          <table className="w-full">
            <thead>
              <tr className="border-b">
                <th scope="col" className={HEAD}>
                  Alert
                </th>
                <th scope="col" className={HEAD}>
                  Status
                </th>
                <th scope="col" className={`${HEAD} max-md:hidden`}>
                  Rule
                </th>
                <th scope="col" className={`${HEAD} max-lg:hidden`}>
                  Profile
                </th>
                <th scope="col" className={`${HEAD} max-sm:hidden`}>
                  Handed over
                </th>
                <th scope="col" className={`${HEAD} max-lg:hidden`}>
                  Duration
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((entry) => (
                <tr key={entry.id} className="border-b last:border-b-0">
                  <td className={CELL}>
                    <Link to={`/delegations/${entry.id}`} className={`${LINK} wrap-anywhere`}>
                      {entry.alertName}
                    </Link>
                    <div className="text-[13px] text-muted-foreground">
                      {entry.alertActive ? "Still firing" : "Resolved"}
                      <span className="sm:hidden">, {formatRelativeTime(entry.delegatedAt)}</span>
                    </div>
                  </td>
                  <td className={CELL}>
                    <DelegationStatusText state={entry.state} outcome={entry.outcome} waitingForSlot={entry.waitingForSlot} />
                  </td>
                  <td className={`${CELL} wrap-anywhere text-muted-foreground max-md:hidden`}>{entry.rule.name === "manual" ? "By hand" : entry.rule.name}</td>
                  <td className={`${CELL} wrap-anywhere text-muted-foreground max-lg:hidden`}>{agentNameOf(entry.rule) ?? "—"}</td>
                  <td className={`${CELL} whitespace-nowrap text-muted-foreground max-sm:hidden`} title={formatExactTime(entry.delegatedAt)}>
                    {formatRelativeTime(entry.delegatedAt)}
                  </td>
                  <td className={`${CELL} whitespace-nowrap text-muted-foreground max-lg:hidden`}>{formatDuration(entry.delegatedAt, entry.dispatchedAt, entry.completedAt) || "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Panel>
      )}

      <Pager list={data} page={page} onPageChange={setPage} />
    </div>
  )
}
