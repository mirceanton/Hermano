import type { AlertHandling, AlertHistorySort, AlertListItem } from "@hermano/shared"
import { useEffect, useState, type ReactNode } from "react"
import { Link, useLocation, useSearchParams } from "react-router"
import { FilterChips } from "@/components/filter-chips"
import { DelegationStatusText } from "@/components/outcome-text"
import { PageHeader } from "@/components/page-header"
import { Pager } from "@/components/pager"
import { SeverityIcon } from "@/components/severity-icon"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { NativeSelect } from "@/components/ui/native-select"
import { Panel } from "@/components/ui/panel"
import { SkeletonRows } from "@/components/ui/skeleton"
import { Cell, ColumnHeader, RowHeader, Table } from "@/components/ui/table"
import { alertTitle, formatExactTime, formatRelativeTime, formatSpan } from "@/lib/format"
import { useAlertHistory } from "@/lib/queries"

const SEARCH_DELAY_MS = 300

type Order = "asc" | "desc"

/** The order a column is sorted in first: what is worth seeing on top. */
const FIRST_ORDER: Record<AlertHistorySort, Order> = { alert: "asc", outcome: "asc", resolved: "desc", lasted: "desc" }

const HANDLINGS: ReadonlyArray<{ value: AlertHandling; label: string }> = [
  { value: "agent", label: "Handled by agent" },
  { value: "unsolved", label: "Not solved by agent" },
  { value: "not_delegated", label: "Not handed over" },
]

interface HistoryView {
  search: string
  severity: string
  handling: AlertHandling | "all"
  sort: AlertHistorySort
  order: Order
  page: number
}

const DEFAULT_VIEW: HistoryView = { search: "", severity: "", handling: "all", sort: "resolved", order: "desc", page: 1 }

function parseView(params: URLSearchParams): HistoryView {
  const sort = params.get("sort")
  const order = params.get("order")
  const page = Number(params.get("page"))
  return {
    search: params.get("search") ?? "",
    severity: params.get("severity") ?? "",
    handling: HANDLINGS.find(({ value }) => value === params.get("handling"))?.value ?? "all",
    sort: sort && Object.hasOwn(FIRST_ORDER, sort) ? (sort as AlertHistorySort) : DEFAULT_VIEW.sort,
    order: order === "asc" || order === "desc" ? order : DEFAULT_VIEW.order,
    page: Number.isSafeInteger(page) && page > 0 ? page : 1,
  }
}

/** The view as a query, without what is as usual anyway. */
function viewQuery(view: HistoryView): Record<string, string> {
  const changed = Object.entries(view).filter(([key, value]) => value !== DEFAULT_VIEW[key as keyof HistoryView])
  return Object.fromEntries(changed.map(([key, value]) => [key, String(value)]))
}

/** What is typed into the search field, and the filters, order and page, which live in the address so that going back to the list restores them. */
function useHistoryView() {
  const [params, setParams] = useSearchParams()
  const { key, state } = useLocation()
  const view = parseView(params)
  const [input, setInput] = useState(view.search)

  // A change of the address from elsewhere, such as the link to this page, also decides what is searched for.
  const [seenKey, setSeenKey] = useState(key)
  if (seenKey !== key) {
    setSeenKey(key)
    if (state !== "own") setInput(view.search)
  }

  function change(changes: Partial<HistoryView>) {
    setParams(viewQuery({ ...view, search: input.trim(), page: 1, ...changes }), { replace: true, state: "own" })
  }

  const isTyping = input.trim() !== view.search
  useEffect(() => {
    if (!isTyping) return
    const timer = setTimeout(() => change({}), SEARCH_DELAY_MS)
    return () => clearTimeout(timer)
  })

  return { view, input, setInput, change }
}

function SortHeader({ column, view, onSort, className, children }: {
  column: AlertHistorySort
  view: HistoryView
  onSort: (sort: AlertHistorySort, order: Order) => void
  className?: string
  children: ReactNode
}) {
  const isSorted = view.sort === column
  return (
    <ColumnHeader className={className} aria-sort={isSorted ? (view.order === "asc" ? "ascending" : "descending") : "none"}>
      <button
        type="button"
        className="inline-flex items-center gap-1 underline-offset-[3px] hover:text-foreground hover:underline max-md:min-h-9"
        onClick={() => onSort(column, isSorted ? (view.order === "asc" ? "desc" : "asc") : FIRST_ORDER[column])}
      >
        {children}
        {isSorted && (
          <svg viewBox="0 0 8 8" aria-hidden="true" className="size-2">
            <path d={view.order === "asc" ? "M4 1.5 7 6.5H1z" : "M4 6.5 1 1.5h6z"} fill="currentColor" />
          </svg>
        )}
      </button>
    </ColumnHeader>
  )
}

function ruleText({ latestDelegation }: AlertListItem): string {
  if (!latestDelegation) return "No rule"
  return latestDelegation.ruleId === null && latestDelegation.ruleName === "manual" ? "By hand" : latestDelegation.ruleName
}

function lasted(alert: AlertListItem): number {
  return Math.max(0, (alert.resolvedAt ?? alert.startsAt) - alert.startsAt)
}

function HistoryRow({ alert, longest }: { alert: AlertListItem; longest: number }) {
  const title = alertTitle(alert)
  const details = [title !== alert.alertName && alert.alertName, alert.episodeCount > 1 && `fired ${alert.episodeCount} separate times`].filter(Boolean)
  const latest = alert.latestDelegation
  return (
    <tr className="hover:bg-muted/40">
      <RowHeader>
        <div className="flex gap-2.5">
          <SeverityIcon severity={alert.severity} className="mt-0.5" />
          <div className="min-w-0 wrap-anywhere">
            <Link to={`/alerts/${alert.id}`} className="font-semibold underline-offset-[3px] hover:underline">
              {title}
            </Link>
            {details.length > 0 && <div className="text-muted-foreground">{details.join(", ")}</div>}
          </div>
        </div>
      </RowHeader>
      <Cell className="font-semibold">
        {latest ? <DelegationStatusText state={latest.state} outcome={latest.outcome} waitingForSlot={latest.waitingForSlot} /> : <span className="text-muted-foreground">Not handed over</span>}
      </Cell>
      <Cell className="wrap-anywhere max-lg:hidden">{ruleText(alert)}</Cell>
      <Cell title={formatExactTime(alert.resolvedAt)}>{formatRelativeTime(alert.resolvedAt)}</Cell>
      <Cell className="max-lg:hidden">
        {formatSpan(lasted(alert))}
        <span className="mt-1 block h-[3px] min-w-[3px] bg-input" style={{ width: `${longest > 0 ? (lasted(alert) / longest) * 100 : 0}%` }} />
      </Cell>
    </tr>
  )
}

export function AlertsHistoryPage() {
  const { view, input, setInput, change } = useHistoryView()
  const { data, error, isPending, isPlaceholderData } = useAlertHistory({
    page: view.page,
    search: view.search,
    severity: view.severity,
    handling: view.handling === "all" ? undefined : view.handling,
    sort: view.sort,
    order: view.order,
  })
  const rows = data?.data ?? []
  const counts = data?.handlingCounts
  const isFiltered = view.search !== "" || view.severity !== "" || view.handling !== "all"
  const longest = Math.max(0, ...rows.map(lasted))

  const onSort = (sort: AlertHistorySort, order: Order) => change({ sort, order })

  return (
    <>
      <PageHeader title="History" description="Alerts that have resolved, and what the agent did about them." />

      <div className="mb-3.5 flex flex-wrap gap-3">
        <Input type="search" aria-label="Search history" placeholder="Search alerts and labels" value={input} onChange={(e) => setInput(e.target.value)} className="max-w-[300px]" />
        <FilterChips
          label="Show"
          options={[
            { value: "all" as const, label: "All", count: counts && counts.agent + counts.unsolved + counts.not_delegated },
            ...HANDLINGS.map((handling) => ({ ...handling, count: counts?.[handling.value] })),
          ]}
          value={view.handling}
          onChange={(handling) => change({ handling })}
        />
        <NativeSelect aria-label="Severity" value={view.severity} onChange={(e) => change({ severity: e.target.value })}>
          <option value="">Any severity</option>
          <option value="critical">Critical</option>
          <option value="warning">Warning</option>
          <option value="info">Info</option>
          {!["", "critical", "warning", "info"].includes(view.severity) && <option value={view.severity}>{view.severity}</option>}
        </NativeSelect>
      </div>

      {error && (
        <p role="alert" className="mb-3.5 text-critical">
          The history couldn't be loaded: {error.message}
        </p>
      )}

      {rows.length > 0 ? (
        <div aria-busy={isPlaceholderData} className={isPlaceholderData ? "opacity-60 transition-opacity" : undefined}>
          <Table>
            <thead>
              <tr>
                <SortHeader column="alert" view={view} onSort={onSort} className="lg:w-[40%]">
                  Alert
                </SortHeader>
                <SortHeader column="outcome" view={view} onSort={onSort} className="w-[24%] lg:w-[18%]">
                  Outcome
                </SortHeader>
                <ColumnHeader className="w-[18%] max-lg:hidden">Rule</ColumnHeader>
                <SortHeader column="resolved" view={view} onSort={onSort} className="w-[24%] lg:w-[13%]">
                  Resolved
                </SortHeader>
                <SortHeader column="lasted" view={view} onSort={onSort} className="w-[11%] max-lg:hidden">
                  Lasted
                </SortHeader>
              </tr>
            </thead>
            <tbody>
              {rows.map((alert) => (
                <HistoryRow key={alert.id} alert={alert} longest={longest} />
              ))}
            </tbody>
          </Table>
        </div>
      ) : isPending || isPlaceholderData || (data && data.total > 0) ? (
        // An empty list says nothing about the filters that are still loading, nor does a page past the end of one.
        !error && <SkeletonRows />
      ) : (
        data && (
          <Panel>
            {isFiltered ? (
              <>
                No resolved alert matches.{" "}
                <Button
                  variant="link"
                  size="inline"
                  onClick={() => {
                    setInput("")
                    change({ search: "", severity: "", handling: "all" })
                  }}
                >
                  Clear search and filters
                </Button>
              </>
            ) : (
              "Nothing has resolved yet. Alerts move here when Alertmanager reports them as resolved."
            )}
          </Panel>
        )
      )}

      <Pager
        list={data}
        page={view.page}
        onPageChange={(page) => {
          change({ page })
          window.scrollTo(0, 0)
        }}
      />
    </>
  )
}
