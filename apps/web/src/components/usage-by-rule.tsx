import type { RuleUsage } from "@hermano/shared"
import { formatMs, formatTokenCount } from "@/lib/format"

const COLUMNS = ["Runs", "Total tokens", "Avg tokens / run", "Total run time", "Avg run time"]

/** Tokens and run time per rule, the biggest consumer of tokens first. */
export function UsageByRule({ rules }: { rules: RuleUsage[] }) {
  return (
    <div className="overflow-x-auto rounded-xl border">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b bg-muted/50 text-xs text-muted-foreground uppercase">
            <th className="px-3 py-2 text-left font-medium">Rule</th>
            {COLUMNS.map((column) => (
              <th key={column} className="px-3 py-2 text-right font-medium whitespace-nowrap">
                {column}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="tabular-nums">
          {rules.map((rule) => (
            <tr key={rule.key} className="border-b last:border-b-0">
              <td className="px-3 py-2 font-medium">{rule.ruleName === "manual" ? "Manual" : rule.ruleName}</td>
              <td className="px-3 py-2 text-right">{rule.runs}</td>
              <td className="px-3 py-2 text-right" title={rule.totalTokens?.toLocaleString()}>
                {formatTokenCount(rule.totalTokens, rule.tokensIncomplete)}
              </td>
              <td className="px-3 py-2 text-right" title={rule.avgTokensPerRun?.toLocaleString()}>
                {formatTokenCount(rule.avgTokensPerRun, rule.avgTokensIncomplete)}
              </td>
              <td className="px-3 py-2 text-right whitespace-nowrap">{rule.avgRunTimeMs == null ? "—" : formatMs(rule.totalRunTimeMs)}</td>
              <td className="px-3 py-2 text-right whitespace-nowrap">{rule.avgRunTimeMs == null ? "—" : formatMs(rule.avgRunTimeMs)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
