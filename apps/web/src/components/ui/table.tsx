import type { ComponentProps } from "react"
import { cn } from "@/lib/utils"

/** A table in the bordered box that everything on a page sits in. */
export function Table({ className, ...props }: ComponentProps<"table">) {
  return (
    <div className="relative overflow-x-auto rounded-xl border bg-card">
      <table className={cn("w-full text-[13px]", className)} {...props} />
    </div>
  )
}

/** The header of a column. */
export function ColumnHeader({ className, ...props }: ComponentProps<"th">) {
  return <th scope="col" className={cn("px-2 py-2 text-left font-medium text-muted-foreground first:pl-3.5 last:pr-3.5", className)} {...props} />
}

const CELL = "border-t px-2 py-2 text-left align-top first:pl-3.5 last:pr-3.5"

/** The cell that says what its row is about. */
export function RowHeader({ className, ...props }: ComponentProps<"th">) {
  return <th scope="row" className={cn(CELL, "font-normal", className)} {...props} />
}

export function Cell({ className, ...props }: ComponentProps<"td">) {
  return <td className={cn(CELL, className)} {...props} />
}
