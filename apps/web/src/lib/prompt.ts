export interface PromptSection {
  /** The heading's line as written, if the section starts with one. */
  heading?: { line: string; title: string; level: number }
  body: string
  /** Where the heading's line, or without one the body, starts in the prompt. */
  start: number
  /** Where the body starts. */
  bodyStart: number
}

export interface TextRange {
  start: number
  end: number
}

const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/
const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/

/** Splits a prompt at its markdown headings. Nothing is left out: the headings' lines and the bodies make up the whole text. */
export function splitPrompt(prompt: string): PromptSection[] {
  const sections: PromptSection[] = []
  let current: PromptSection = { body: "", start: 0, bodyStart: 0 }
  let fence: string | undefined
  let offset = 0

  function close(end: number) {
    current.body = prompt.slice(current.bodyStart, end)
    if (current.heading || current.body.trim()) sections.push(current)
  }

  for (const rawLine of prompt.split("\n")) {
    const line = rawLine.replace(/\r$/, "")
    const next = Math.min(offset + rawLine.length + 1, prompt.length)
    const [, marks = "", info = ""] = FENCE.exec(line) ?? []
    if (fence) {
      if (marks[0] === fence[0] && marks.length >= fence.length && !info.trim()) fence = undefined
    } else if (marks && !(marks.startsWith("`") && info.includes("`"))) {
      fence = marks
    } else {
      const heading = HEADING.exec(line)
      if (heading?.[1] && heading[2]) {
        close(offset)
        current = { heading: { line, title: heading[2], level: heading[1].length }, body: "", start: offset, bodyStart: next }
      }
    }
    offset = next
  }
  close(prompt.length)
  return sections
}

/** Where a text contains another, whatever the case. */
export function findAll(text: string, search: string): TextRange[] {
  if (!search) return []
  const pattern = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu")
  return Array.from(text.matchAll(pattern), (match) => ({ start: match.index, end: match.index + match[0].length }))
}

export function countWords(text: string): number {
  return text.match(/\S+/g)?.length ?? 0
}
