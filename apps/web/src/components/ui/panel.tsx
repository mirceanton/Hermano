import type { ComponentProps } from "react"
import { cn } from "@/lib/utils"

/** The bordered box that everything on a page sits in. */
export function Panel({ className, ...props }: ComponentProps<"section">) {
  return <section className={cn("min-w-0 rounded-xl border bg-card px-4 py-3.5", className)} {...props} />
}

export function PanelTitle({ className, ...props }: ComponentProps<"h2">) {
  return <h2 className={cn("text-[15px] leading-snug font-semibold", className)} {...props} />
}
