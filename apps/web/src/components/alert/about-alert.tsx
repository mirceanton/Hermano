import type { AlertDetail, Delegation } from "@hermano/shared"
import type { ReactNode } from "react"
import { KeyValue, KeyValues } from "@/components/key-values"
import { Panel, PanelTitle } from "@/components/ui/panel"
import { agentNameOf, formatExactTime, formatRelativeTime, formatTokens } from "@/lib/format"

/** The address of a web page, or null for anything else: an alert's links can hold any text. */
function webUrl(text: string): string | null {
  const url = URL.parse(text.trim())
  return url && (url.protocol === "http:" || url.protocol === "https:") ? url.href : null
}

function WebLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" className="underline decoration-input underline-offset-[3px] wrap-anywhere hover:decoration-current">
      {children}
    </a>
  )
}

function timesText(times: number): string {
  return times === 1 ? "Once" : times === 2 ? "Twice" : `${times} times`
}

function handledBy(run: Delegation | null, resolved: boolean): string {
  if (!run) return resolved ? "Nobody" : "Nobody yet"
  const agent = agentNameOf(run.rule) ?? "The agent"
  return run.rule.name === "manual" ? `${agent}, handed over by hand` : `${agent}, through the rule “${run.rule.name}”`
}

/** What is known about an alert besides what the agent made of it. */
export function AboutAlert({ alert, run }: { alert: AlertDetail; run: Delegation | null }) {
  const labels = Object.entries(alert.labels).filter(([name]) => name !== "alertname")
  const annotations = Object.entries(alert.annotations).filter(([name, value]) => name !== "summary" && value.trim() !== "")
  const source = webUrl(alert.generatorUrl)
  const tokens = run && formatTokens(run)

  return (
    <Panel>
      <PanelTitle className="mb-2">About this alert</PanelTitle>
      <KeyValues>
        <KeyValue label="Handled by">{handledBy(run, alert.resolvedAt != null)}</KeyValue>
        {alert.timesFired > 0 && (
          <KeyValue label="Fired" title={formatExactTime(alert.lastFiredAt)}>
            {timesText(alert.timesFired)}, {alert.timesFired > 1 && "last "}
            {formatRelativeTime(alert.lastFiredAt)}
          </KeyValue>
        )}
        {alert.timesFired > 1 && (
          <KeyValue label="First fired" title={formatExactTime(alert.firstFiredAt)}>
            {formatRelativeTime(alert.firstFiredAt)}
          </KeyValue>
        )}
        {labels.map(([name, value]) => (
          <KeyValue key={name} label={name}>
            <code className="font-mono text-[13px] wrap-anywhere">{value}</code>
          </KeyValue>
        ))}
      </KeyValues>

      {annotations.length > 0 && (
        <dl className="mt-3 flex flex-col gap-2 border-t pt-3">
          {annotations.map(([name, value]) => {
            const url = webUrl(value)
            return (
              <div key={name}>
                <dt className="wrap-anywhere text-muted-foreground">{name}</dt>
                <dd className="wrap-anywhere whitespace-pre-line">{url ? <WebLink href={url}>{value}</WebLink> : value}</dd>
              </div>
            )
          })}
        </dl>
      )}

      {source && (
        <p className="mt-3 border-t pt-3">
          <WebLink href={source}>Open in Prometheus</WebLink>
        </p>
      )}

      <KeyValues className="mt-3 border-t pt-3 text-[13px]">
        <KeyValue label="Fingerprint">
          <code className="font-mono break-all">{alert.fingerprint}</code>
        </KeyValue>
        {tokens && <KeyValue label="Tokens">{tokens}</KeyValue>}
      </KeyValues>
    </Panel>
  )
}
