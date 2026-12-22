import type { Agent, SettingsResponse } from "@hermano/shared"
import { Pencil, Plus, Trash2 } from "lucide-react"
import { useEffect, useId, useState, type FormEvent, type ReactNode } from "react"
import { AgentDialog } from "@/components/agent-dialog"
import { TemplateEditor } from "@/components/template-editor"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Skeleton } from "@/components/ui/skeleton"
import { useAgents, useDeleteAgent, useSettings, useUpdateAgent, useUpdateSettings } from "@/lib/queries"

function EnvCaption({ envVar }: { envVar: string }) {
  return (
    <p className="text-xs text-muted-foreground">
      Set via <code className="rounded bg-muted px-1 py-0.5">{envVar}</code>
    </p>
  )
}

function Field({ label, htmlFor, children, caption }: { label: string; htmlFor: string; children: ReactNode; caption?: ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={htmlFor} className="text-sm font-medium">
        {label}
      </label>
      {children}
      {caption}
    </div>
  )
}

interface SecretFieldProps {
  id: string
  label: string
  isSet: boolean
  locked: boolean
  envVar?: string
  value: string
  clearing: boolean
  onChange: (value: string) => void
  onClear: () => void
}

function SecretField({ id, label, isSet, locked, envVar, value, clearing, onChange, onClear }: SecretFieldProps) {
  return (
    <Field
      label={label}
      htmlFor={id}
      caption={
        locked && envVar ? (
          <EnvCaption envVar={envVar} />
        ) : clearing ? (
          <p className="text-xs text-destructive">Will be cleared on save.</p>
        ) : undefined
      }
    >
      <div className="flex gap-2">
        <Input
          id={id}
          type="password"
          autoComplete="off"
          disabled={locked}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={isSet ? "•••••••• (configured — leave blank to keep)" : "Not set"}
        />
        {isSet && !locked && (
          <Button type="button" variant="ghost" size="sm" onClick={onClear}>
            Clear
          </Button>
        )}
      </div>
    </Field>
  )
}

function SavedNote({ show }: { show: boolean }) {
  if (!show) return null
  return <span className="text-sm text-muted-foreground">Saved</span>
}

function GeneralSection({ general }: { general: SettingsResponse["general"] }) {
  const idPrefix = useId()
  const updateSettings = useUpdateSettings()

  const [publicUrl, setPublicUrl] = useState(general.publicUrl.value)
  const [saved, setSaved] = useState(false)

  useEffect(() => {
    setPublicUrl(general.publicUrl.value)
  }, [general.publicUrl.value])

  function handleSubmit(e: FormEvent) {
    e.preventDefault()
    updateSettings.mutate({ publicUrl: publicUrl.trim() === "" ? null : publicUrl }, { onSuccess: () => setSaved(true) })
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>General</CardTitle>
        <CardDescription>Where Hermano itself is reachable — used to build links back into the dashboard.</CardDescription>
      </CardHeader>
      <CardContent>
        <form onSubmit={handleSubmit} className="flex flex-col gap-4">
          <Field
            label="Public URL"
            htmlFor={`${idPrefix}-public-url`}
            caption={
              general.publicUrl.locked ? (
                <EnvCaption envVar="HERMANO_PUBLIC_URL" />
              ) : (
                <p className="text-xs text-muted-foreground">
                  Used to build the "View in Hermano" link in Pushover notifications, and as the OIDC redirect default. Defaults to
                  this server's own <code className="rounded bg-muted px-1 py-0.5">http://127.0.0.1:&lt;port&gt;</code> origin when
                  left empty, which is only reachable from the server itself.
                </p>
              )
            }
          >
            <Input
              id={`${idPrefix}-public-url`}
              type="url"
              disabled={general.publicUrl.locked}
              value={publicUrl}
              onChange={(e) => {
                setPublicUrl(e.target.value)
                setSaved(false)
              }}
              placeholder="https://hermano.example.com"
            />
          </Field>

          {updateSettings.isError && <p className="text-sm text-destructive">{updateSettings.error.message}</p>}

          <div className="flex items-center gap-3">
            <Button type="submit" disabled={updateSettings.isPending || general.publicUrl.locked}>
              Save
            </Button>
            <SavedNote show={saved} />
          </div>
        </form>
      </CardContent>
    </Card>
  )
}

function DispatchSection({ agent }: { agent: SettingsResponse["agent"] }) {
  const idPrefix = useId()
  const updateSettings = useUpdateSettings()

  const [dispatchTimeoutMs, setDispatchTimeoutMs] = useState(String(agent.dispatchTimeoutMs.value))
  const [awaitingInputTimeoutMs, setAwaitingInputTimeoutMs] = useState(String(agent.awaitingInputTimeoutMs.value))
  const [pollIntervalMs, setPollIntervalMs] = useState(String(agent.pollIntervalMs.value))
  const [saved, setSaved] = useState(false)

  useEffect(() => {
    setDispatchTimeoutMs(String(agent.dispatchTimeoutMs.value))
    setAwaitingInputTimeoutMs(String(agent.awaitingInputTimeoutMs.value))
    setPollIntervalMs(String(agent.pollIntervalMs.value))
  }, [agent.dispatchTimeoutMs.value, agent.awaitingInputTimeoutMs.value, agent.pollIntervalMs.value])

  function markDirty() {
    setSaved(false)
  }

  function handleSubmit(e: FormEvent) {
    e.preventDefault()
    updateSettings.mutate(
      {
        ...(!agent.dispatchTimeoutMs.locked && { dispatchTimeoutMs: Number(dispatchTimeoutMs) }),
        ...(!agent.awaitingInputTimeoutMs.locked && { awaitingInputTimeoutMs: Number(awaitingInputTimeoutMs) }),
        ...(!agent.pollIntervalMs.locked && { pollIntervalMs: Number(pollIntervalMs) }),
      },
      { onSuccess: () => setSaved(true) },
    )
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Dispatch</CardTitle>
        <CardDescription>How long Hermano waits for an agent's task to finish, and how often it checks on it. These apply to every agent.</CardDescription>
      </CardHeader>
      <CardContent>
        <form onSubmit={handleSubmit} className="flex flex-col gap-4">
          <div className="grid grid-cols-2 gap-4">
            <Field
              label="Dispatch timeout (ms)"
              htmlFor={`${idPrefix}-timeout`}
              caption={agent.dispatchTimeoutMs.locked ? <EnvCaption envVar="HERMANO_DISPATCH_TIMEOUT_MS" /> : undefined}
            >
              <Input
                id={`${idPrefix}-timeout`}
                type="number"
                min={1}
                disabled={agent.dispatchTimeoutMs.locked}
                value={dispatchTimeoutMs}
                onChange={(e) => {
                  setDispatchTimeoutMs(e.target.value)
                  markDirty()
                }}
              />
            </Field>
            <Field
              label="Awaiting-input timeout (ms)"
              htmlFor={`${idPrefix}-awaiting`}
              caption={
                agent.awaitingInputTimeoutMs.locked ? (
                  <EnvCaption envVar="HERMANO_AWAITING_INPUT_TIMEOUT_MS" />
                ) : (
                  "How long an agent may wait for your reply before its task is cancelled."
                )
              }
            >
              <Input
                id={`${idPrefix}-awaiting`}
                type="number"
                min={1}
                disabled={agent.awaitingInputTimeoutMs.locked}
                value={awaitingInputTimeoutMs}
                onChange={(e) => {
                  setAwaitingInputTimeoutMs(e.target.value)
                  markDirty()
                }}
              />
            </Field>
            <Field
              label="Poll interval (ms)"
              htmlFor={`${idPrefix}-poll`}
              caption={agent.pollIntervalMs.locked ? <EnvCaption envVar="HERMANO_POLL_INTERVAL_MS" /> : undefined}
            >
              <Input
                id={`${idPrefix}-poll`}
                type="number"
                min={1}
                disabled={agent.pollIntervalMs.locked}
                value={pollIntervalMs}
                onChange={(e) => {
                  setPollIntervalMs(e.target.value)
                  markDirty()
                }}
              />
            </Field>
          </div>

          {updateSettings.isError && <p className="text-sm text-destructive">{updateSettings.error.message}</p>}

          <div className="flex items-center gap-3">
            <Button type="submit" disabled={updateSettings.isPending}>
              Save
            </Button>
            <SavedNote show={saved} />
          </div>
        </form>
      </CardContent>
    </Card>
  )
}

function authSummary(auth: Agent["auth"]): string {
  if (auth.type === "bearer") return "Bearer token"
  if (auth.type === "headers") return `Headers: ${auth.headerNames.join(", ")}`
  if (auth.type === "oauth") return `OAuth client credentials (${auth.clientId})`
  return "None"
}

function AgentsSection() {
  const { data: agents, isPending } = useAgents()
  const updateAgent = useUpdateAgent()
  const deleteAgent = useDeleteAgent()
  const [editing, setEditing] = useState<Agent | "new" | null>(null)
  const hasEnvAgent = agents?.some((agent) => agent.isEnv) ?? false

  return (
    <Card>
      <CardHeader>
        <CardTitle>Agents</CardTitle>
        <CardDescription>
          A2A agents that alerts are delegated to, each identified by the URL of its agent card. Exactly one is the <strong>default</strong>:
          it handles rules that don't pick an agent, and manual delegations.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {isPending && <Skeleton className="h-10" />}

        {agents && agents.length === 0 && (
          <p className="text-sm text-muted-foreground">
            No agents yet — alerts that match a rule will fail to dispatch until you add one (or set{" "}
            <code className="rounded bg-muted px-1 py-0.5">HERMANO_AGENT_URL</code>).
          </p>
        )}

        {agents && agents.length > 0 && (
          <div className="overflow-x-auto rounded-xl border">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b bg-muted/50 text-left text-xs text-muted-foreground uppercase">
                  <th className="px-3 py-2 font-medium">Name</th>
                  <th className="px-3 py-2 font-medium">Agent card URL</th>
                  <th className="px-3 py-2 font-medium">Auth</th>
                  <th className="px-3 py-2 font-medium"></th>
                </tr>
              </thead>
              <tbody>
                {agents.map((agent) => (
                  <tr key={agent.id} className="border-b last:border-b-0">
                    <td className="px-3 py-2 font-medium">
                      <div className="flex flex-wrap items-center gap-2">
                        {agent.name}
                        {agent.isDefault && <Badge>default</Badge>}
                        {agent.isEnv && <Badge variant="outline">env</Badge>}
                      </div>
                    </td>
                    <td className="px-3 py-2 break-all text-muted-foreground">{agent.cardUrl}</td>
                    <td className="px-3 py-2 text-muted-foreground">{authSummary(agent.auth)}</td>
                    <td className="px-3 py-2">
                      {agent.isEnv ? (
                        <p className="text-right text-xs text-muted-foreground">
                          Set via <code className="rounded bg-muted px-1 py-0.5">HERMANO_AGENT_URL</code>
                        </p>
                      ) : (
                        <div className="flex justify-end gap-1">
                          {!agent.isDefault && !hasEnvAgent && (
                            <Button
                              variant="outline"
                              size="sm"
                              disabled={updateAgent.isPending}
                              onClick={() => updateAgent.mutate({ id: agent.id, patch: { isDefault: true } })}
                            >
                              Make default
                            </Button>
                          )}
                          <Button variant="secondary" size="icon-sm" aria-label={`Edit ${agent.name}`} onClick={() => setEditing(agent)}>
                            <Pencil className="size-3.5" />
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon-sm"
                            aria-label={`Delete ${agent.name}`}
                            className="text-destructive hover:bg-destructive/10"
                            onClick={() => {
                              if (window.confirm(`Delete the "${agent.name}" agent?`)) deleteAgent.mutate(agent.id)
                            }}
                          >
                            <Trash2 className="size-3.5" />
                          </Button>
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {/* e.g. "agent is still used by rule: crashloops", or "the default agent can't be deleted". */}
        {deleteAgent.isError && <p className="text-sm text-destructive">{deleteAgent.error.message}</p>}
        {updateAgent.isError && <p className="text-sm text-destructive">{updateAgent.error.message}</p>}

        <div>
          <Button type="button" variant="outline" onClick={() => setEditing("new")}>
            <Plus className="size-4" /> Add agent
          </Button>
        </div>
      </CardContent>

      {editing && (
        <AgentDialog
          key={editing === "new" ? "new" : editing.id}
          open
          onOpenChange={(open) => !open && setEditing(null)}
          agent={editing === "new" ? undefined : editing}
        />
      )}
    </Card>
  )
}

function OidcSection({ oidc }: { oidc: SettingsResponse["oidc"] }) {
  const idPrefix = useId()
  const updateSettings = useUpdateSettings()

  const [issuerUrl, setIssuerUrl] = useState(oidc.issuerUrl)
  const [clientId, setClientId] = useState(oidc.clientId)
  const [redirectUrl, setRedirectUrl] = useState(oidc.redirectUrl)
  const [clientSecretInput, setClientSecretInput] = useState("")
  const [clearClientSecret, setClearClientSecret] = useState(false)
  const [saved, setSaved] = useState(false)

  useEffect(() => {
    setIssuerUrl(oidc.issuerUrl)
    setClientId(oidc.clientId)
    setRedirectUrl(oidc.redirectUrl)
    setClientSecretInput("")
    setClearClientSecret(false)
  }, [oidc.issuerUrl, oidc.clientId, oidc.redirectUrl])

  function markDirty() {
    setSaved(false)
  }

  function handleSubmit(e: FormEvent) {
    e.preventDefault()
    updateSettings.mutate(
      {
        oidcIssuerUrl: issuerUrl,
        oidcClientId: clientId,
        oidcRedirectUrl: redirectUrl,
        ...(clearClientSecret && { oidcClientSecret: null }),
        ...(!clearClientSecret && clientSecretInput && { oidcClientSecret: clientSecretInput }),
      },
      { onSuccess: () => setSaved(true) },
    )
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Single Sign-On (OIDC)</CardTitle>
        <CardDescription>
          Gate the dashboard behind your identity provider. <strong>Saving here requires restarting Hermano to take effect</strong> —
          this mirrors setting the equivalent environment variables. A misconfiguration can lock you out of the dashboard until it's
          fixed (edit the database directly, or set the <code className="rounded bg-muted px-1 py-0.5">OIDC_*</code> env vars, which
          always take priority over these fields).
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form onSubmit={handleSubmit} className="flex flex-col gap-4">
          <Field label="Issuer URL" htmlFor={`${idPrefix}-issuer`} caption={oidc.locked ? <EnvCaption envVar="OIDC_ISSUER_URL" /> : undefined}>
            <Input
              id={`${idPrefix}-issuer`}
              type="url"
              disabled={oidc.locked}
              value={issuerUrl}
              onChange={(e) => {
                setIssuerUrl(e.target.value)
                markDirty()
              }}
              placeholder="https://auth.example.com"
            />
          </Field>

          <Field label="Client ID" htmlFor={`${idPrefix}-client`} caption={oidc.locked ? <EnvCaption envVar="OIDC_CLIENT_ID" /> : undefined}>
            <Input
              id={`${idPrefix}-client`}
              disabled={oidc.locked}
              value={clientId}
              onChange={(e) => {
                setClientId(e.target.value)
                markDirty()
              }}
              placeholder="hermano"
            />
          </Field>

          <SecretField
            id={`${idPrefix}-secret`}
            label="Client Secret"
            isSet={oidc.clientSecretSet}
            locked={oidc.locked}
            envVar="OIDC_CLIENT_SECRET"
            value={clientSecretInput}
            clearing={clearClientSecret}
            onChange={(v) => {
              setClientSecretInput(v)
              setClearClientSecret(false)
              markDirty()
            }}
            onClear={() => {
              setClearClientSecret(true)
              setClientSecretInput("")
              markDirty()
            }}
          />

          <Field
            label="Redirect URL"
            htmlFor={`${idPrefix}-redirect`}
            caption={
              oidc.locked ? (
                <EnvCaption envVar="OIDC_REDIRECT_URL" />
              ) : (
                <p className="text-xs text-muted-foreground">Defaults to this server's own origin + /auth/callback when left empty.</p>
              )
            }
          >
            <Input
              id={`${idPrefix}-redirect`}
              type="url"
              disabled={oidc.locked}
              value={redirectUrl}
              onChange={(e) => {
                setRedirectUrl(e.target.value)
                markDirty()
              }}
              placeholder="https://hermano.example.com/auth/callback"
            />
          </Field>

          {updateSettings.isError && <p className="text-sm text-destructive">{updateSettings.error.message}</p>}

          <div className="flex items-center gap-3">
            <Button type="submit" disabled={updateSettings.isPending || oidc.locked}>
              Save
            </Button>
            <SavedNote show={saved} />
          </div>
        </form>
      </CardContent>
    </Card>
  )
}

function PushoverSection({ pushover }: { pushover: SettingsResponse["pushover"] }) {
  const idPrefix = useId()
  const updateSettings = useUpdateSettings()

  const [apiTokenInput, setApiTokenInput] = useState("")
  const [clearApiToken, setClearApiToken] = useState(false)
  const [userKeyInput, setUserKeyInput] = useState("")
  const [clearUserKey, setClearUserKey] = useState(false)
  const [notifyOnCompleted, setNotifyOnCompleted] = useState(pushover.notifyOnCompleted.value)
  const [saved, setSaved] = useState(false)

  useEffect(() => {
    setApiTokenInput("")
    setClearApiToken(false)
    setUserKeyInput("")
    setClearUserKey(false)
    setNotifyOnCompleted(pushover.notifyOnCompleted.value)
  }, [pushover.notifyOnCompleted.value])

  function markDirty() {
    setSaved(false)
  }

  function handleSubmit(e: FormEvent) {
    e.preventDefault()
    updateSettings.mutate(
      {
        ...(!pushover.apiTokenLocked && clearApiToken && { pushoverApiToken: null }),
        ...(!pushover.apiTokenLocked && !clearApiToken && apiTokenInput && { pushoverApiToken: apiTokenInput }),
        ...(!pushover.userKeyLocked && clearUserKey && { pushoverUserKey: null }),
        ...(!pushover.userKeyLocked && !clearUserKey && userKeyInput && { pushoverUserKey: userKeyInput }),
        ...(!pushover.notifyOnCompleted.locked && { pushoverNotifyOnCompleted: notifyOnCompleted }),
      },
      { onSuccess: () => setSaved(true) },
    )
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Pushover</CardTitle>
        <CardDescription>
          Notify you when an alert matches no delegation rule (nobody's watching it), when the agent fails or times out trying to fix
          one, or when an alert fires again after previously being marked fixed. Leave both fields empty to disable Pushover entirely.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form onSubmit={handleSubmit} className="flex flex-col gap-4">
          <SecretField
            id={`${idPrefix}-token`}
            label="API Token"
            isSet={pushover.apiTokenSet}
            locked={pushover.apiTokenLocked}
            envVar="HERMANO_PUSHOVER_API_TOKEN"
            value={apiTokenInput}
            clearing={clearApiToken}
            onChange={(v) => {
              setApiTokenInput(v)
              setClearApiToken(false)
              markDirty()
            }}
            onClear={() => {
              setClearApiToken(true)
              setApiTokenInput("")
              markDirty()
            }}
          />

          <SecretField
            id={`${idPrefix}-user`}
            label="User Key"
            isSet={pushover.userKeySet}
            locked={pushover.userKeyLocked}
            envVar="HERMANO_PUSHOVER_USER_KEY"
            value={userKeyInput}
            clearing={clearUserKey}
            onChange={(v) => {
              setUserKeyInput(v)
              setClearUserKey(false)
              markDirty()
            }}
            onClear={() => {
              setClearUserKey(true)
              setUserKeyInput("")
              markDirty()
            }}
          />

          <div>
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={notifyOnCompleted}
                disabled={pushover.notifyOnCompleted.locked}
                onChange={(e) => {
                  setNotifyOnCompleted(e.target.checked)
                  markDirty()
                }}
                className="size-4 rounded border-input"
              />
              Notify me when the agent successfully fixes an alert
            </label>
            {pushover.notifyOnCompleted.locked && <EnvCaption envVar="HERMANO_PUSHOVER_NOTIFY_ON_COMPLETED" />}
          </div>

          {updateSettings.isError && <p className="text-sm text-destructive">{updateSettings.error.message}</p>}

          <div className="flex items-center gap-3">
            <Button type="submit" disabled={updateSettings.isPending}>
              Save
            </Button>
            <SavedNote show={saved} />
          </div>
        </form>
      </CardContent>
    </Card>
  )
}

function MessageTemplateSection({ messageTemplate }: { messageTemplate: SettingsResponse["messageTemplate"] }) {
  const updateSettings = useUpdateSettings()
  const [value, setValue] = useState(messageTemplate.value)
  const [saved, setSaved] = useState(false)

  useEffect(() => {
    setValue(messageTemplate.value)
  }, [messageTemplate.value])

  // Saving the built-in text stores nothing, so the default keeps following the built-in version.
  function save(template: string) {
    updateSettings.mutate(
      { messageTemplate: template === messageTemplate.builtIn ? null : template },
      { onSuccess: () => setSaved(true) },
    )
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Message template</CardTitle>
        <CardDescription>
          The message sent to an agent is rendered from this template; each rule can override it. Use <code>{"{{variable}}"}</code> references
          (see the list below the editor) — there is no logic.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form
          onSubmit={(e: FormEvent) => {
            e.preventDefault()
            save(value)
          }}
          className="flex flex-col gap-4"
        >
          <TemplateEditor
            value={value}
            onChange={(v) => {
              setValue(v)
              setSaved(false)
            }}
            fallback={messageTemplate.builtIn}
          />

          {updateSettings.isError && <p className="text-sm text-destructive">{updateSettings.error.message}</p>}

          <div className="flex items-center gap-3">
            <Button type="submit" disabled={updateSettings.isPending}>
              Save
            </Button>
            <Button
              type="button"
              variant="outline"
              disabled={updateSettings.isPending || value === messageTemplate.builtIn}
              onClick={() => {
                setValue(messageTemplate.builtIn)
                save(messageTemplate.builtIn)
              }}
            >
              Reset to built-in
            </Button>
            <SavedNote show={saved} />
          </div>
        </form>
      </CardContent>
    </Card>
  )
}

function McpSection({ mcp }: { mcp: SettingsResponse["mcp"] }) {
  const idPrefix = useId()
  const updateSettings = useUpdateSettings()

  const [tokenInput, setTokenInput] = useState("")
  const [clearToken, setClearToken] = useState(false)
  const [saved, setSaved] = useState(false)

  useEffect(() => {
    setTokenInput("")
    setClearToken(false)
  }, [mcp.tokenSet])

  function handleSubmit(e: FormEvent) {
    e.preventDefault()
    updateSettings.mutate(
      {
        ...(!mcp.tokenLocked && clearToken && { mcpToken: null }),
        ...(!mcp.tokenLocked && !clearToken && tokenInput && { mcpToken: tokenInput }),
      },
      { onSuccess: () => setSaved(true) },
    )
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>MCP server</CardTitle>
        <CardDescription>
          Agents report their outcome through the <code>report_outcome</code> tool of Hermano's MCP server, served over Streamable HTTP at{" "}
          <code>/mcp</code>. They must send this token as a bearer token; while it is unset, the MCP server rejects every request.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form onSubmit={handleSubmit} className="flex flex-col gap-4">
          <SecretField
            id={`${idPrefix}-token`}
            label="Bearer token"
            isSet={mcp.tokenSet}
            locked={mcp.tokenLocked}
            envVar="HERMANO_MCP_TOKEN"
            value={tokenInput}
            clearing={clearToken}
            onChange={(v) => {
              setTokenInput(v)
              setClearToken(false)
              setSaved(false)
            }}
            onClear={() => {
              setClearToken(true)
              setTokenInput("")
              setSaved(false)
            }}
          />

          {updateSettings.isError && <p className="text-sm text-destructive">{updateSettings.error.message}</p>}

          <div className="flex items-center gap-3">
            <Button type="submit" disabled={updateSettings.isPending}>
              Save
            </Button>
            <SavedNote show={saved} />
          </div>
        </form>
      </CardContent>
    </Card>
  )
}

export function SettingsPage() {
  const { data: settings, isPending } = useSettings()

  return (
    <div>
      <h1 className="mb-6 text-xl font-semibold">Settings</h1>

      {isPending && (
        <div className="flex flex-col gap-4">
          <Skeleton className="h-64 rounded-xl" />
          <Skeleton className="h-48 rounded-xl" />
          <Skeleton className="h-96 rounded-xl" />
        </div>
      )}

      {settings && (
        <div className="flex flex-col gap-6">
          <GeneralSection general={settings.general} />
          <AgentsSection />
          <DispatchSection agent={settings.agent} />
          <MessageTemplateSection messageTemplate={settings.messageTemplate} />
          <McpSection mcp={settings.mcp} />
          <PushoverSection pushover={settings.pushover} />
          <OidcSection oidc={settings.oidc} />
        </div>
      )}
    </div>
  )
}
