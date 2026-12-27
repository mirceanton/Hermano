import { severityLevel, severityName, severityTextClass } from "@/lib/severity"
import { cn } from "@/lib/utils"

const SHAPES = { critical: "M7 .8 13.2 7 7 13.2 .8 7z", warning: "M7 1.6 13 12.4H1z", other: "M7 1.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11z" } as const

/** Tells severities apart by shape as well as by colour. */
export function SeverityIcon({ severity, className }: { severity: string; className?: string }) {
  const level = severityLevel(severity)
  return (
    <svg viewBox="0 0 14 14" role="img" aria-label={severityName(severity)} className={cn("size-3.5 shrink-0", severityTextClass(severity), className)}>
      <path d={SHAPES[level]} fill={level === "critical" ? "currentColor" : "none"} stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" />
    </svg>
  )
}
