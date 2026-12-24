import type { DelegationOutcome, DelegationState } from "@hermano/shared"
import { Badge } from "@/components/ui/badge"
import { cn } from "@/lib/utils"

type Variant = "outline" | "default" | "destructive" | "secondary"

const STATE_BADGE: Record<Exclude<DelegationState, "finished">, { label: string; variant: Variant; className?: string }> = {
  pending: { label: "pending", variant: "outline" },
  running: { label: "running", variant: "secondary" },
  awaiting_input: { label: "awaiting input", variant: "outline", className: "ring-1 ring-primary/50" },
}

const OUTCOME_BADGE: Record<DelegationOutcome, { label: string; variant: Variant; className?: string }> = {
  resolved: { label: "resolved", variant: "default" },
  mitigated: { label: "mitigated", variant: "secondary" },
  no_action_needed: { label: "no action needed", variant: "secondary" },
  needs_human: { label: "needs human", variant: "destructive" },
  failed: { label: "failed", variant: "destructive" },
  timed_out: { label: "timed out", variant: "destructive", className: "ring-1 ring-destructive/40" },
  limit_exceeded: { label: "limit exceeded", variant: "destructive", className: "ring-1 ring-destructive/40" },
  cancelled: { label: "cancelled", variant: "outline", className: "ring-1 ring-destructive/40" },
  dispatch_failed: { label: "dispatch failed", variant: "destructive" },
  unreported: { label: "unreported", variant: "outline" },
}

/** Outcomes after which an operator will usually want to retry the delegation. */
const RETRYABLE_OUTCOMES: DelegationOutcome[] = ["failed", "timed_out", "limit_exceeded", "cancelled", "dispatch_failed"]

export function isRetryableOutcome(outcome: DelegationOutcome | null | undefined): boolean {
  return outcome != null && RETRYABLE_OUTCOMES.includes(outcome)
}

/** A finished delegation shows its outcome; one still in flight shows its state. */
export function StatusBadge({
  state,
  outcome,
  className,
}: {
  state: DelegationState
  outcome: DelegationOutcome | null
  className?: string
}) {
  const badge = outcome ? OUTCOME_BADGE[outcome] : state === "finished" ? null : STATE_BADGE[state]
  if (!badge) return null
  return (
    <Badge variant={badge.variant} className={cn(badge.className, className)}>
      {badge.label}
    </Badge>
  )
}
