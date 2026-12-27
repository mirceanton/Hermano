import type { McpServerSummary, Profile } from "@hermano/shared"
import { useState } from "react"
import { McpServerSection, toolMatches } from "@/components/profiles/mcp-server-section"
import { PolicyDisplay } from "@/components/profiles/policy"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { useMcpServerStatuses } from "@/lib/queries"

/** Which sections differ from how they start out, by server name. */
type Toggled = Record<string, boolean>

/** What the agent may do with the tools of each MCP server of a profile. */
export function ToolPolicies({ profile, servers }: { profile: Profile; servers: McpServerSummary[] }) {
  const [search, setSearch] = useState("")
  const [toggled, setToggled] = useState<Toggled>({})
  const [toggledInSearch, setToggledInSearch] = useState<Toggled>({})
  const statuses = useMcpServerStatuses(servers.map((server) => server.name))

  const query = search.trim().toLowerCase()
  const searching = query !== ""
  const sections = servers.flatMap((server, i) => {
    const status = statuses[i]
    if (searching && !(status?.status === "reachable" && status.tools.some((tool) => toolMatches(tool, query)))) return []
    return { server, open: searching ? !toggledInSearch[server.name] : (i === 0) !== (toggled[server.name] ?? false) }
  })
  const allSearched = statuses.every((status) => status?.status === "reachable")

  function changeSearch(value: string) {
    setSearch(value)
    setToggledInSearch({})
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-x-7 gap-y-3">
        <Input type="search" className="max-w-75" aria-label="Find a tool" placeholder="Find a tool" value={search} onChange={(e) => changeSearch(e.target.value)} />
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
          Tools a server adds later
          <PolicyDisplay policy={profile.defaultPolicy} />
        </div>
      </div>
      <p className="text-[13px] text-muted-foreground">
        <b className="font-semibold">Allow</b> runs without asking. <b className="font-semibold">Ask</b> waits for your approval. <b className="font-semibold">Hide</b> leaves the tool
        out, so the agent doesn't know it exists.
      </p>
      {servers.length === 0 && <p className="text-muted-foreground">This profile uses no MCP servers.</p>}
      {sections.map(({ server, open }) => (
        <McpServerSection
          key={server.name}
          server={server}
          profile={profile}
          query={query}
          open={open}
          onToggle={() => (searching ? setToggledInSearch : setToggled)((current) => ({ ...current, [server.name]: !current[server.name] }))}
        />
      ))}
      <div role="status">
        {searching && servers.length > 0 && sections.length === 0 && (
          <p className="py-4">
            No tool matches “{search.trim()}”.{" "}
            <Button variant="link" size="inline" onClick={() => changeSearch("")}>
              Clear search
            </Button>
          </p>
        )}
        {searching && !allSearched && <p className="text-[13px] text-muted-foreground">Only servers that can be reached are searched.</p>}
      </div>
    </div>
  )
}

export function UnusedServers({ servers }: { servers: McpServerSummary[] }) {
  const [open, setOpen] = useState<Toggled>({})
  return (
    <section className="mt-8 flex flex-col gap-3">
      <h2 className="text-[15px] font-semibold">MCP servers no profile uses</h2>
      {servers.map((server) => (
        <McpServerSection
          key={server.name}
          server={server}
          open={open[server.name] ?? false}
          onToggle={() => setOpen((current) => ({ ...current, [server.name]: !current[server.name] }))}
        />
      ))}
    </section>
  )
}
