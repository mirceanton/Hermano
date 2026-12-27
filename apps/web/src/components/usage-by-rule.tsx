import type { RunUsage, UsageStats } from "@hermano/shared"
import { formatMs, formatSpan } from "@/lib/format"
import { cn } from "@/lib/utils"

/** A token count in full. "—" when unknown; "≥" when some usage wasn't reported. */
export function tokenCount(tokens: number | null, incomplete: boolean): string {
  if (tokens == null) return "—"
  return `${incomplete ? "≥" : ""}${Math.round(tokens).toLocaleString("en-US")}`
}

const COLUMNS: Array<{ label: string; /** For readers that don't see which column it follows. */ fullLabel?: string; /** Left out where there is little room. */ minor?: boolean; value: (usage: RunUsage) => string }> = [
  { label: "Runs", value: ({ runs }) => runs.toLocaleString("en-US") },
  { label: "Tokens", value: ({ totalTokens, tokensIncomplete }) => tokenCount(totalTokens, tokensIncomplete) },
  { label: "Per run", fullLabel: "Tokens per run", minor: true, value: ({ avgTokensPerRun, avgTokensIncomplete }) => tokenCount(avgTokensPerRun, avgTokensIncomplete) },
  { label: "Run time", value: ({ avgRunTimeMs, totalRunTimeMs }) => (avgRunTimeMs == null ? "—" : formatSpan(totalRunTimeMs)) },
  { label: "Per run", fullLabel: "Run time per run", minor: true, value: ({ avgRunTimeMs }) => (avgRunTimeMs == null ? "—" : formatMs(avgRunTimeMs)) },
]

const CELL = "px-2 py-2.5 text-right whitespace-nowrap md:px-3.5"
const NAME_CELL = "py-2.5 pr-2 pl-3.5 text-left font-normal break-words"

function Row({ name, usage, className }: { name: string; usage: RunUsage; className?: string }) {
  return (
    <tr className={className}>
      <th scope="row" className={NAME_CELL}>
        {name}
      </th>
      {COLUMNS.map(({ label, fullLabel, minor, value }) => (
        <td key={fullLabel ?? label} className={cn(CELL, minor && "max-lg:hidden")}>
          {value(usage)}
        </td>
      ))}
    </tr>
  )
}

/** Tokens and run time per rule, in the order given, and of all runs. */
export function UsageByRule({ usage }: { usage: UsageStats }) {
  return (
    <div className="rounded-xl border bg-card">
      <table className="w-full table-auto text-[13px]">
        <thead>
          <tr className="border-b text-muted-foreground">
            <th scope="col" className={cn(NAME_CELL, "md:w-[30%]")}>
              Rule
            </th>
            {COLUMNS.map(({ label, fullLabel, minor }) => (
              <th key={fullLabel ?? label} scope="col" aria-label={fullLabel} className={cn(CELL, "font-normal", minor && "max-lg:hidden")}>
                {label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {usage.byRule.map((rule) => (
            <Row key={rule.key} name={rule.ruleName === "manual" ? "Handed over by you" : rule.ruleName} usage={rule} className="border-b" />
          ))}
        </tbody>
        <tfoot>
          <Row name="Total" usage={usage.total} className="[&>*]:font-semibold" />
        </tfoot>
      </table>
    </div>
  )
}
