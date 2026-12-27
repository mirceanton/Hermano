import type { ManualRoute } from "@hermano/shared"
import { ArrowLeft } from "lucide-react"
import { useState } from "react"
import { Link, useParams } from "react-router"
import { isRetryableOutcome, StatusBadge } from "@/components/status-badge"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { agentNameOf, formatDuration, formatExactTime, formatRelativeTime } from "@/lib/format"
import { useAlert, useCancelDelegation, useDelegateAlert, useProfiles } from "@/lib/queries"
import { severityTextClass } from "@/lib/severity"
import { YOLO_WARNING } from "@/lib/yolo"

/** Picks the profile for a manual delegation. */
function ProfileSelect({ route, value, onChange }: { route: ManualRoute; value: string | null; onChange: (profile: string | null) => void }) {
  const { data } = useProfiles()
  const profiles = data?.profiles ?? []
  const { rule } = route
  // A rule can name a profile that has since been removed from the config file, and there may be no default one.
  const unavailable = !profiles.some((profile) => profile.name === route.profile)
  const suggested = value === route.profile
  const missing = data != null && unavailable && suggested

  let hint = "No rule matches this alert."
  if (missing) hint = "Not usable: the delegation will fail. Choose a profile from the config file."
  else if (rule && suggested) hint = `From rule “${rule.name}”${rule.enabled ? "" : " (disabled)"}, with its other settings except yolo mode.`
  else if (rule) hint = `Without the settings of rule “${rule.name}”.`

  return (
    <div className="flex max-w-56 flex-col gap-1">
      <label htmlFor="delegate-profile" className="text-sm">
        Profile
      </label>
      <select
        id="delegate-profile"
        value={value ?? ""}
        onChange={(e) => onChange(e.target.value || null)}
        className="h-8 w-full rounded-lg border border-input bg-transparent px-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 dark:bg-input/30"
      >
        {unavailable && (
          <option value={route.profile ?? ""}>
            {route.profile ?? "None configured"}
            {data && route.profile != null && " (not in the config file)"}
          </option>
        )}
        {profiles.map(({ name }) => (
          <option key={name} value={name}>
            {name}
          </option>
        ))}
      </select>
      <p className={`text-xs ${missing ? "text-destructive" : "text-muted-foreground"}`}>
        {hint}
      </p>
    </div>
  )
}

/** Keyed by the alert, as a link to a related one would otherwise take what was entered here, and the error of a failed action, along. */
export function AlertDetailPage() {
  const { id } = useParams<{ id: string }>()
  return <AlertDetail key={id} alertId={Number(id)} />
}

function AlertDetail({ alertId }: { alertId: number }) {
  const { data: alert, isPending } = useAlert(alertId)
  const delegateNow = useDelegateAlert(alertId)
  const cancelDelegation = useCancelDelegation(alertId)
  const [yolo, setYolo] = useState(false)
  // Null = what the server picks, also when that changes while the page is open.
  const [chosenProfile, setChosenProfile] = useState<string | null>(null)

  if (isPending) {
    return (
      <div className="flex flex-col gap-3">
        <Skeleton className="h-6 w-48" />
        <Skeleton className="h-24" />
        <Skeleton className="h-48" />
      </div>
    )
  }

  if (!alert) {
    return <p className="text-sm text-muted-foreground">Alert not found.</p>
  }

  const canDelegate = alert.resolvedAt == null
  const latest = alert.latestDelegation
  const awaitingInput = latest?.state === "awaiting_input"
  // It is queued, or connects to its MCP servers.
  const unstarted = latest?.state === "pending"
  const error = cancelDelegation.error ?? delegateNow.error
  const inFlight = latest?.state === "running" || awaitingInput || unstarted

  return (
    <div>
      <Link to="/alerts" className="mb-4 inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground">
        <ArrowLeft className="size-3.5" />
        Back to history
      </Link>

      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className={`text-xl font-semibold ${severityTextClass(alert.severity)}`}>{alert.alertName}</h1>
          <div className="mt-1 flex items-center gap-2 text-sm text-muted-foreground">
            <span className="capitalize">{alert.severity || "unknown"}</span>
            <span>·</span>
            <span>{alert.resolvedAt ? "resolved" : "active"}</span>
            <span>·</span>
            <code className="text-xs">{alert.fingerprint}</code>
          </div>
        </div>

        {latest && awaitingInput && (
          <Button nativeButton={false} render={<Link to={`/delegations/${latest.id}`} />}>Reply to the agent</Button>
        )}

        {inFlight && (
          <Button
            variant="destructive"
            disabled={cancelDelegation.isPending}
            onClick={() => {
              if (window.confirm(unstarted ? "Cancel this delegation before it starts?" : "Cancel this in-progress delegation?")) {
                delegateNow.reset()
                cancelDelegation.mutate()
              }
            }}
          >
            Cancel
          </Button>
        )}

        {canDelegate && !inFlight && (
          <div className="flex flex-wrap items-start gap-3">
            <ProfileSelect
              route={alert.manualRoute}
              value={chosenProfile ?? alert.manualRoute.profile}
              onChange={(profile) => setChosenProfile(profile === alert.manualRoute.profile ? null : profile)}
            />
            <label
              className="flex max-w-xs items-start gap-2 text-sm"
              title="Automatically approve the agent's tool approvals. Questions still wait for you."
            >
              <input type="checkbox" checked={yolo} onChange={(e) => setYolo(e.target.checked)} className="mt-0.5 size-4 shrink-0 rounded border-input" />
              <span>
                Yolo mode
                <span className="block text-xs text-muted-foreground">{YOLO_WARNING}</span>
              </span>
            </label>
            <Button
              disabled={delegateNow.isPending}
              onClick={() => {
                cancelDelegation.reset()
                delegateNow.mutate({ yolo, ...(chosenProfile != null && { profile: chosenProfile }) })
              }}
            >
              {isRetryableOutcome(latest?.outcome) ? "Retry" : latest ? "Delegate again" : "Delegate now"}
            </Button>
          </div>
        )}
      </div>

      {error && (
        <p role="alert" className="mb-4 text-sm text-destructive">
          {error.message}
        </p>
      )}

      {Object.keys(alert.labels).length > 0 && (
        <div className="mb-4 flex flex-wrap gap-1.5">
          {Object.entries(alert.labels)
            .filter(([k]) => k !== "alertname")
            .map(([k, v]) => (
              <span key={k} className="rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground">
                {k}={v}
              </span>
            ))}
        </div>
      )}

      {alert.annotations.summary && <p className="mb-6 text-sm">{alert.annotations.summary}</p>}

      <div className="mb-6 grid grid-cols-2 gap-3 rounded-xl border p-4 text-sm sm:grid-cols-4">
        <div>
          <div className="text-xs text-muted-foreground">Times fired</div>
          <div className="font-medium">{alert.timesFired}</div>
        </div>
        <div>
          <div className="text-xs text-muted-foreground">First fired</div>
          <div className="font-medium" title={formatExactTime(alert.firstFiredAt)}>
            {formatRelativeTime(alert.firstFiredAt)}
          </div>
        </div>
        <div>
          <div className="text-xs text-muted-foreground">Last fired</div>
          <div className="font-medium" title={formatExactTime(alert.lastFiredAt)}>
            {formatRelativeTime(alert.lastFiredAt)}
          </div>
        </div>
        {alert.resolvedAt && (
          <div>
            <div className="text-xs text-muted-foreground">Resolved</div>
            <div className="font-medium" title={formatExactTime(alert.resolvedAt)}>
              {formatRelativeTime(alert.resolvedAt)}
            </div>
          </div>
        )}
      </div>

      <h2 className="mb-2 text-sm font-semibold text-muted-foreground uppercase">Timeline</h2>
      <div className="mb-6 rounded-xl border">
        {alert.timeline.map((event, i) => (
          <div key={i} className="flex items-center justify-between gap-3 border-b px-3 py-2 text-sm last:border-b-0">
            <span>{event.label}</span>
            <span className="text-muted-foreground" title={formatExactTime(event.at)}>
              {formatRelativeTime(event.at)}
            </span>
          </div>
        ))}
      </div>

      {alert.relatedEpisodes.length > 0 && (
        <>
          <h2 className="mb-2 text-sm font-semibold text-muted-foreground uppercase">
            Related episodes ({alert.relatedEpisodes.length})
          </h2>
          <p className="mb-2 text-sm text-muted-foreground">
            This alert has fired, resolved, and fired again — each occurrence below is a separate episode of the
            same underlying alert.
          </p>
          <div className="mb-6 rounded-xl border">
            {alert.relatedEpisodes.map((ep) => (
              <Link
                key={ep.id}
                to={`/alerts/${ep.id}`}
                className="flex items-center justify-between gap-3 border-b px-3 py-2 text-sm last:border-b-0 hover:bg-muted/40"
              >
                <span className="flex items-center gap-2">
                  <span title={formatExactTime(ep.startsAt)}>Started {formatRelativeTime(ep.startsAt)}</span>
                  <span className="text-muted-foreground">·</span>
                  <span className="text-muted-foreground">
                    {ep.resolvedAt ? (
                      <span title={formatExactTime(ep.resolvedAt)}>resolved {formatRelativeTime(ep.resolvedAt)}</span>
                    ) : (
                      "still active"
                    )}
                  </span>
                  <span className="text-muted-foreground">·</span>
                  <span className="text-muted-foreground">{ep.timesFired}× fired</span>
                </span>
                {ep.latestDelegationState && <StatusBadge state={ep.latestDelegationState} outcome={ep.latestDelegationOutcome} waitingForSlot={ep.latestDelegationWaitingForSlot} />}
              </Link>
            ))}
          </div>
        </>
      )}

      <h2 className="mb-2 text-sm font-semibold text-muted-foreground uppercase">Delegations ({alert.delegations.length})</h2>
      {alert.delegations.length === 0 ? (
        <p className="text-sm text-muted-foreground">This alert hasn't been delegated yet.</p>
      ) : (
        <div className="overflow-x-auto rounded-xl border">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b bg-muted/50 text-left text-xs text-muted-foreground uppercase">
                <th className="px-3 py-2 font-medium">Rule</th>
                <th className="px-3 py-2 font-medium">Status</th>
                <th className="px-3 py-2 font-medium">Duration</th>
                <th className="px-3 py-2 font-medium"></th>
              </tr>
            </thead>
            <tbody>
              {alert.delegations
                .slice()
                .reverse()
                .map((d) => (
                  <tr key={d.id} className="border-b last:border-b-0">
                    <td className="px-3 py-2">
                      {d.rule.name}
                      {agentNameOf(d.rule) && <div className="text-xs text-muted-foreground">→ {agentNameOf(d.rule)}</div>}
                    </td>
                    <td className="px-3 py-2">
                      <StatusBadge state={d.state} outcome={d.outcome} waitingForSlot={d.waitingForSlot} />
                    </td>
                    <td className="px-3 py-2 text-muted-foreground">
                      {formatDuration(d.delegatedAt, d.dispatchedAt, d.completedAt) || "—"}
                    </td>
                    <td className="px-3 py-2 text-right whitespace-nowrap">
                      <Button variant="ghost" size="sm" nativeButton={false} render={<Link to={`/delegations/${d.id}`} />}>
                        View
                      </Button>
                    </td>
                  </tr>
                ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}
