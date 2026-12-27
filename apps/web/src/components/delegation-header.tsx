import type { DelegationConversation } from "@hermano/shared"
import type { ReactNode } from "react"
import { Link } from "react-router"
import { StatusBadge } from "@/components/status-badge"
import { agentNameOf, formatDuration, formatExactTime, formatRelativeTime, formatTokens } from "@/lib/format"

function Field({ label, title, children }: { label: string; title?: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="break-words" title={title}>
        {children}
      </dd>
    </div>
  )
}

function TimeField({ label, at }: { label: string; at: number | null }) {
  if (at == null) return null
  return (
    <Field label={label} title={formatExactTime(at)}>
      {formatRelativeTime(at)}
    </Field>
  )
}

/** What is known about a delegation besides its conversation: the alert, its status, what caused it, when it ran and what it used. */
export function DelegationHeader({ conversation: { delegation, alertName, alertActive } }: { conversation: DelegationConversation }) {
  const { rule, delegatedAt, dispatchedAt, completedAt } = delegation
  const manual = rule.name === "manual"
  const matchers = Object.entries(rule.matchers ?? {})
  const agent = agentNameOf(rule)
  const duration = formatDuration(delegatedAt, dispatchedAt, completedAt)
  const tokens = formatTokens(delegation)

  return (
    <header className="mb-6 rounded-xl border p-4">
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <h1 className="min-w-0 text-xl font-semibold break-words">{alertName}</h1>
        <StatusBadge state={delegation.state} outcome={delegation.outcome} waitingForSlot={delegation.waitingForSlot} />
        <Link to={`/alerts/${delegation.alertId}`} className="text-sm text-muted-foreground underline-offset-2 hover:underline">
          View alert {alertActive ? "(active)" : "(resolved)"}
        </Link>
      </div>
      <dl className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
        <Field label="Rule" title={manual ? undefined : "As it was when this delegation was created. It may have been changed or deleted since."}>
          {manual ? "Manual delegation" : rule.name}
          {rule.basedOn && <span className="block text-xs text-muted-foreground">based on rule “{rule.basedOn}”</span>}
        </Field>
        {agent && <Field label={rule.agent ? "Agent" : "Profile"}>{agent}</Field>}
        <TimeField label="Delegated" at={delegatedAt} />
        <TimeField label="Started" at={dispatchedAt} />
        <TimeField label="Finished" at={completedAt} />
        {duration && <Field label="Duration">{duration}</Field>}
        <Field label="Tool approvals">{delegation.yolo ? "Automatic (yolo mode)" : "Ask when needed"}</Field>
        {delegation.runId && (
          <Field label="Task ID">
            <code className="text-xs break-all">{delegation.runId}</code>
          </Field>
        )}
        {tokens && (
          <div className="col-span-2">
            <Field label="Tokens">{tokens}</Field>
          </div>
        )}
      </dl>
      {matchers.length > 0 && (
        <div className="mt-3 flex flex-wrap gap-1.5">
          {matchers.map(([k, v]) => (
            <span key={k} className="max-w-full rounded-full bg-muted px-2 py-0.5 text-xs break-all text-muted-foreground">
              {k}={v}
            </span>
          ))}
        </div>
      )}
    </header>
  )
}
