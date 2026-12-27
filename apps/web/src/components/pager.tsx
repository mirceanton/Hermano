import type { Paginated } from "@hermano/shared"
import { useEffect } from "react"
import { Button } from "@/components/ui/button"

/** The paging controls under a list, if it has more than one page. `list` may still be that of the previous page or filters while the next one loads. */
export function Pager({ list, page, onPageChange }: { list: Paginated<unknown> | undefined; page: number; onPageChange: (page: number) => void }) {
  const totalPages = list ? Math.max(1, Math.ceil(list.total / list.pageSize)) : 1

  // A filtered list gets shorter as its entries change, which can leave the page shown past its end.
  const pastEnd = list?.page === page && page > totalPages
  useEffect(() => {
    if (pastEnd) onPageChange(totalPages)
  }, [pastEnd, totalPages, onPageChange])

  if (!list || list.total <= list.pageSize) return null
  return (
    <nav aria-label="Pages" className="mt-3 flex items-center justify-between text-[13px] text-muted-foreground">
      <span>
        Page {page} of {totalPages}
      </span>
      <div className="flex gap-2">
        <Button variant="outline" size="sm" disabled={page <= 1} onClick={() => onPageChange(page - 1)}>
          Previous
        </Button>
        <Button variant="outline" size="sm" disabled={page >= totalPages} onClick={() => onPageChange(page + 1)}>
          Next
        </Button>
      </div>
    </nav>
  )
}
