import type { ComponentProps } from "react"
import { cn } from "@/lib/utils"

export function NativeSelect({ className, ...props }: ComponentProps<"select">) {
  return (
    <select
      className={cn("h-8.5 min-w-0 rounded-md border border-input bg-well px-2 text-base disabled:cursor-not-allowed disabled:opacity-60 max-md:h-11 md:text-sm", className)}
      {...props}
    />
  )
}
