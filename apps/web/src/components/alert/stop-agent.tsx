import { useState } from "react"
import { Button } from "@/components/ui/button"
import { useCancelDelegation } from "@/lib/queries"

/** Ends the run, after asking once more. */
export function StopAgent({ alertId, started, onStopped }: { alertId: number; started: boolean; onStopped: () => void }) {
  const cancel = useCancelDelegation(alertId)
  // Null until asked for the first time: only then does the button take the focus back.
  const [asking, setAsking] = useState<boolean | null>(null)

  return (
    <div>
      {asking ? (
        <div className="flex flex-wrap items-center gap-2.5">
          <Button variant="destructive" disabled={cancel.isPending} onClick={() => cancel.mutate(undefined, { onSuccess: onStopped })}>
            {started ? "Yes, stop it" : "Yes, don't start it"}
          </Button>
          <Button variant="outline" autoFocus disabled={cancel.isPending} onClick={() => setAsking(false)}>
            Keep going
          </Button>
        </div>
      ) : (
        <Button variant="outline" autoFocus={asking === false} onClick={() => setAsking(true)}>
          Stop the agent…
        </Button>
      )}
      {cancel.isError && (
        <p role="alert" className="mt-2 text-destructive">
          {cancel.error.message}
        </p>
      )}
    </div>
  )
}
