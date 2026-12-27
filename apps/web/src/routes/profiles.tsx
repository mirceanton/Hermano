import type { FileEditsSummary, McpServerSummary, McpToolSummary, Profile, ToolPolicy, ToolPolicySetting } from "@hermano/shared"
import { RefreshCw, TriangleAlert } from "lucide-react"
import type { ReactNode } from "react"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Skeleton } from "@/components/ui/skeleton"
import { useMcpServerStatus, useProfiles, useRecheckMcpServer } from "@/lib/queries"

const POLICY_VARIANT = { allow: "default", ask: "secondary", deny: "destructive" } as const

const AUTH_LABEL = { none: "no auth", bearer: "bearer token", headers: "custom headers", oauth: "OAuth2 client credentials" } as const

function PolicyBadge({ policy }: { policy: ToolPolicy }) {
  return <Badge variant={POLICY_VARIANT[policy]}>{policy}</Badge>
}

/** A tool's policy or, if it depends on the arguments, its rules in the order they are tried. */
function PolicySetting({ setting }: { setting: ToolPolicySetting }) {
  if (typeof setting === "string") return <PolicyBadge policy={setting} />
  return (
    <ol className="flex min-w-48 flex-col gap-1.5">
      {setting.map(({ when, policy }, i) => (
        <li key={i} className="flex items-start gap-2">
          <PolicyBadge policy={policy} />
          <span className="flex flex-col">
            {Object.entries(when).map(([argument, pattern]) => (
              <code key={argument} className="text-xs break-all whitespace-pre-wrap">
                {argument}: {pattern || '""'}
              </code>
            ))}
          </span>
        </li>
      ))}
      <li className="flex items-start gap-2 text-xs text-muted-foreground">
        <PolicyBadge policy="deny" />
        any other arguments
      </li>
    </ol>
  )
}

/** A server's tools; the policy column is only shown for a server used by a profile. */
function ToolTable({ tools, profile }: { tools: McpToolSummary[]; profile?: Profile }) {
  if (tools.length === 0) return <p className="text-sm text-muted-foreground">This server offers no tools.</p>
  return (
    <div className="overflow-x-auto rounded-lg border">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b bg-muted/50 text-left text-xs text-muted-foreground uppercase">
            <th className="px-3 py-2 font-medium">Tool</th>
            <th className="px-3 py-2 font-medium">Description</th>
            {profile && <th className="px-3 py-2 font-medium">Policy</th>}
          </tr>
        </thead>
        <tbody>
          {tools.map((tool) => (
            <tr key={tool.name} className="border-b align-top last:border-b-0">
              <td className="px-3 py-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  <code className="text-xs">{tool.name}</code>
                  {tool.readOnly && (
                    <Badge variant="outline" title="Claimed by the server; it doesn't affect the policy">
                      read-only
                    </Badge>
                  )}
                </div>
              </td>
              <td className="px-3 py-2 text-muted-foreground">
                <p className="line-clamp-2 min-w-40" title={tool.description}>
                  {tool.description || "—"}
                </p>
              </td>
              {profile && (
                <td className="px-3 py-2">
                  <PolicySetting setting={tool.policies[profile.name] ?? profile.defaultPolicy} />
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

/** Hermano's own tool for exact edits, which isn't among the server's. */
function FileEdits({ edits, profile }: { edits: FileEditsSummary; profile?: Profile }) {
  if (edits.missing.length > 0) {
    return <p className="text-sm break-words text-destructive">The config file turns on file edits, but this server doesn't have the tools for it, or they can't be used: {edits.missing.join(", ")}</p>
  }
  return (
    <div className="flex flex-wrap items-start gap-x-3 gap-y-1.5 rounded-lg border px-3 py-2 text-sm">
      <code className="text-xs leading-5">{edits.name}</code>
      <span className="text-muted-foreground">
        Hermano's own tool for exact edits of files, using <code className="text-xs">{edits.read}</code>, whose policy applies as well, and <code className="text-xs">{edits.write}</code>
      </span>
      {profile && <PolicySetting setting={edits.policies[profile.name] ?? "deny"} />}
    </div>
  )
}

function McpServerSection({ server, profile }: { server: McpServerSummary; profile?: Profile }) {
  const { data, error } = useMcpServerStatus(server.name)
  const recheck = useRecheckMcpServer(server.name)

  const problem = data?.status === "unreachable" ? data.error : (recheck.error ?? error)?.message
  const checking = !problem && data?.status !== "reachable"
  const tools = data?.status === "reachable" ? data.tools : undefined
  const exceptions = profile?.mcpServers.find((s) => s.name === server.name)?.toolPolicies ?? {}
  const omitted = data?.status === "reachable" ? data.omittedTools : []
  const unmatched = tools ? Object.keys(exceptions).filter((name) => ![...tools, ...omitted].some((tool) => tool.name === name)) : []

  return (
    <section className="flex flex-col gap-2" aria-label={`MCP server ${server.name}`}>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <h3 className="text-sm font-medium">{server.name}</h3>
        {checking ? (
          <Badge variant="outline">connecting…</Badge>
        ) : (
          <Badge variant={problem ? "destructive" : "default"}>{problem ? "unreachable" : "reachable"}</Badge>
        )}
        <span className="text-xs break-all text-muted-foreground">
          {server.url} · {AUTH_LABEL[server.authType]}
        </span>
        <Button
          variant="ghost"
          size="icon-sm"
          className="ml-auto"
          aria-label={`Check ${server.name} again`}
          disabled={checking || recheck.isPending}
          onClick={() => recheck.mutate()}
        >
          <RefreshCw className={checking || recheck.isPending ? "size-3.5 animate-spin" : "size-3.5"} />
        </Button>
      </div>
      {checking && <Skeleton className="h-10" />}
      {problem && <p className="text-sm break-words text-destructive">{problem}</p>}
      {tools && (tools.length > 0 || omitted.length === 0) && <ToolTable tools={tools} profile={profile} />}
      {data?.status === "reachable" && data.fileEdits && <FileEdits edits={data.fileEdits} profile={profile} />}
      {omitted.length > 0 && (
        <p className="text-sm break-words text-destructive">
          {omitted.length === 1 ? "1 tool can't be used" : `${omitted.length} tools can't be used`}, because a name contains a configured credential:{" "}
          {omitted.map(({ name, reason }) => (reason === "name" ? name : `${name} (in a parameter's name)`)).join(", ")}
        </p>
      )}
      {unmatched.length > 0 && (
        <p className="text-sm text-destructive">
          The config file sets a policy for tools this server doesn't have{omitted.length > 0 && ", or that can't be used"}: {unmatched.join(", ")}
        </p>
      )}
    </section>
  )
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="mt-0.5 text-sm">{children}</dd>
    </div>
  )
}

function ProfileCard({ profile, servers }: { profile: Profile; servers: McpServerSummary[] }) {
  const used = profile.mcpServers.flatMap(({ name }) => servers.find((server) => server.name === name) ?? [])
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <h2>{profile.name}</h2>
          {profile.isDefault && <Badge variant="secondary">default</Badge>}
        </CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-5">
        <dl className="flex flex-wrap gap-x-10 gap-y-3">
          <Fact label="Model">{profile.model}</Fact>
          <Fact label="Context limit">{profile.contextLimit.toLocaleString("en-US")} tokens</Fact>
          <Fact label="LLM connection">{profile.llm}</Fact>
          <Fact label="Default policy">
            <PolicyBadge policy={profile.defaultPolicy} />
          </Fact>
        </dl>
        <div>
          <p className="text-xs text-muted-foreground">System prompt</p>
          <pre className="mt-1 max-h-60 overflow-y-auto rounded-lg bg-muted p-3 font-sans text-sm break-words whitespace-pre-wrap">
            {profile.systemPrompt}
          </pre>
        </div>
        {used.length === 0 && <p className="text-sm text-muted-foreground">This profile uses no MCP servers.</p>}
        {used.map((server) => (
          <McpServerSection key={server.name} server={server} profile={profile} />
        ))}
      </CardContent>
    </Card>
  )
}

export function ProfilesPage() {
  const { data, isPending, error } = useProfiles()

  const unused = data?.mcpServers.filter((server) => !data.profiles.some((p) => p.mcpServers.some((s) => s.name === server.name))) ?? []

  return (
    <div>
      <div className="mb-6">
        <h1 className="text-xl font-semibold">Profiles</h1>
        <p className="mt-1 max-w-lg text-sm text-muted-foreground">
          The LLM, prompt, MCP servers and tool policies defined in the config file. They are read-only here: edit the file and
          restart Hermano to change them.
        </p>
      </div>

      {isPending && <Skeleton className="h-60" />}

      {error && (
        <Alert variant="destructive">
          <TriangleAlert />
          <AlertTitle>Couldn't load the profiles</AlertTitle>
          <AlertDescription>{error.message}</AlertDescription>
        </Alert>
      )}

      {data && !data.configured && (
        <p className="text-sm text-muted-foreground">
          No config file is set. Point <code className="rounded bg-muted px-1 py-0.5">HERMANO_CONFIG_FILE</code> at a YAML file to
          define profiles.
        </p>
      )}
      {data?.configured && data.profiles.length === 0 && (
        <p className="mb-4 text-sm text-muted-foreground">The config file defines no profiles yet.</p>
      )}

      {data && (
        <div className="flex flex-col gap-4">
          {data.profiles.map((profile) => (
            <ProfileCard key={profile.name} profile={profile} servers={data.mcpServers} />
          ))}
          {unused.length > 0 && (
            <Card>
              <CardHeader>
                <CardTitle>
                  <h2>MCP servers not used by any profile</h2>
                </CardTitle>
              </CardHeader>
              <CardContent className="flex flex-col gap-5">
                {unused.map((server) => (
                  <McpServerSection key={server.name} server={server} />
                ))}
              </CardContent>
            </Card>
          )}
        </div>
      )}
    </div>
  )
}
