import type { Delegation } from "@hermano/shared"
import { KeyValue, KeyValues } from "@/components/key-values"
import { agentNameOf, formatDuration, formatExactTime, formatRelativeTime, formatTokens } from "@/lib/format"

function TimeField({ label, at }: { label: string; at: number | null }) {
  if (at == null) return null
  return (
    <KeyValue label={label} title={formatExactTime(at)}>
      {formatRelativeTime(at)}
    </KeyValue>
  )
}

/** What is known about a run besides its conversation: what caused it, when it ran and what it used. */
export function DelegationFacts({ delegation }: { delegation: Delegation }) {
  const { rule, delegatedAt, dispatchedAt, completedAt } = delegation
  const manual = rule.name === "manual"
  const matchers = Object.entries(rule.matchers ?? {})
  const agent = agentNameOf(rule)
  const duration = formatDuration(delegatedAt, dispatchedAt, completedAt)
  const tokens = formatTokens(delegation)

  return (
    <KeyValues>
      <KeyValue label="Rule" title={manual ? undefined : "As it was when this run was created. It may have been changed or deleted since."}>
        {manual ? "None, handed over by hand" : rule.name}
        {rule.basedOn && <span className="block text-muted-foreground">with the settings of “{rule.basedOn}”</span>}
      </KeyValue>
      {matchers.length > 0 && (
        <KeyValue label="Conditions">
          {matchers.map(([name, value]) => (
            <code key={name} className="block font-mono text-[13px] wrap-anywhere">
              {name}={value}
            </code>
          ))}
        </KeyValue>
      )}
      {agent && <KeyValue label={rule.agent ? "Agent" : "Profile"}>{agent}</KeyValue>}
      <TimeField label="Handed over" at={delegatedAt} />
      <TimeField label="Started" at={dispatchedAt} />
      <TimeField label="Finished" at={completedAt} />
      {duration && <KeyValue label="Duration">{duration}</KeyValue>}
      <KeyValue label="Tool calls">{delegation.yolo ? "Approved automatically" : "Ask when needed"}</KeyValue>
      {tokens && <KeyValue label="Tokens">{tokens}</KeyValue>}
      {delegation.runId && (
        <KeyValue label="Task ID">
          <code className="font-mono text-[13px] break-all">{delegation.runId}</code>
        </KeyValue>
      )}
    </KeyValues>
  )
}
