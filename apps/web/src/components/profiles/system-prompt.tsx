import { ChevronDown, ChevronUp } from "lucide-react"
import { memo, useDeferredValue, useEffect, useId, useMemo, useRef, useState, type FormEvent } from "react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Panel } from "@/components/ui/panel"
import { countWords, findAll, splitPrompt, type PromptSection, type TextRange } from "@/lib/prompt"
import { cn } from "@/lib/utils"

const NO_MATCHES: TextRange[] = []

/** Text with the matches within it marked. `offset` is where it starts in the prompt, which the matches count from. */
function Marked({ text, offset, matches, current }: { text: string; offset: number; matches: TextRange[]; current: TextRange | undefined }) {
  const parts = []
  let done = 0
  for (const match of matches) {
    const start = match.start - offset
    if (start < 0 || start >= text.length) continue
    parts.push(
      text.slice(done, start),
      <mark key={match.start} data-current={match === current || undefined} className="rounded-xs bg-warning-fill/35 text-foreground data-current:bg-warning-fill data-current:text-black">
        {text.slice(start, match.end - offset)}
      </mark>,
    )
    done = match.end - offset
  }
  parts.push(text.slice(done))
  return parts
}

const Section = memo(function Section({ id, section, matches, current }: { id: string; section: PromptSection; matches: TextRange[]; current: TextRange | undefined }) {
  const { heading, body, start, bodyStart } = section
  const Heading = `h${Math.min((heading?.level ?? 1) + 1, 6)}` as "h2"
  return (
    <section className="scroll-mt-41 border-t py-3.5 first:border-t-0 first:pt-0 md:scroll-mt-28 lg:scroll-mt-16" id={id}>
      {heading && (
        <Heading tabIndex={-1} className={cn("mb-1 font-semibold", heading.level <= 2 ? "text-[15px]" : "text-sm")}>
          <Marked text={heading.line} offset={start} matches={matches} current={current} />
        </Heading>
      )}
      <Marked text={body.replace(/\s+$/, "")} offset={bodyStart} matches={matches} current={current} />
    </section>
  )
})

function CopyButton({ text }: { text: string }) {
  const [result, setResult] = useState("")
  async function copy() {
    try {
      await navigator.clipboard.writeText(text)
      setResult("Copied")
    } catch {
      setResult("Couldn't copy: the browser doesn't allow it")
    }
  }
  return (
    <span className="flex items-center gap-3">
      <span role="status" className="text-[13px] text-muted-foreground">
        {result}
      </span>
      <Button variant="outline" size="sm" onClick={copy}>
        Copy prompt
      </Button>
    </span>
  )
}

/** A system prompt as written, with its headings as a table of contents and a search. */
export function SystemPrompt({ prompt }: { prompt: string }) {
  const idPrefix = useId()
  const contentRef = useRef<HTMLDivElement>(null)
  const [search, setSearch] = useState("")
  const [index, setIndex] = useState(0)

  const query = useDeferredValue(search.trim())
  const sections = useMemo(() => splitPrompt(prompt), [prompt])
  const words = useMemo(() => countWords(prompt), [prompt])
  const matches = useMemo(() => findAll(prompt, query), [prompt, query])
  const matchesBySection = useMemo(
    () =>
      sections.map(({ start }, i) => {
        const end = sections[i + 1]?.start ?? Infinity
        const own = matches.filter((match) => match.start >= start && match.start < end)
        return own.length > 0 ? own : NO_MATCHES
      }),
    [sections, matches],
  )
  const current = matches[index]
  const titled = sections.filter((section) => section.heading)
  const minLevel = Math.min(...titled.map(({ heading }) => heading!.level))

  useEffect(() => {
    if (current) contentRef.current?.querySelector("mark[data-current]")?.scrollIntoView({ block: "center" })
  }, [current])

  function step(by: number) {
    if (matches.length > 0) setIndex((index + by + matches.length) % matches.length)
  }

  function handleSubmit(e: FormEvent) {
    e.preventDefault()
    step(1)
  }

  function jump(i: number) {
    const section = document.getElementById(`${idPrefix}-${i}`)
    section?.scrollIntoView()
    section?.querySelector<HTMLElement>("[tabindex='-1']")?.focus({ preventScroll: true })
  }

  if (!prompt.trim()) return <p className="text-muted-foreground">This profile has no system prompt.</p>

  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <p className="text-[13px] text-muted-foreground">
          {words.toLocaleString("en-US")} {words === 1 ? "word" : "words"}
          {titled.length > 0 && `, ${titled.length} ${titled.length === 1 ? "section" : "sections"}`}
        </p>
        <CopyButton text={prompt} />
      </div>

      <form role="search" onSubmit={handleSubmit} className="sticky top-12 z-20 flex items-center gap-1 bg-background py-2 md:top-0">
        <Input
          type="search"
          className="mr-1 sm:max-w-75"
          aria-label="Search the prompt"
          placeholder="Search the prompt"
          value={search}
          onChange={(e) => {
            setSearch(e.target.value)
            setIndex(0)
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && e.shiftKey) {
              e.preventDefault()
              step(-1)
            }
          }}
        />
        {query && (
          <>
            <Button type="button" variant="ghost" size="icon" aria-label="Previous match" disabled={matches.length === 0} onClick={() => step(-1)}>
              <ChevronUp />
            </Button>
            <Button type="submit" variant="ghost" size="icon" aria-label="Next match" disabled={matches.length === 0}>
              <ChevronDown />
            </Button>
          </>
        )}
        <span role="status" className="text-[13px] whitespace-nowrap text-muted-foreground">
          {query && (matches.length > 0 ? `${index + 1} of ${matches.length}` : "No matches")}
        </span>
      </form>

      <div className={cn(titled.length > 0 && "lg:grid lg:grid-cols-[220px_minmax(0,1fr)] lg:items-start lg:gap-6")}>
        {titled.length > 0 && (
          <nav
            aria-label="Sections of the prompt"
            className="sticky top-27 z-10 mb-3 bg-background pb-2 max-lg:overflow-x-auto md:top-12.5 lg:max-h-[calc(100svh-5rem)] lg:overflow-y-auto"
          >
            <ul className="flex max-lg:w-max max-lg:gap-1.5 lg:flex-col">
              {sections.map(
                ({ heading }, i) =>
                  heading && (
                    <li key={i} style={{ "--indent": `${(heading.level - minLevel) * 12}px` } as React.CSSProperties} className="lg:pl-(--indent)">
                      <button
                        type="button"
                        onClick={() => jump(i)}
                        className="rounded-md text-left text-[13px] text-muted-foreground transition-colors hover:text-foreground max-lg:h-10 max-lg:max-w-60 max-lg:truncate max-lg:border max-lg:px-3 lg:w-full lg:px-2 lg:py-1 lg:break-words"
                      >
                        {heading.title}
                      </button>
                    </li>
                  ),
              )}
            </ul>
          </nav>
        )}
        <Panel>
          <div ref={contentRef} className="max-w-[75ch] break-words whitespace-pre-wrap">
            {sections.map((section, i) => {
              const own = matchesBySection[i] ?? NO_MATCHES
              return <Section key={section.start} id={`${idPrefix}-${i}`} section={section} matches={own} current={current && own.includes(current) ? current : undefined} />
            })}
          </div>
        </Panel>
      </div>
    </div>
  )
}
