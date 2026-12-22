import type { Agent, AgentAuthInput } from "@hermano/shared"
import { Plus, X } from "lucide-react"
import { useState, type FormEvent } from "react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { useCreateAgent, useUpdateAgent } from "@/lib/queries"

interface AgentDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Present when editing an existing agent; absent for create. */
  agent?: Agent
}

type AuthType = Agent["auth"]["type"]

interface HeaderRow {
  name: string
  /** Blank on an existing header means "keep the stored value". */
  value: string
}

/** Create/edit dialog for an agent: a name, an agent card URL and how to authenticate (none, a bearer token, fixed headers, or OAuth client credentials). */
export function AgentDialog({ open, onOpenChange, agent }: AgentDialogProps) {
  const isEdit = agent != null
  const [name, setName] = useState(agent?.name ?? "")
  const [cardUrl, setCardUrl] = useState(agent?.cardUrl ?? "")
  const [authType, setAuthType] = useState<AuthType>(agent?.auth.type ?? "none")
  const [token, setToken] = useState("")
  const [headers, setHeaders] = useState<HeaderRow[]>(
    agent?.auth.type === "headers" ? agent.auth.headerNames.map((headerName) => ({ name: headerName, value: "" })) : [{ name: "", value: "" }],
  )
  const storedOauth = agent?.auth.type === "oauth" ? agent.auth : undefined
  const [tokenUrl, setTokenUrl] = useState(storedOauth?.tokenUrl ?? "")
  const [clientId, setClientId] = useState(storedOauth?.clientId ?? "")
  const [clientSecret, setClientSecret] = useState("")
  const [scope, setScope] = useState(storedOauth?.scope ?? "")
  const [audience, setAudience] = useState(storedOauth?.audience ?? "")
  const [error, setError] = useState<string | null>(null)

  const createAgent = useCreateAgent()
  const updateAgent = useUpdateAgent()
  const pending = createAgent.isPending || updateAgent.isPending

  const storedAuthType = agent?.auth.type
  const storedHeaderNames = agent?.auth.type === "headers" ? agent.auth.headerNames : []

  function buildAuth(): AgentAuthInput {
    if (authType === "bearer") return { type: "bearer", ...(token && { token }) }
    if (authType === "headers") {
      return {
        type: "headers",
        headers: headers
          .filter((h) => h.name.trim() !== "")
          .map((h) => ({ name: h.name.trim(), ...(h.value && { value: h.value }) })),
      }
    }
    if (authType === "oauth") {
      return {
        type: "oauth",
        tokenUrl: tokenUrl.trim(),
        clientId: clientId.trim(),
        ...(clientSecret && { clientSecret }),
        scope: scope.trim(),
        audience: audience.trim(),
      }
    }
    return { type: "none" }
  }

  function handleSubmit(e: FormEvent) {
    e.preventDefault()
    setError(null)

    const trimmedName = name.trim()
    const trimmedUrl = cardUrl.trim()
    if (!trimmedName) {
      setError("Name is required.")
      return
    }
    if (!trimmedUrl) {
      setError("Agent card URL is required.")
      return
    }
    if (authType === "bearer" && !token && storedAuthType !== "bearer") {
      setError("A bearer token is required.")
      return
    }
    if (authType === "oauth") {
      if (!tokenUrl.trim()) {
        setError("A token URL is required.")
        return
      }
      if (!clientId.trim()) {
        setError("A client ID is required.")
        return
      }
      if (!clientSecret && storedAuthType !== "oauth") {
        setError("A client secret is required.")
        return
      }
    }

    const auth = buildAuth()
    const promise = isEdit
      ? updateAgent.mutateAsync({ id: agent.id, patch: { name: trimmedName, cardUrl: trimmedUrl, auth } })
      : createAgent.mutateAsync({ name: trimmedName, cardUrl: trimmedUrl, auth })

    promise
      .then(() => onOpenChange(false))
      .catch((err: unknown) => setError(err instanceof Error ? err.message : "Something went wrong."))
  }

  function updateHeader(index: number, patch: Partial<HeaderRow>) {
    setHeaders((rows) => rows.map((row, i) => (i === index ? { ...row, ...patch } : row)))
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{isEdit ? "Edit agent" : "Add agent"}</DialogTitle>
          <DialogDescription>An A2A agent that alerts can be delegated to, identified by the URL of its agent card.</DialogDescription>
        </DialogHeader>
        <form onSubmit={handleSubmit} className="flex flex-col gap-4">
          <div className="flex flex-col gap-1.5">
            <label htmlFor="agent-name" className="text-sm font-medium">
              Name
            </label>
            <Input id="agent-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. sre-bot" autoFocus />
          </div>

          <div className="flex flex-col gap-1.5">
            <label htmlFor="agent-url" className="text-sm font-medium">
              Agent card URL
            </label>
            <Input
              id="agent-url"
              type="url"
              value={cardUrl}
              onChange={(e) => setCardUrl(e.target.value)}
              placeholder="http://agent.example.svc.cluster.local:8080/.well-known/agent-card.json"
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <label htmlFor="agent-auth" className="text-sm font-medium">
              Authentication
            </label>
            <select
              id="agent-auth"
              value={authType}
              onChange={(e) => setAuthType(e.target.value as AuthType)}
              className="h-8 w-full rounded-lg border border-input bg-transparent px-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 dark:bg-input/30"
            >
              <option value="none">None</option>
              <option value="bearer">Bearer token</option>
              <option value="headers">Custom headers</option>
              <option value="oauth">OAuth client credentials</option>
            </select>
          </div>

          {authType === "bearer" && (
            <div className="flex flex-col gap-1.5">
              <label htmlFor="agent-token" className="text-sm font-medium">
                Bearer token
              </label>
              <Input
                id="agent-token"
                type="password"
                autoComplete="off"
                value={token}
                onChange={(e) => setToken(e.target.value)}
                placeholder={storedAuthType === "bearer" ? "•••••••• (configured — leave blank to keep)" : "Not set"}
              />
              <p className="text-xs text-muted-foreground">
                Sent as <code className="rounded bg-muted px-1 py-0.5">Authorization: Bearer</code> to this agent only.
              </p>
            </div>
          )}

          {authType === "headers" && (
            <div className="flex flex-col gap-2">
              <span className="text-sm font-medium">Headers</span>
              {headers.map((row, index) => (
                <div key={index} className="flex gap-2">
                  <Input
                    aria-label="Header name"
                    value={row.name}
                    onChange={(e) => updateHeader(index, { name: e.target.value })}
                    placeholder="X-Api-Key"
                  />
                  <Input
                    aria-label="Header value"
                    type="password"
                    autoComplete="off"
                    value={row.value}
                    onChange={(e) => updateHeader(index, { value: e.target.value })}
                    placeholder={storedAuthType === "headers" && storedHeaderNames.includes(row.name) ? "•••••••• (keep)" : "Value"}
                  />
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label="Remove header"
                    onClick={() => setHeaders((rows) => rows.filter((_, i) => i !== index))}
                  >
                    <X className="size-3.5" />
                  </Button>
                </div>
              ))}
              <div>
                <Button type="button" variant="outline" size="sm" onClick={() => setHeaders((rows) => [...rows, { name: "", value: "" }])}>
                  <Plus className="size-3.5" /> Add header
                </Button>
              </div>
              <p className="text-xs text-muted-foreground">Sent with every request to this agent only. Values are never shown again once saved.</p>
            </div>
          )}

          {authType === "oauth" && (
            <div className="flex flex-col gap-3">
              <div className="flex flex-col gap-1.5">
                <label htmlFor="agent-oauth-token-url" className="text-sm font-medium">
                  Token URL
                </label>
                <Input
                  id="agent-oauth-token-url"
                  type="url"
                  value={tokenUrl}
                  onChange={(e) => setTokenUrl(e.target.value)}
                  placeholder="https://idp.example.com/oauth2/token"
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <label htmlFor="agent-oauth-client-id" className="text-sm font-medium">
                  Client ID
                </label>
                <Input id="agent-oauth-client-id" autoComplete="off" value={clientId} onChange={(e) => setClientId(e.target.value)} />
              </div>
              <div className="flex flex-col gap-1.5">
                <label htmlFor="agent-oauth-client-secret" className="text-sm font-medium">
                  Client secret
                </label>
                <Input
                  id="agent-oauth-client-secret"
                  type="password"
                  autoComplete="off"
                  value={clientSecret}
                  onChange={(e) => setClientSecret(e.target.value)}
                  placeholder={storedAuthType === "oauth" ? "•••••••• (configured — leave blank to keep)" : "Not set"}
                />
              </div>
              <div className="flex gap-2">
                <div className="flex flex-1 flex-col gap-1.5">
                  <label htmlFor="agent-oauth-scope" className="text-sm font-medium">
                    Scope <span className="font-normal text-muted-foreground">(optional)</span>
                  </label>
                  <Input id="agent-oauth-scope" value={scope} onChange={(e) => setScope(e.target.value)} />
                </div>
                <div className="flex flex-1 flex-col gap-1.5">
                  <label htmlFor="agent-oauth-audience" className="text-sm font-medium">
                    Audience <span className="font-normal text-muted-foreground">(optional)</span>
                  </label>
                  <Input id="agent-oauth-audience" value={audience} onChange={(e) => setAudience(e.target.value)} />
                </div>
              </div>
              <p className="text-xs text-muted-foreground">
                Hermano fetches a short-lived access token from the token URL (client credentials grant) and sends it as{" "}
                <code className="rounded bg-muted px-1 py-0.5">Authorization: Bearer</code> to this agent only.
              </p>
            </div>
          )}

          {error && <p className="text-sm text-destructive">{error}</p>}
          <DialogFooter>
            <DialogClose render={<Button type="button" variant="outline" />}>Cancel</DialogClose>
            <Button type="submit" disabled={pending}>
              {isEdit ? "Save changes" : "Add agent"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
