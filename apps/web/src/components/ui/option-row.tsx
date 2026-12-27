import type { ComponentProps, ReactNode } from "react"
import { cn } from "@/lib/utils"

/** A radio button or checkbox with its label in a bordered row that can be clicked as a whole. */
export function OptionRow({ children, className, ...input }: Omit<ComponentProps<"input">, "children"> & { children: ReactNode }) {
  return (
    <label
      className={cn(
        "flex items-start gap-2.5 rounded-md border px-3 py-1.5 has-checked:border-input has-enabled:cursor-pointer has-enabled:hover:bg-muted/50 max-md:py-3",
        className,
      )}
    >
      <input className="mt-0.5" {...input} />
      <span className="min-w-0 break-words whitespace-pre-wrap">{children}</span>
    </label>
  )
}
