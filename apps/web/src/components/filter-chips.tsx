import { cn } from "@/lib/utils"

/** A row of buttons of which one is on, each with how many entries it leaves, if that is known. */
export function FilterChips<T extends string>({ label, options, value, onChange }: {
  label: string
  options: ReadonlyArray<{ value: T; label: string; count?: number | undefined }>
  value: T
  onChange: (value: T) => void
}) {
  return (
    <div role="group" aria-label={label} className="flex flex-wrap gap-2">
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          aria-pressed={option.value === value}
          onClick={() => onChange(option.value)}
          className={cn(
            "min-h-8.5 rounded-md border px-3 text-[13px] font-medium transition-colors max-md:min-h-10",
            option.value === value ? "border-input bg-muted" : "text-muted-foreground hover:text-foreground",
          )}
        >
          {option.label}
          {option.count !== undefined && ` ${option.count}`}
        </button>
      ))}
    </div>
  )
}
