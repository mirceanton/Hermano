import type { ReactNode } from "react"
import { cn } from "@/lib/utils"

/** Facts as two columns, names on the left. */
export function KeyValues({ children, className }: { children: ReactNode; className?: string }) {
  return <dl className={cn("grid grid-cols-[minmax(70px,auto)_minmax(0,1fr)] gap-x-4 gap-y-1", className)}>{children}</dl>
}

export function KeyValue({ label, title, children }: { label: ReactNode; title?: string | undefined; children: ReactNode }) {
  return (
    <>
      <dt className="max-w-40 break-words text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words" title={title}>
        {children}
      </dd>
    </>
  )
}
