import { useEffect, useRef, useState, type ReactNode } from "react"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"

/** Shows the first few lines of something that may be long, with a button for the rest. */
export function Clamp({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false)
  const [cut, setCut] = useState(false)
  const box = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const element = box.current
    if (!element || open) return
    const observer = new ResizeObserver(() => setCut(element.scrollHeight > element.clientHeight + 1))
    observer.observe(element)
    if (element.firstElementChild) observer.observe(element.firstElementChild)
    return () => observer.disconnect()
  }, [open])

  return (
    <div>
      <div ref={box} className={cn("break-words", !open && "max-h-32 overflow-hidden", !open && cut && "mask-b-from-60%")}>
        <div>{children}</div>
      </div>
      {(cut || open) && (
        <Button variant="link" size="inline" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? "Show less" : "Read all"}
        </Button>
      )}
    </div>
  )
}
