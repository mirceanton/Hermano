import { Dialog as DialogPrimitive } from "@base-ui/react/dialog"
import type { ReactNode } from "react"
import { cn } from "@/lib/utils"

/**
 * A modal panel at the right edge of the window, on phones the whole of it. On very wide windows, whose edge is
 * far from what the reader was looking at, it is in the middle instead. Header and footer stay put while the body scrolls.
 */
export function Sheet({ open, onOpenChange, title, description, footer, children, className }: {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: ReactNode
  description?: ReactNode
  footer?: ReactNode
  children: ReactNode
  className?: string
}) {
  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Backdrop className="fixed inset-0 z-50 bg-black/50 duration-150 data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0" />
        <DialogPrimitive.Popup
          className={cn(
            "fixed inset-y-0 right-0 z-50 flex w-full max-w-[540px] flex-col border-l bg-popover text-popover-foreground outline-none duration-150",
            "min-[1920px]:inset-y-auto min-[1920px]:top-1/2 min-[1920px]:right-1/2 min-[1920px]:max-h-[calc(100dvh-4rem)] min-[1920px]:translate-x-1/2 min-[1920px]:-translate-y-1/2 min-[1920px]:rounded-xl min-[1920px]:border",
            "data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0",
            className,
          )}
        >
          <header className="border-b px-4.5 py-3.5">
            <DialogPrimitive.Title className="text-xl leading-snug font-semibold break-words">{title}</DialogPrimitive.Title>
            {description && <DialogPrimitive.Description className="mt-1 text-muted-foreground">{description}</DialogPrimitive.Description>}
          </header>
          <div className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto px-4.5 py-4">{children}</div>
          {footer && <footer className="border-t px-4.5 py-3.5">{footer}</footer>}
        </DialogPrimitive.Popup>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  )
}
