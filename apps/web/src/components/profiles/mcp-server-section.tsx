import { escapeDeceptive, escapeDeceptiveProse, type McpServerSummary, type McpToolSummary, type Profile, type ToolPolicySetting, type ToolRule } from "@hermano/shared"
import { ChevronRight } from "lucide-react"
import { useId, useState, type ReactNode } from "react"
import { effectivePolicy, PolicyDisplay } from "@/components/profiles/policy"
import { Button } from "@/components/ui/button"
import { Panel } from "@/components/ui/panel"
import { Skeleton } from "@/components/ui/skeleton"
import { useMcpServerStatus, useRecheckMcpServer } from "@/lib/queries"
import { cn } from "@/lib/utils"

const AUTH_LABEL = { none: "no authentication", bearer: "bearer token", headers: "custom headers", oauth: "OAuth2 client credentials" } as const

/** Longer descriptions are cut to two lines until they are opened. */
const LONG_DESCRIPTION = 160

const ROW = "grid items-center gap-x-5 gap-y-1.5 border-t py-2 sm:grid-cols-[minmax(0,1fr)_auto]"

export function toolMatches(tool: McpToolSummary, query: string): boolean {
  return `${tool.name}\n${tool.description}`.toLowerCase().includes(query)
}

function Description({ text }: { text: string }) {
  const [open, setOpen] = useState(false)
  if (!text) return null
  const isLong = text.length > LONG_DESCRIPTION || text.trim().includes("\n")
  return (
    <div className="text-[13px] text-muted-foreground">
      <p className={cn("max-w-[90ch] break-words", open ? "whitespace-pre-wrap" : "line-clamp-2")}>{escapeDeceptiveProse(text)}</p>
      {isLong && (
        <Button variant="link" size="inline" className="text-[13px]" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? "Show less" : "Show all"}
        </Button>
      )}
    </div>
  )
}

function Conditions({ when }: { when: ToolRule["when"] }) {
  const conditions = Object.entries(when)
  if (conditions.length === 0) return "Any call"
  return conditions.map(([argument, pattern], i) => (
    <span key={argument}>
      {i === 0 ? "If " : " and "}
      <code className="break-all whitespace-pre-wrap text-foreground">
        {argument} = {pattern || '""'}
      </code>
    </span>
  ))
}

/** A tool and its policy or, if that depends on the arguments, its rules in the order they are tried. Without a setting there is no policy to show. */
function ToolRow({ name, note, setting, children }: { name: string; note?: ReactNode; setting?: ToolPolicySetting | undefined; children: ReactNode }) {
  const policy = setting && effectivePolicy(setting)
  return (
    <li>
      <div className={ROW}>
        <div className="min-w-0">
          <code className={cn("text-[13px] break-all", policy === "deny" && "text-muted-foreground line-through")}>{escapeDeceptive(name)}</code>
          {note}
          {children}
        </div>
        {policy === "mixed" ? <span className="text-[13px] text-muted-foreground">Depends on the call</span> : policy && <PolicyDisplay policy={policy} />}
      </div>
      {policy === "mixed" && Array.isArray(setting) && (
        <div className="ml-4.5 text-[13px] text-muted-foreground">
          <ol>
            {setting.map((rule, i) => (
              <li key={i} className={ROW}>
                <span className="min-w-0">
                  <Conditions when={rule.when} />
                </span>
                <PolicyDisplay policy={rule.policy} denyLabel="Refuse" />
              </li>
            ))}
          </ol>
          <p className="border-t py-2">Any other call is refused.</p>
        </div>
      )}
    </li>
  )
}

function Problem({ children }: { children: ReactNode }) {
  return <p className="border-t py-2 break-words text-critical">{children}</p>
}

function countPolicies(settings: ToolPolicySetting[]): string {
  const policies = settings.map(effectivePolicy)
  const count = (policy: ReturnType<typeof effectivePolicy>) => policies.filter((p) => p === policy).length
  const mixed = count("mixed")
  return `${count("allow")} allow, ${count("ask")} ask, ${count("deny")} hide${mixed > 0 ? `, ${mixed} mixed` : ""}`
}

interface McpServerSectionProps {
  server: McpServerSummary
  /** Whose policies to show. Without one, for a server no profile uses, there are none. */
  profile?: Profile
  /** Lower-case text the listed tools have to contain. */
  query?: string
  open: boolean
  onToggle: () => void
}

/** A server's state and tools. */
export function McpServerSection({ server, profile, query = "", open, onToggle }: McpServerSectionProps) {
  const id = useId()
  const { data, error } = useMcpServerStatus(server.name)
  const recheck = useRecheckMcpServer(server.name)

  const problem = data?.status === "unreachable" ? data.error : (recheck.error ?? error)?.message
  const checking = recheck.isPending || (!problem && data?.status !== "reachable")
  const reachable = data?.status === "reachable" ? data : undefined
  const { tools = [], omittedTools = [], fileEdits } = reachable ?? {}
  const shownTools = tools.filter((tool) => toolMatches(tool, query))

  const exceptions = profile?.mcpServers.find((s) => s.name === server.name)?.toolPolicies ?? {}
  const unmatched = reachable ? Object.keys(exceptions).filter((name) => ![...tools, ...omittedTools].some((tool) => tool.name === name)) : []
  const settingOf = (tool: McpToolSummary) => (profile ? (tool.policies[profile.name] ?? profile.defaultPolicy) : undefined)
  const editsSetting = profile && fileEdits ? (fileEdits.policies[profile.name] ?? "deny") : undefined
  const editsMissing = fileEdits !== undefined && fileEdits.missing.length > 0
  const hasWarnings = omittedTools.length > 0 || unmatched.length > 0 || editsMissing

  const settings = [...tools.map(settingOf), editsMissing ? undefined : editsSetting].filter((setting) => setting !== undefined)
  const counts = profile ? countPolicies(settings) : `${tools.length} ${tools.length === 1 ? "tool" : "tools"}`

  return (
    <Panel className="p-0" aria-labelledby={`${id}-name`}>
      <h2>
        <button
          type="button"
          aria-expanded={open}
          aria-controls={open ? `${id}-body` : undefined}
          onClick={onToggle}
          className="grid min-h-11 w-full grid-cols-[14px_minmax(0,1fr)] items-center gap-x-3 gap-y-0.5 rounded-xl px-3.5 py-2 text-left transition-colors hover:bg-muted/50 sm:grid-cols-[14px_minmax(0,1fr)_auto]"
        >
          <ChevronRight aria-hidden="true" className={cn("size-4 transition-transform", open && "rotate-90")} />
          <span className="min-w-0 break-words">
            <span id={`${id}-name`} className="font-semibold">
              {server.name}
            </span>{" "}
            {checking ? (
              <span className="text-[13px] text-muted-foreground">Checking…</span>
            ) : (
              <span className={cn("text-[13px]", problem ? "text-critical" : "text-success")}>{problem ? "Can't be reached" : "Reachable"}</span>
            )}
          </span>
          {reachable && (
            <span className="text-[13px] text-muted-foreground max-sm:col-start-2">
              {hasWarnings && <span className="text-warning">Has warnings. </span>}
              {counts}
            </span>
          )}
        </button>
      </h2>
      {open && (
        <div id={`${id}-body`} className="border-t pr-3.5 pb-1 pl-3.5 sm:pl-10.5">
          <div className="flex flex-wrap items-center justify-between gap-x-4 py-1.5 text-[13px] text-muted-foreground">
            <span className="min-w-0 break-all">
              {server.url}, {AUTH_LABEL[server.authType]}
            </span>
            <span className="flex items-center">
              <span role="status" className="not-empty:mr-3">{recheck.isSuccess && `Checked at ${new Date(recheck.submittedAt).toLocaleTimeString()}`}</span>
              <Button variant="link" size="inline" className="text-[13px]" aria-label={`Check ${server.name} again`} disabled={checking} onClick={() => recheck.mutate()}>
                Check again
              </Button>
            </span>
          </div>
          {problem && (
            <Problem>
              {problem}
              {!reachable && <span className="block text-[13px] text-muted-foreground">Its tools can't be listed now.</span>}
            </Problem>
          )}
          {!reachable && !problem && <Skeleton className="mb-3 h-10" />}
          {omittedTools.length > 0 && (
            <Problem>
              {omittedTools.length === 1 ? "1 tool can't be used" : `${omittedTools.length} tools can't be used`}, because a name contains a configured credential:{" "}
              {omittedTools.map(({ name, reason }) => (reason === "name" ? name : `${name} (in a parameter's name)`)).join(", ")}
            </Problem>
          )}
          {unmatched.length > 0 && (
            <Problem>
              The config file sets a policy for tools this server doesn't have{omittedTools.length > 0 && ", or that can't be used"}: {unmatched.join(", ")}
            </Problem>
          )}
          {editsMissing && (
            <Problem>The config file turns on file edits, but this server doesn't have the tools for it, or they can't be used: {fileEdits.missing.join(", ")}</Problem>
          )}
          {reachable && tools.length === 0 && omittedTools.length === 0 && <p className="border-t py-2 text-muted-foreground">This server offers no tools.</p>}
          <ul>
            {shownTools.map((tool) => (
              <ToolRow
                key={tool.name}
                name={tool.name}
                setting={settingOf(tool)}
                note={
                  tool.readOnly && (
                    <span className="ml-1.5 text-[13px] text-muted-foreground" title="Claimed by the server; it doesn't affect the policy">
                      read-only
                    </span>
                  )
                }
              >
                <Description text={tool.description} />
              </ToolRow>
            ))}
            {fileEdits && !editsMissing && query === "" && (
              <ToolRow name={fileEdits.name} setting={editsSetting}>
                <p className="text-[13px] text-muted-foreground">
                  Hermano's own tool for exact edits of files, using <code className="text-xs">{fileEdits.read}</code>, whose policy applies as well, and{" "}
                  <code className="text-xs">{fileEdits.write}</code>
                </p>
              </ToolRow>
            )}
          </ul>
        </div>
      )}
    </Panel>
  )
}
