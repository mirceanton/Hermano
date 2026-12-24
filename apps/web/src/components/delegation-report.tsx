import type { Delegation } from "@hermano/shared"
import { SummaryMarkdown } from "@/components/summary-markdown"
import { formatTokens } from "@/lib/format"

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div>
      <div className="mb-1.5 text-xs font-medium text-muted-foreground uppercase">{title}</div>
      {children}
    </div>
  )
}

/** The tokens a delegation has used so far; nothing if there is nothing to say. */
export function DelegationTokens({ delegation }: { delegation: Delegation }) {
  const tokens = formatTokens(delegation)
  if (!tokens) return null
  return (
    <Section title="Tokens">
      <p className="text-sm">{tokens}</p>
    </Section>
  )
}

/** A delegation's report: the summary, then whichever optional sections the agent filled in, and the tokens it used. */
export function DelegationReport({ delegation }: { delegation: Delegation }) {
  const { summary, rootCause, actionsTaken, followUp } = delegation

  return (
    <div className="flex flex-col gap-4">
      <Section title="Report">
        {summary ? <SummaryMarkdown text={summary} /> : <p className="text-sm text-muted-foreground">No report yet.</p>}
      </Section>
      {rootCause && (
        <Section title="Root cause">
          <SummaryMarkdown text={rootCause} />
        </Section>
      )}
      {actionsTaken && actionsTaken.length > 0 && (
        <Section title="Actions taken">
          <ul className="list-disc pl-5 text-sm leading-relaxed">
            {actionsTaken.map((action, i) => (
              <li key={i}>{action}</li>
            ))}
          </ul>
        </Section>
      )}
      {followUp && (
        <Section title="Follow-up">
          <SummaryMarkdown text={followUp} />
        </Section>
      )}
      <DelegationTokens delegation={delegation} />
    </div>
  )
}
