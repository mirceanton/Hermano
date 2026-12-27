import type { McpServerSummary, Profile } from "@hermano/shared"
import { Tabs } from "@base-ui/react/tabs"
import { useSearchParams } from "react-router"
import { FilterChips } from "@/components/filter-chips"
import { PageHeader } from "@/components/page-header"
import { SystemPrompt } from "@/components/profiles/system-prompt"
import { ToolPolicies, UnusedServers } from "@/components/profiles/tool-policies"
import { Skeleton } from "@/components/ui/skeleton"
import { useMcpServerStatuses, useProfiles } from "@/lib/queries"

const TAB = "-mb-px min-h-9.5 border-b-2 border-transparent py-2 font-semibold text-muted-foreground hover:text-foreground data-active:border-foreground data-active:text-foreground max-md:min-h-11"

function ProfileView({ profile, servers, unused, tab, onTabChange }: {
  profile: Profile
  servers: McpServerSummary[]
  unused: McpServerSummary[]
  tab: string
  onTabChange: (tab: string) => void
}) {
  const used = profile.mcpServers.flatMap(({ name }) => servers.find((server) => server.name === name) ?? [])
  const statuses = useMcpServerStatuses(used.map((server) => server.name))
  const isCounted = statuses.every((status) => status && status.status !== "checking")
  const toolCount = statuses.reduce(
    (sum, status) => (status?.status === "reachable" ? sum + status.tools.length + (status.fileEdits && status.fileEdits.missing.length === 0 ? 1 : 0) : sum),
    0,
  )

  return (
    <>
      <p className="mt-3 break-words text-muted-foreground">
        {profile.model} through {profile.llm}, with {profile.contextLimit.toLocaleString("en-US")} tokens of context.
        {profile.isDefault && " This is the default profile."}
      </p>
      <Tabs.Root value={tab} onValueChange={onTabChange}>
        <Tabs.List className="mt-3 flex gap-5 border-b" aria-label={`Profile ${profile.name}`}>
          <Tabs.Tab value="tools" className={TAB}>
            Tools{isCounted && ` ${toolCount}`}
          </Tabs.Tab>
          <Tabs.Tab value="prompt" className={TAB}>
            System prompt
          </Tabs.Tab>
        </Tabs.List>
        <Tabs.Panel value="tools" className="mt-3.5">
          <ToolPolicies profile={profile} servers={used} />
          {unused.length > 0 && <UnusedServers servers={unused} />}
        </Tabs.Panel>
        <Tabs.Panel value="prompt" className="mt-3.5">
          <SystemPrompt prompt={profile.systemPrompt} />
        </Tabs.Panel>
      </Tabs.Root>
    </>
  )
}

export function ProfilesPage() {
  const { data, isPending, error } = useProfiles()
  const [searchParams, setSearchParams] = useSearchParams()

  const profiles = data?.profiles.toSorted((a, b) => Number(b.isDefault) - Number(a.isDefault)) ?? []
  const profile = profiles.find(({ name }) => name === searchParams.get("profile")) ?? profiles[0]
  const unused = data?.mcpServers.filter((server) => !data.profiles.some((p) => p.mcpServers.some((s) => s.name === server.name))) ?? []

  function setParam(name: string, value: string | null) {
    setSearchParams(
      (params) => {
        if (value === null) params.delete(name)
        else params.set(name, value)
        return params
      },
      { replace: true },
    )
  }

  return (
    <div>
      <PageHeader title="Profiles" description="Everything here comes from the config file. To change it, edit the file and restart Hermano." />

      {isPending && <Skeleton className="h-60" />}
      {error && (
        <p role="alert" className="text-critical">
          Couldn't load the profiles: {error.message}
        </p>
      )}

      {data && !data.configured && (
        <p className="text-muted-foreground">
          No config file is set. Point <code className="text-[13px] text-foreground">HERMANO_CONFIG_FILE</code> at a YAML file to define profiles.
        </p>
      )}
      {data?.configured && profiles.length === 0 && <p className="text-muted-foreground">The config file defines no profiles yet.</p>}

      {profile ? (
        <>
          <FilterChips
            label="Profile"
            options={profiles.map(({ name, isDefault }) => ({ value: name, label: isDefault && profiles.length > 1 ? `${name} (default)` : name }))}
            value={profile.name}
            onChange={(name) => setParam("profile", name)}
          />
          <ProfileView
            key={profile.name}
            profile={profile}
            servers={data?.mcpServers ?? []}
            unused={unused}
            tab={searchParams.get("tab") === "prompt" ? "prompt" : "tools"}
            onTabChange={(tab) => setParam("tab", tab === "prompt" ? tab : null)}
          />
        </>
      ) : (
        unused.length > 0 && <UnusedServers servers={unused} />
      )}
    </div>
  )
}
