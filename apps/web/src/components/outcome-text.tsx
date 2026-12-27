import type { DelegationOutcome, DelegationState, ParallelRunLimit } from "@hermano/shared"

/** Why a run waits for its turn, by the limit that is reached. */
export const SLOT_REASON: Record<ParallelRunLimit, string> = {
  global: "The limit on parallel runs is reached.",
  rule: "The limit on parallel runs of the same rule is reached.",
}

const OUTCOMES: Record<DelegationOutcome, { text: string; className: string }> = {
  resolved: { text: "Fixed by agent", className: "text-success" },
  mitigated: { text: "Eased by agent", className: "text-success" },
  no_action_needed: { text: "Nothing to do", className: "text-success" },
  needs_human: { text: "Left to you", className: "text-warning" },
  failed: { text: "Failed", className: "text-critical" },
  timed_out: { text: "Ran out of time", className: "text-critical" },
  limit_exceeded: { text: "Limit reached", className: "text-critical" },
  dispatch_failed: { text: "Couldn't start", className: "text-critical" },
  cancelled: { text: "Stopped", className: "text-muted-foreground" },
  unreported: { text: "No report", className: "text-warning" },
}

export function outcomeText(outcome: DelegationOutcome): string {
  return OUTCOMES[outcome].text
}

export function outcomeTextClass(outcome: DelegationOutcome): string {
  return OUTCOMES[outcome].className
}

/** How a finished run ended, or what an unfinished one is doing. */
export function DelegationStatusText({ state, outcome, waitingForSlot }: { state: DelegationState; outcome: DelegationOutcome | null; waitingForSlot: ParallelRunLimit | null }) {
  if (outcome) return <span className={outcomeTextClass(outcome)}>{outcomeText(outcome)}</span>
  if (state === "finished") return null
  if (state === "awaiting_input") return <span className="text-warning">Waits for you</span>
  if (waitingForSlot) {
    return (
      <span className="text-info" title={SLOT_REASON[waitingForSlot]}>
        {state === "pending" ? "Queued" : "Waiting to continue"}
      </span>
    )
  }
  return <span className="text-info">{state === "pending" ? "Starting" : "Running"}</span>
}
