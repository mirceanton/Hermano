import { useEffect, useState } from "react"

const SEARCH_DELAY_MS = 300

/** What was typed into a search field, trimmed, once typing has paused: every change of it is a request. */
export function useSearchTerm(input: string): string {
  const [term, setTerm] = useState(input.trim())
  useEffect(() => {
    const timer = setTimeout(() => setTerm(input.trim()), SEARCH_DELAY_MS)
    return () => clearTimeout(timer)
  }, [input])
  return term
}

/** The page of a list that is shown, which is the first one again whenever one of the list's filters changes. */
export function usePage(...filters: string[]): [number, (page: number) => void] {
  const key = JSON.stringify(filters)
  const [page, setPage] = useState(1)
  const [pageKey, setPageKey] = useState(key)
  if (pageKey === key) return [page, setPage]
  // Set while rendering rather than in an effect, so that the old page of the new list is never requested.
  setPageKey(key)
  setPage(1)
  return [1, setPage]
}
