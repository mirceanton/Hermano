import { createContext, use } from "react"
import ReactMarkdown from "react-markdown"

// Code, which is left alone (fenced, or inline within a paragraph), or a URL up to whitespace or a closing bracket, not already part of a markdown link or autolink.
const CODE_OR_BARE_URL = /(?<!`)(`{3,})(?!`)[^]*?\1`*|(?<!`)(`{1,2})(?!`)(?:(?!\n[ \t]*\n)[^])*?(?<!`)\2(?!`)|(?<![(<[])https?:\/\/[^\s<>)\]]+/g
const TRAILING_PUNCTUATION = /[.,;:!?]+$/

/** Turns bare URLs into markdown autolinks, which react-markdown renders as links, leaving trailing punctuation outside. */
function linkifyBareUrls(text: string): string {
  return text.replace(CODE_OR_BARE_URL, (url) => {
    if (url.startsWith("`")) return url
    const trailing = TRAILING_PUNCTUATION.exec(url)?.[0] ?? ""
    return `<${url.slice(0, url.length - trailing.length)}>${trailing}`
  })
}

const InLink = createContext(false)

function MarkdownLink(props: React.ComponentProps<"a">) {
  return (
    <InLink value={true}>
      <a {...props} target="_blank" rel="noopener noreferrer" />
    </InLink>
  )
}

/** An image is only named and linked: loading it would send a request to an address that the text chose, without anyone clicking. */
function MarkdownImage({ alt, src }: { alt?: string | undefined; src?: unknown }) {
  const inLink = use(InLink)
  if (typeof src !== "string" || !src) return <>{alt}</>
  return (
    <>
      {alt} ({inLink ? src : <MarkdownLink href={src}>{src}</MarkdownLink>})
    </>
  )
}

/**
 * Renders a delegation's free-text postmortem/report, or an agent's message, with minimal markdown styling. Links, bare URLs included, are clickable.
 * The text may come from anyone, e.g. from an alert's labels, so nothing in it is loaded by itself.
 */
export function SummaryMarkdown({ text }: { text: string }) {
  return (
    <div className="flex min-w-0 flex-col gap-2 leading-normal wrap-anywhere [&_a]:underline [&_a]:underline-offset-[3px] [&_code]:font-mono [&_code]:text-[13px] [&_:is(h1,h2,h3,h4)]:font-semibold [&_li>:is(ol,ul)]:mt-1 [&_ol]:list-decimal [&_ol]:pl-5 [&_pre]:overflow-x-auto [&_pre]:rounded-md [&_pre]:bg-well [&_pre]:px-3 [&_pre]:py-2 [&_strong]:font-semibold [&_ul]:list-disc [&_ul]:pl-5">
      <ReactMarkdown
        components={{
          a: ({ node: _node, ...props }) => <MarkdownLink {...props} />,
          img: MarkdownImage,
        }}
      >
        {linkifyBareUrls(text)}
      </ReactMarkdown>
    </div>
  )
}
