import type { Delegation } from "@hermano/shared"
import type { ReactNode } from "react"
import { SummaryMarkdown } from "@/components/summary-markdown"

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div>
      <h3 className="mb-1 font-semibold">{title}</h3>
      {children}
    </div>
  )
}

/** A delegation's report: the summary, then whichever optional sections the agent filled in. `omit` is for a section that is shown elsewhere. */
export function DelegationReport({ delegation, omit }: { delegation: Delegation; omit?: "summary" | "followUp" | undefined }) {
  const { summary, rootCause, actionsTaken, followUp } = delegation

  return (
    <div className="flex max-w-[80ch] flex-col gap-3">
      {omit !== "summary" && (summary ? <SummaryMarkdown text={summary} /> : <p className="text-muted-foreground">No report.</p>)}
      {rootCause && (
        <Section title="Cause">
          <SummaryMarkdown text={rootCause} />
        </Section>
      )}
      {actionsTaken && actionsTaken.length > 0 && (
        <Section title="Actions taken">
          <ul className="list-disc pl-5 wrap-anywhere">
            {actionsTaken.map((action, i) => (
              <li key={i}>{action}</li>
            ))}
          </ul>
        </Section>
      )}
      {followUp && omit !== "followUp" && (
        <Section title="Left for you">
          <SummaryMarkdown text={followUp} />
        </Section>
      )}
    </div>
  )
}
