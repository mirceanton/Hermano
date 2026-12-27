import type { ReactNode } from "react"

export function PageHeader({ title, description, actions }: { title: ReactNode; description?: ReactNode; actions?: ReactNode }) {
  return (
    <header className="mb-4 flex flex-wrap items-start justify-between gap-x-4 gap-y-3">
      <div className="min-w-0">
        <h1 className="text-xl leading-snug font-semibold">{title}</h1>
        {description && <div className="mt-1 max-w-[70ch] text-muted-foreground">{description}</div>}
      </div>
      {actions}
    </header>
  )
}
