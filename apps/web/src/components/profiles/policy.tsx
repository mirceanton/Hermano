import type { ToolPolicy, ToolPolicySetting } from "@hermano/shared"
import { cn } from "@/lib/utils"

const POLICIES: ToolPolicy[] = ["allow", "ask", "deny"]
const ON_CLASS: Record<ToolPolicy, string> = { allow: "text-success", ask: "text-warning", deny: "text-foreground" }

/** A setting as one policy, or "mixed" if it depends on the arguments. Rules that all deny come down to a plain deny: the tool isn't offered. */
export function effectivePolicy(setting: ToolPolicySetting): ToolPolicy | "mixed" {
  if (typeof setting === "string") return setting
  return setting.every(({ policy }) => policy === "deny") ? "deny" : "mixed"
}

/** The three policies with the one that applies marked. Only shows it: policies are set in the config file. */
export function PolicyDisplay({ policy, denyLabel = "Hide" }: { policy: ToolPolicy; denyLabel?: "Hide" | "Refuse" }) {
  const label = (p: ToolPolicy) => (p === "deny" ? denyLabel : p === "allow" ? "Allow" : "Ask")
  return (
    <span
      role="img"
      aria-label={`Policy: ${label(policy).toLowerCase()}`}
      className="inline-grid h-6.5 cursor-default grid-cols-[repeat(3,58px)] justify-self-start rounded-md border bg-well text-[13px] select-none"
    >
      {POLICIES.map((p) => (
        <span key={p} className={cn("grid place-items-center rounded-[4px] text-muted-foreground", p === policy && ["bg-muted font-semibold", ON_CLASS[p]])}>
          {label(p)}
        </span>
      ))}
    </span>
  )
}
