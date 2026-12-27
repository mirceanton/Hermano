import { Button } from "@/components/ui/button"
import { useApproveAllRemaining } from "@/lib/queries"
import { YOLO_WARNING } from "@/lib/yolo"

/** Approves what the agent is waiting on, if it's a tool approval, and everything it asks to approve for the rest of the run. */
export function ApproveAll({ delegationId, onApproved }: { delegationId: number; onApproved?: () => void }) {
  const approveAll = useApproveAllRemaining(delegationId)
  return (
    <details>
      <summary className="text-[13px] font-medium">Stop asking for the rest of this run</summary>
      <p className="mt-2 max-w-[70ch] text-[13px] text-muted-foreground">
        Approves what the agent is asking to do now and every later tool call in this run. Questions still come to you. {YOLO_WARNING}
      </p>
      <Button
        variant="outline"
        className="mt-2.5"
        disabled={approveAll.isPending}
        onClick={() => {
          if (window.confirm(`Approve this and every later tool call in this run without asking again? Questions still come to you. ${YOLO_WARNING}`)) {
            approveAll.mutate(undefined, { onSuccess: onApproved })
          }
        }}
      >
        Approve all in this run
      </Button>
      {approveAll.isError && (
        <p role="alert" className="mt-2 text-destructive">
          {approveAll.error.message}
        </p>
      )}
    </details>
  )
}
