import type { AlertListItem, LatestDelegationSummary } from "@hermano/shared"
import { outcomeText, SLOT_REASON } from "@/components/outcome-text"
import { formatRelativeTime, toolLabel } from "@/lib/format"

/** What an unfinished run is doing, in one line. */
export function runProgress({ state, waitingForSlot, lastTool }: LatestDelegationSummary): string {
  if (waitingForSlot) return `${state === "pending" ? "Queued" : "Waiting to continue"}. ${SLOT_REASON[waitingForSlot]}`
  if (state === "pending") return "Starting"
  if (lastTool === "ask_user") return "Continuing with the answer to its question"
  return lastTool ? `Last used ${toolLabel(lastTool)}` : "Running, no tool used yet"
}

/** What is going on with an alert that needs nobody, in one line. */
export function quietLine({ latestDelegation }: AlertListItem): string {
  if (!latestDelegation) return "A rule hands it over with Alertmanager's next notification"
  if (!latestDelegation.outcome) return runProgress(latestDelegation)
  return `${outcomeText(latestDelegation.outcome)}, ${formatRelativeTime(latestDelegation.completedAt)}`
}
