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

/** Renders a delegation's free-text postmortem/report, or an agent's message, with minimal markdown styling. Links, bare URLs included, are clickable. */
export function SummaryMarkdown({ text }: { text: string }) {
  return (
    <div className="flex flex-col gap-2 text-sm leading-relaxed [&_a]:text-primary [&_a]:underline [&_code]:rounded [&_code]:bg-muted [&_code]:px-1 [&_code]:py-0.5 [&_code]:text-xs [&_h1]:font-heading [&_h1]:text-base [&_h1]:font-semibold [&_h2]:font-heading [&_h2]:text-base [&_h2]:font-semibold [&_h3]:font-semibold [&_ol]:list-decimal [&_ol]:pl-5 [&_p]:leading-relaxed [&_strong]:font-semibold [&_ul]:list-disc [&_ul]:pl-5">
      <ReactMarkdown
        components={{
          a: ({ node: _node, ...props }) => <a {...props} target="_blank" rel="noopener noreferrer" />,
        }}
      >
        {linkifyBareUrls(text)}
      </ReactMarkdown>
    </div>
  )
}
