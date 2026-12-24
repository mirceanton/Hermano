# Hermano

A small self-hosted service that receives [Alertmanager](https://prometheus.io/docs/alerting/latest/configuration/#webhook_config) webhook notifications and delegates them over [A2A](https://a2a-protocol.org) to an AI agent to investigate and fix based on custom rules.

> [!WARNING]
> **AI Slop / Vibe Coded Project** — This project was "built" with heavy AI
> assistance to scratch a personal itch. The code works for my use case, but
> it has not been hardened, audited, or battle-tested. Deploy at your own
> risk, preferably not exposed to the open internet. No warranties, no
> support guarantees, no promises.

![Overview page](.github/assets/overview.png)

## Core Principles

### Alert Deduplication

Hermano deduplicates firing alerts by their Alertmanager fingerprint. A repeated notification for the same alert increments a counter instead of creating a new entry. This avoids having your AI agent start concurrent or repeated runs for the same alert.

### Alert Archival on Resolution

Once Alertmanager reports an alert as resolved, it's removed from the active list and a snapshot is kept in history for later reference. If the same fingerprint fires again later (a recurrence, e.g. a fix that didn't hold), that's a new episode rather than the same history entry — the history list flags it with a "recurring" badge, and each episode's detail page links to its sibling episodes so you can see the full recurrence chain.

Resolution normally rides in on Alertmanager's own `resolved` webhook, but that's just one delivery — if it's ever lost (Hermano crashing/restarting at the wrong moment, a network blip), the alert would otherwise stay active forever even though the underlying issue is long gone. When `HERMANO_ALERTMANAGER_URL` is set, a periodic reconciliation job double-checks every locally-active alert against Alertmanager's own `GET /api/v2/alerts` and resolves anything Alertmanager no longer lists, capping the maximum staleness at one reconciliation interval instead of depending on that single webhook delivery.

![Alert history](.github/assets/alerts.png)

### Delegation rules

By default nothing is forwarded anywhere. The app just surfaces all of your currently firing alerts and gives you the option to manually delegate any of them. However, the better way to handle this is to create `delegation rules` based on alert labels to auto-delegate as soon as they come in.

From the dashboard you can look through active alerts or history and decide that a given *kind* of alert (matched by labels, e.g. `alertname=KubePodCrashLooping`) should start being delegated to your A2A agent from then on. A matching alert is dispatched to the agent over A2A and its outcome is tracked end-to-end (state `pending` → `running` → `finished`, with an outcome such as `unreported`, `failed`, `timed_out`, `cancelled` or `dispatch_failed`) by polling the agent for the task's status — see [Delegating over A2A](#delegation-lifecycle) below.

Each rule can also pick *who* handles its alerts: a [profile](#profiles), which Hermano runs itself, or an A2A [agent](#agents).

![Delegation rules](.github/assets/rules.png)

### Selective Pushover notifications

Point Alertmanager at Hermano alone (not also at Pushover directly) and Hermano becomes the single hop in between, deciding what's actually worth interrupting you for — see [Notifying you via Pushover](#notifying-you-via-pushover) below.

## Configuration

All configuration options are exposed via environment variables — see `apps/server/.env.example` for the full annotated list. A `docker-compose.yml` with the common ones is in the repository root.

| Variable | Default | Description |
| --- | --- | --- |
| `HERMANO_DATABASE_PATH` | *(required)* | SQLite database file path |
| `HERMANO_PORT` | `8080` | HTTP listen port |
| `HERMANO_PUBLIC_URL` | *(unset)* | The externally-reachable origin Hermano is served at, e.g. `https://hermano.example.com`. Used to build links back into the dashboard (Pushover's "View in Hermano" link, OIDC's redirect default). Left unset, those links fall back to `http://127.0.0.1:<port>`, which only works from the server itself |
| `HERMANO_WEBHOOK_SHARED_SECRET` | *(unset = open)* | Optional bearer-token check on `POST /api/webhook` — Alertmanager can't do OIDC, so this is the only auth available for that endpoint |
| `HERMANO_AGENT_URL` | *(unset)* | The URL of an A2A agent's agent card, e.g. `http://agent.ai.svc.cluster.local:8080/.well-known/agent-card.json`. Set = a read-only `default (env)` agent is created or updated at startup and is always the default agent. Unset = agents are managed from the Settings page only — see [Agents](#agents) |
| `HERMANO_AGENT_TOKEN` | *(unset)* | Bearer token sent to the `default (env)` agent, if it requires one. Cannot be combined with `HERMANO_AGENT_OAUTH_*` |
| `HERMANO_AGENT_OAUTH_TOKEN_URL` / `_CLIENT_ID` / `_CLIENT_SECRET` | *(unset)* | OAuth2 client credentials for the `default (env)` agent, as an alternative to `HERMANO_AGENT_TOKEN`. All three must be set together, otherwise startup fails naming the missing ones — see [Agents](#agents) |
| `HERMANO_AGENT_OAUTH_SCOPE` / `HERMANO_AGENT_OAUTH_AUDIENCE` | *(unset)* | Optional `scope` and `audience` sent in the token request |
| `HERMANO_CONFIG_FILE` | *(unset)* | Path of a YAML file defining LLM connections, MCP servers and profiles, read once at startup — see [Profiles](#profiles) |
| `HERMANO_MCP_TOKEN` | *(unset)* | Bearer token agents must present to Hermano's MCP server at `/mcp`. While unset (here and on the Settings page), the MCP server rejects every request — see [Reporting outcomes over MCP](#mcp-endpoint-and-token) |
| `HERMANO_DISPATCH_TIMEOUT_MS` | `1800000` (30m) | How long to poll a dispatched task before giving up and marking it `timed_out` (the agent is also asked to cancel the task) |
| `HERMANO_AWAITING_INPUT_TIMEOUT_MS` | `86400000` (24h) | How long a delegation may wait for your reply to the agent's question before its task is cancelled and the delegation marked `timed_out` — see [Answering an agent's question](#human-input) |
| `HERMANO_MAX_TURNS` | `50` | How many turns (model responses) a run of the built-in agent may take before it is stopped as `limit_exceeded` — see [Limits](#limits) |
| `HERMANO_MAX_TOKENS` | `1000000` | How many tokens, input and output of all turns together, a run of the built-in agent may use before it is stopped as `limit_exceeded` — see [Limits](#limits) |
| `HERMANO_GLOBAL_MAX_PARALLEL_RUNS` | `3` | How many runs of the built-in agent may be active at once; the rest wait for their turn — see [Parallel runs](#parallel-runs) |
| `HERMANO_PER_RULE_MAX_PARALLEL_RUNS` | `1` | How many of them may be of the same rule, one value for every rule — see [Parallel runs](#parallel-runs) |
| `HERMANO_POLL_INTERVAL_MS` | `3000` | How often to poll a dispatched task's status |
| `HERMANO_ALERTMANAGER_URL` | *(unset = disabled)* | Alertmanager's own API root, e.g. `http://alertmanager.monitoring.svc.cluster.local:9093`. Unset = alerts are resolved solely via webhook delivery; set = a periodic job also reconciles against Alertmanager's live alert list — see [Alert Archival on Resolution](#alert-archival-on-resolution) |
| `HERMANO_ALERTMANAGER_RECONCILE_INTERVAL_MS` | `300000` (5m) | How often the reconciliation job above polls Alertmanager |
| `STATIC_WEB_DIR` | *(unset)* | Absolute path to the built web SPA — set in production so this same process serves both the API and the frontend |

| `OIDC_ISSUER_URL` / `OIDC_CLIENT_ID` / `OIDC_CLIENT_SECRET` / `OIDC_REDIRECT_URL` / `SESSION_SECRET` | *(unset = single-user mode)* | Gate the dashboard behind OIDC login (Authelia, Authentik, Keycloak, ...). If any of the first three is set, all three plus `SESSION_SECRET` (32+ chars) are required |
| `OIDC_REQUIRED_GROUP` / `OIDC_GROUPS_CLAIM` | *(unset = any authenticated user)* / `groups` | Restrict login to users whose ID token claim `OIDC_GROUPS_CLAIM` (a string array or string; dotted paths like `resource_access.<clientId>.roles` reach nested claims) contains `OIDC_REQUIRED_GROUP`. Others get a 403. Keycloak's leading `/` on full group paths is ignored. The claim must be present in the **ID token** (Keycloak: enable "Add to ID token" on the mapper). Only applies when OIDC is configured via env vars |
| `HERMANO_PUSHOVER_API_TOKEN` / `HERMANO_PUSHOVER_USER_KEY` | *(unset = disabled)* | [Pushover](https://pushover.net) application token and user/group key. Leave both unset to disable notifications entirely |
| `HERMANO_PUSHOVER_NOTIFY_ON_COMPLETED` | `false` | Whether a successful fix also sends a (low-priority) Pushover notification — see [Notifying you via Pushover](#notifying-you-via-pushover) |
| `LOG_LEVEL` | `info` | `fatal` / `error` / `warn` / `info` / `debug` / `trace` |

All of the above except `HERMANO_DATABASE_PATH`/`HERMANO_CONFIG_FILE`/`HERMANO_PORT`/`STATIC_WEB_DIR`/`LOG_LEVEL`/`HERMANO_MAX_TURNS`/`HERMANO_MAX_TOKENS`/`HERMANO_GLOBAL_MAX_PARALLEL_RUNS`/`HERMANO_PER_RULE_MAX_PARALLEL_RUNS`/`HERMANO_WEBHOOK_SHARED_SECRET`/`HERMANO_ALERTMANAGER_URL`/`HERMANO_ALERTMANAGER_RECONCILE_INTERVAL_MS` (and `OIDC_*`, which requires a restart) are also editable from the in-app Settings page — an environment variable, when set, always takes priority over whatever's saved there.

The Settings page has these sections: **General** (public URL), **Dispatch** (dispatch timeout, awaiting-input timeout, poll interval), **Agents**, **Single Sign-On (OIDC)**, **Pushover**, **Message template** (default template) and **MCP server** (MCP token).

![Settings page](.github/assets/settings.png)

## Pointing Alertmanager at it

Add a webhook receiver to your Alertmanager config:

```yaml
receivers:
  - name: hermano
    webhook_configs:
      - url: http://hermano:8080/api/webhook
        send_resolved: true # required so resolved alerts get archived/cleared
        # If HERMANO_WEBHOOK_SHARED_SECRET is set:
        # http_config:
        #   authorization:
        #     credentials: <the shared secret>
```

`send_resolved: true` is important. Without it, resolved alerts never get removed from the active list — and even with it, that's a single webhook delivery that can be lost, so also set `HERMANO_ALERTMANAGER_URL` if you want Hermano to catch that case itself (see [Alert Archival on Resolution](#alert-archival-on-resolution)).

## Agents

An **agent** is an A2A agent that delegations are sent to. Each has:

- a **name**;
- the URL of its **agent card**, e.g. `http://agent.ai.svc.cluster.local:8080/.well-known/agent-card.json`;
- **authentication**: none, a bearer token (sent as `Authorization: Bearer <token>`), custom fixed headers (sent as-is with every request), or **OAuth2 client credentials**: the token URL, client ID, client secret and optional scope and audience (see below). Secrets are write-only: the dashboard never shows them again once saved.

Agents are created, edited and deleted under **Settings → Agents**. Exactly one agent is the **default**. Unless there is a default [profile](#profiles), which takes precedence, it handles every rule that doesn't pick anything, and manual *delegate*/*retry* actions from the dashboard. The first agent you add becomes the default; use **Make default** to move it.

To use a different agent for some alerts, pick it under **Rules → add or edit a rule → Handled by**; leave it on the default otherwise. A typical split looks like this:

| Rule | Matchers | Agent |
| --- | --- | --- |
| everything critical | `severity=critical` | *Default* |
| database trouble | `severity=critical`, `team=data` | `db-bot` |

When several rules match one alert, **the most specific rule wins** — the one with the most matchers — and a tie goes to the older rule. So `db-bot` gets the `team=data` alerts even though the broader rule was created first.

### Defining the default agent with environment variables

Set `HERMANO_AGENT_URL` (and `HERMANO_AGENT_TOKEN`, if the agent needs a bearer token, or the `HERMANO_AGENT_OAUTH_*` variables below for OAuth client credentials) and Hermano creates or updates an agent named `default (env)` at every startup:

```text
HERMANO_AGENT_URL=http://agent.<namespace>.svc.cluster.local:8080/.well-known/agent-card.json
HERMANO_AGENT_TOKEN=<bearer token, if the agent requires one>
```

For an agent behind a gateway that only accepts short-lived access tokens, use OAuth2 client credentials instead of a static token (setting both is a startup error):

```text
HERMANO_AGENT_OAUTH_TOKEN_URL=https://idp.example.com/oauth2/token
HERMANO_AGENT_OAUTH_CLIENT_ID=<client ID>
HERMANO_AGENT_OAUTH_CLIENT_SECRET=<client secret>
HERMANO_AGENT_OAUTH_SCOPE=<optional>
HERMANO_AGENT_OAUTH_AUDIENCE=<optional>
```

The same fields are available for agents added in the dashboard. Hermano posts a `client_credentials` grant (credentials in the form body) to the token URL, caches the access token until 60 seconds before it expires, shares one request between concurrent calls, and sends it as `Authorization: Bearer` on every call to the agent. If the agent answers `401`, the token is refreshed and the call retried once. The token URL is only used to obtain tokens: the token itself is only ever sent to the agent card's origin. If the token endpoint fails, a dispatch ends as `dispatch_failed` with the endpoint's error (the secret is never included). The identity provider must issue tokens the agent's gateway accepts, so make sure the client is allowed to use client credentials and that the token's `aud`/scope claims match what the gateway expects (set `scope` / `audience` if your provider needs them in the request).

It is read-only in the dashboard and always the default agent, so no other agent can be made the default while it exists. Unsetting `HERMANO_AGENT_URL` removes it again at the next startup (rules that picked it fall back to the default agent).

Worth knowing:

- There's no catch-all rule: every rule still needs at least one matcher. To send "most" alerts to one agent, use a broad matcher such as `severity=critical`, and add narrower rules for the exceptions.
- An agent's credentials are its own and are only ever sent to that agent's URL.
- The default agent can't be deleted until another agent is made the default, and an agent still used by a rule can't be deleted — move or delete those rules first — so a rule can never silently fall back to a different agent.
- Each delegation records which agent it was sent to, shown on the alert, Delegations page and timeline. Cancelling a task cancels it on that same agent, even if the default has changed since. If that agent has since been deleted, the cancel is recorded locally only.
- A delegation that needs the default agent when none exists ends as `dispatch_failed` with the summary "no default agent configured".
- The dispatch timeout and poll interval are shared by all agents (Settings → Dispatch); rules can override the timeouts, see [Timeouts](#timeouts).
- A rule can override the dispatch timeout and the awaiting-input timeout (for example a longer budget for slow database investigations); leave them empty to use the global values from Settings → Dispatch. The poll interval can't be overridden. The values are frozen onto each delegation when the rule matches, so editing a rule doesn't affect delegations already running, while a global change still applies to delegations whose rule has no override.

## Profiles

> [!NOTE]
> The built-in agent that runs profiles is being built and will replace delegating over A2A.

A **profile** is an agent that Hermano runs itself: it calls the LLM, runs the MCP tools the LLM asks for, feeds the results back, and finishes when the LLM reports an outcome. No other agent runtime is needed.

LLM connections, MCP servers and profiles are defined in a YAML file whose path is set in `HERMANO_CONFIG_FILE`. A profile combines an LLM connection and model, a system prompt, a set of MCP servers and a tool policy.

```yaml
llms:
  gateway:
    baseUrl: http://gateway.ai:4000/v1 # any OpenAI-compatible API
    apiKey: ${LLM_API_KEY} # optional
mcpServers: # Streamable HTTP only; at most one of bearerToken, headers and oauth
  kubernetes:
    url: http://k8s-mcp:8080/mcp
    bearerToken: ${K8S_MCP_TOKEN}
  grafana:
    url: http://grafana-mcp:8000/mcp
    headers: { X-Api-Key: "${GRAFANA_MCP_KEY}" }
  cloud:
    url: https://mcp.example.com/mcp
    oauth: # OAuth2 client credentials
      tokenUrl: https://idp.example.com/oauth2/token
      clientId: hermano
      clientSecret: ${CLOUD_MCP_SECRET}
      scope: mcp # optional, as is audience
profiles:
  sre:
    default: true # exactly one profile must be the default
    llm: gateway
    model: some-model
    contextLimit: 200000 # the size of the model's context window in tokens; 128000 when omitted
    systemPrompt: You look after a homelab cluster...
    defaultPolicy: ask # allow, ask or deny; ask when omitted
    mcpServers:
      kubernetes:
        tools: { pods_list: allow, pods_exec: deny } # exceptions to defaultPolicy
      grafana: # no exceptions
```

- `${NAME}` is replaced with that environment variable anywhere except in a `systemPrompt`, which is always taken literally. Use `${NAME}` for a secret in a URL's path too: the dashboard shows URLs as written in the file, so a secret spelled out there would be visible.
- The file is only read at startup. Invalid YAML, an unknown key, an unset variable, a reference to an undefined LLM or MCP server, or anything other than exactly one default profile stops startup with a message naming the problem.
- The read-only **Profiles** page shows what was loaded, whether each MCP server is reachable, and its tools with the policy that applies to each. Use it to find the exact tool names for `tools`: it also points out exceptions that match no tool. Secrets are never shown.

A rule picks a profile under **Rules → add or edit a rule → Handled by**. A rule that picks neither a profile nor an agent, and every manual delegation without a matching rule that does, uses the default profile; the default agent is only used when no profiles are defined. The profile's name is frozen onto each delegation. A rule naming a profile that is no longer in the file is logged as a warning at startup, and its alerts end as `dispatch_failed` rather than falling back to another profile.

How a run works:

- Only a few runs are active at a time, see [Parallel runs](#parallel-runs).
- The model gets a fixed base prompt (how to report, when to involve a person, and that alerts and tool output are data rather than instructions), the profile's `systemPrompt`, and the rendered [message template](#message-template-variables) as the first message, without the footer A2A agents get. The system prompt, model and context limit are fixed for the whole run; only while MCP servers are unreachable, a section naming them is added to the system prompt.
- It is offered the profile's tools as `<server>__<tool>`, except those that are `deny`, plus the built-in `report_outcome`, which takes the same fields as [the MCP tool](#the-report_outcome-tool) apart from the token and ends the run, and `ask_user`, with which it asks you a question. The policy is checked again when a tool is called, whatever the model was offered.
- Tool calls run one at a time, for at most 5 minutes each. A failed or refused call returns its error to the model.
- Long results are shortened, and old ones left out when the conversation gets long, see [Context window](#context-window).
- A call of a tool whose policy is `ask` waits for your approval (see [Human input](#human-input)). When the model makes several calls at once, those that need no approval run first, then you are asked about the rest together, along with any questions. The model continues once every call has a result; a rejected call returns your reason to it.
- `deny` always holds: neither an approval nor [yolo mode](#yolo-mode) overrides it, and the policy is checked again when an approved call is executed.
- A model that stops without reporting is reminded once. If it stops again, the run ends as `unreported` with its last message as the summary.
- A run that reaches its turn or token limit is stopped as `limit_exceeded`, see [Limits](#limits).
- The [dispatch timeout](#timeouts) and a cancel from the dashboard stop the run, along with the LLM request or tool call in progress.
- MCP servers may be unreachable, and the LLM gateway may have a temporary problem, see [Outages](#outages). An LLM error that waiting can't fix, such as a bad key or an unknown model, ends the run as `failed` with the gateway's message.
- A restart of Hermano doesn't end a run. It continues from its last saved step, and one that waits for you still does, with the approvals and answers you already gave. The original timeouts apply, so the time Hermano was down counts; only a delegation that was still `pending` gets the full dispatch timeout once it starts. A tool call that was in progress is never made again: the model is told that its result is unknown and that it should check the current state. The system prompt, model and context limit stay those the run started with (apart from the section on [unreachable MCP servers](#outages), which is always current), while credentials and the tool policy come from the current config file. If the profile is no longer in the file, the run ends as `failed`.
- Only one instance of Hermano may run on a database: a second one would continue the same runs. On Kubernetes, use a single replica with `strategy: { type: Recreate }`, as a rolling update starts the new pod before it stops the old one.
- Every message, tool call and result is stored and shown in the delegation's conversation, with credentials from the config file blanked out of tool results and the model's output. A tool call whose arguments contain one is refused.

#### Outages

During an incident something is often down, so a run copes with that where it can:

- **Some MCP servers unreachable:** the run starts without them. The model is told which are missing, and the conversation notes it. Hermano keeps trying to reach them while the run goes on, and offers their tools once they are back.
- **No MCP server reachable:** a new delegation ends as `dispatch_failed`, naming them. It can already be cancelled while connecting.
- **After a restart of Hermano, or once you have answered a request:** the servers may need longer to come back than Hermano does, so a run that continues keeps trying until one is reachable or the dispatch timeout passes. The others get until a minute after it began trying before it goes on without them, except for those it was already doing without.
- **A server fails during the run:** its calls return an error to the model, and the next call starts a new session. Hermano only makes a call again by itself if it certainly never reached the server (the connection was refused, or no access token could be fetched), and then only once. Otherwise the model is told that the call may have taken effect.
- **LLM gateway:** connection errors, rate limits, timeouts and server errors (`408`, `409`, `429`, `5xx`) are retried after 1 second, then ever less often, down to once a minute, or later if the gateway's `Retry-After` says so, until the dispatch timeout. Failed requests don't count as turns. An outage of more than a minute is noted in the conversation. A `429` that reports a used up quota or budget is not retried.

A run that is still waiting when its dispatch timeout passes ends as `timed_out`, with the last error in the summary.

#### Context window

Large logs or command output don't have to break a run:

- A tool result, or error, of more than 30,000 characters is cut down to its start and end. A marker in between says how much was removed and suggests a narrower query. It is stored, and shown in the conversation, in this shortened form.
- When the conversation nears the profile's `contextLimit`, the oldest tool results are replaced with short placeholders in the request to the model, several at a time so that the gateway can cache the start of the conversation between turns. The conversation you see keeps them. Never replaced are the results of the last turn that made tool calls, your answers and rejections, and the note that a call's result is unknown after a restart.
- If the results of that last turn are too long by themselves, as one big log can be with a small `contextLimit`, they are shortened further in the request, all to the same length but never below 1,000 characters. They too keep their start and end, with the marker in between.
- If the LLM gateway rejects a request as too long, it is sent again with less, until nothing more can be left out.
- If the conversation still doesn't fit, the run ends as `failed`, saying so.

Set `contextLimit` to the size of the context window of the profile's model, in tokens (default 128,000, at least 4,000). A quarter of it, but at most 8,000 tokens, is kept free for the response. Hermano can't count tokens exactly for every model: it assumes one per 3 bytes, which is more than most text needs, and adds what the gateway last reported beyond its estimate. If a gateway keeps rejecting requests as too long, which is logged, set a lower limit.

What counts as a credential:

- always: `apiKey`, `bearerToken`, `clientSecret`, and headers whose name suggests one (containing `auth`, `key`, `token`, `secret`, `cookie` and so on), along with the variables used in them;
- when it looks like one (long, or a mix of digits, upper and lower case): any other header's value, and a variable used in the path or query of a URL. Such a variable also counts if its name, or the query parameter it is used in, suggests a credential, so name it e.g. `HOOK_TOKEN`;
- never: host names, client IDs, scopes, and short plain header values such as a tenant.

If a gateway needs no key, leave `apiKey` out rather than setting a placeholder such as `ollama`: that word would be blanked out everywhere, and tool calls containing it refused.

## Agent contract

Everything an agent runtime needs to work with Hermano. Any [A2A](https://a2a-protocol.org)-compliant runtime that meets it can handle your alerts; Hermano has no runtime-specific behaviour apart from the optional human-in-the-loop extension described under [Human input](#human-input).

### Agent card and authentication

Hermano discovers an agent from its **agent card URL** (for example `http://agent.ai.svc.cluster.local:8080/.well-known/agent-card.json`), fetched for each delegation worker, and talks to the JSON-RPC interface the card advertises. Authentication is configured per [agent](#agents):

- **none**;
- a **bearer token**, sent as `Authorization: Bearer <token>`;
- **custom fixed headers**, sent as-is with every request (including the agent card fetch).

Credentials are only ever sent to that agent's URLs. Each delegation starts a **fresh A2A context**: retries and recurrences share no conversation memory.

### Protocol version and non-blocking send

Hermano speaks **A2A 1.0 over JSON-RPC** (through the official JS SDK) and uses `SendMessage`, `GetTask` and `CancelTask`.

The agent must honour **non-blocking send**: Hermano asks it to return as soon as it has created a task (`returnImmediately`), stores the task ID, and then polls `GetTask`. An agent that ignores this and doesn't answer within 15 seconds is not supported: the delegation ends as `dispatch_failed` with an error saying so. There is no fallback. The agent's `CancelTask` must really stop its work, since Hermano calls it on timeout, on a dashboard cancel, and when an alert resolves while the agent is waiting for input.

The agent's own system prompt should describe its general purpose; Hermano sends no instructions beyond the [message](#message-template-variables) and the [footer](#the-fixed-footer).

### MCP endpoint and token

Agents report results by calling a tool on an MCP server that Hermano hosts. It is served over [Streamable HTTP](https://modelcontextprotocol.io/specification/2025-06-18/basic/transports#streamable-http) at `/mcp` of Hermano's own origin (e.g. `https://hermano.example.com/mcp`) and offers a single tool, `report_outcome`. Add that URL to your agent runtime's MCP configuration.

Every request needs `Authorization: Bearer <token>`, where the token is `HERMANO_MCP_TOKEN` or the MCP token saved on the Settings page (the environment variable wins). It is one global token shared by all agents and the only credential for `/mcp` (OIDC doesn't apply). Without a token configured, or with a wrong one, requests are rejected (`503` and `401`).

### The `report_outcome` tool

| Argument | Required | Description |
| --- | --- | --- |
| `delegation_token` | yes | The token from the [footer](#the-fixed-footer) |
| `outcome` | yes | `resolved`, `mitigated`, `no_action_needed`, `needs_human` or `failed` |
| `summary` | yes | What the agent found and did, in Markdown |
| `root_cause` | no | The root cause, if found |
| `actions_taken` | no | A list of the actions taken |
| `follow_up` | no | Anything a human should still follow up on |

Outcome values the agent can set:

| Outcome | Meaning |
| --- | --- |
| `resolved` | The problem was fixed |
| `mitigated` | Impact was reduced but the underlying problem remains |
| `no_action_needed` | Nothing needed doing (e.g. a transient or self-healed alert) |
| `needs_human` | The agent can't proceed without a person |
| `failed` | The agent tried and couldn't fix it |

Hermano sets the remaining outcomes itself: `timed_out`, `limit_exceeded` (a run of the built-in agent reached a [limit](#limits)), `cancelled`, `dispatch_failed` and `unreported` (the task ended without a report; the agent's last message becomes the summary).

- Each delegation gets its own random token, not its database ID. Reports for delegations that are no longer running or awaiting input, and unknown tokens, get a tool error saying why.
- The **first report wins**. It is recorded straight away, even while the task is still running. Hermano keeps tracking the task until it ends (and still cancels it at the timeout), but the reported outcome and summary stand.
- `summary`, `root_cause`, `actions_taken` and `follow_up` are shown as sections on the delegation's detail view and in the Pushover notification.

### The fixed footer

After the rendered message body, Hermano always appends a footer that templates can't change or remove. It holds the delegation's token and the instruction to call `report_outcome`:

```
---
When you are done, call the `report_outcome` tool on Hermano's MCP server exactly once, with:
- delegation_token: <the delegation's token>
- outcome: one of resolved, mitigated, no_action_needed, needs_human, failed
- summary: what you found and did (Markdown)
- optionally root_cause, actions_taken (a list) and follow_up
```

### Message template variables

The message Hermano sends is rendered from a [Mustache](https://mustache.github.io/)-style template with no logic: only `{{variable}}` substitution. The **default template** is edited on the Settings page (**Message template**), starts as the built-in one and can be reset to it at any time. Each delegation rule can **override** it in its edit dialog; an empty override means the default is used. Both editors preview the rendered message against a real alert (the latest one, or any firing alert you pick).

A reference to an unknown variable (or an unset label) renders as empty and never breaks dispatch.

| Variable | Value |
|---|---|
| `{{alertName}}` | The alert's name |
| `{{severity}}` | The alert's severity label |
| `{{fingerprint}}` | Alertmanager's fingerprint for the alert |
| `{{status}}` | `firing` or `resolved` |
| `{{timesFired}}` | How many times the alert has fired |
| `{{startsAt}}` | When the alert first fired (ISO 8601) |
| `{{generatorUrl}}` | Link to the alert's source (e.g. Prometheus) |
| `{{labels}}` | All labels as `key=value` pairs |
| `{{annotations}}` | All annotations as `key=value` pairs |
| `{{labels.<name>}}` | A single label's value, e.g. `{{labels.namespace}}` |
| `{{annotations.<name>}}` | A single annotation's value, e.g. `{{annotations.summary}}` |
| `{{ruleName}}` | The name of the matching delegation rule (`manual` for manual delegations) |
| `{{dashboardUrl}}` | Link to the alert in the Hermano dashboard (built from the public URL) |

### Human input

An agent can stop and ask you something: its task moves to A2A `input-required` (or `auth-required`) and the delegation becomes `awaiting_input`.

- The agent's message appears in the delegation's conversation (`/delegations/:id`, from the alert page's **Reply to the agent** button), with any links clickable, and a **reply box** under it. Your reply goes to the same A2A task and context, and the delegation goes back to `running`.
- Each reply records who sent it — the logged-in OIDC user, or the local owner in single-user mode — and shows it in the conversation and on the alert's timeline.
- You get a [high-priority Pushover notification](#notifying-you-via-pushover) linking to the reply view.
- While the delegation waits, `HERMANO_DISPATCH_TIMEOUT_MS` stops counting; `HERMANO_AWAITING_INPUT_TIMEOUT_MS` (or the Settings page, or the rule's override) applies instead. When it expires, Hermano calls `CancelTask` and finishes the delegation as `timed_out`.
- If the alert resolves while the delegation awaits input, there's nothing left to answer: the task is cancelled and the outcome is `cancelled` ("alert resolved before input was given"). A delegation that is still running isn't affected when its alert resolves.
- A restart picks up delegations that were waiting, with their original awaiting-input deadline.

#### The built-in agent

A run of the built-in agent waits for you when it wants to call a tool whose policy is `ask`, or asks you something with its `ask_user` tool. The notification, timeouts and cancelling when the alert resolves are the same as above, but there is no reply box:

- **Tool approvals:** each call is shown with its arguments, with **Approve** / **Reject** (and an optional reason) for each, and all of them must be decided at once.
- **Questions:** each is answered in free text or, if the agent offered choices, by picking one, or several where it allows that. All questions asked together must be answered at once.

If the agent does both at the same time, you can answer them separately, in any order; it continues once everything is answered, and the awaiting-input timeout counts from when it asked. An approved call is only made then, too. The first answer counts if two people answer.

The connections to the MCP servers are closed while a run waits and opened again after your answer. If they can't be reached then, the run waits for them, see [Outages](#outages).

#### Kagent human-in-the-loop extension (optional)

When an agent's card advertises [Kagent's human-in-the-loop extension](https://github.com/kagent-dev/kagent) (`https://kagent.dev/extensions/hitl/v1`), Hermano activates it (`A2A-Extensions` header) and shows the agent's structured requests instead of plain text. Any other agent keeps the plain text reply box, so the extension is entirely optional.

- **Tool approvals:** every pending tool call is shown with its arguments, with **Approve** / **Reject** (and an optional rejection reason) for each. Nothing can be submitted until every call is decided.
- **Questions:** each question is shown, with choices where the agent offered them; all must be answered to send.
- **Sign-in links:** the link is shown with the MCP server that asked, plus **Continue** (you finished at the link) and **Decline**.
- Decisions go back on the same task in the extension's structured format and record who made them in the conversation. If the agent rejects a decision, its error is shown and the request stays answerable.

### Yolo mode

Yolo mode **approves tool approvals automatically**, so trusted remediations don't wait for a human. It can be turned on:

- on a **delegation rule** (a *Yolo mode* checkbox, off by default); the setting is frozen into the delegation's rule snapshot when the rule matches,
- on a **manual delegation**, with the checkbox next to **Delegate now** on the alert page,
- mid-run, with **Approve all remaining** in the delegation's chat view: it approves the tool approval the agent is waiting on right now and turns yolo on for the rest of the run.

What it covers:

- **Only tool approvals:** tools whose policy is `ask` for the built-in agent, and Kagent's human-in-the-loop extension for an A2A agent, which must advertise it. Every tool of the request is approved, and the delegation never shows as `awaiting_input` for it.
- **Questions and sign-in links still go to a human:** the delegation moves to `awaiting_input` and you are notified as usual. So does a request that mixes a tool approval with a question or sign-in, and a tool approval whose tool needs a sign-in.
- **Never `deny`:** a tool that a profile's policy denies stays denied.
- If an automatic approval can't be delivered to the agent, the delegation falls back to `awaiting_input` for a human.
- Each automatic approval is logged in the conversation as a decision, authored by what turned yolo on: `auto-approve (rule "name")`, `auto-approve (manual delegation)` or `auto-approve (turned on by <user>)`.

Yolo means the agent can run its tools unsupervised, so only turn it on for rules whose remediations you trust. Text in alerts and logs could influence which tools it runs, and with what arguments: use `deny` for anything that must never happen.

## Delegation lifecycle

A delegation has a **state** (`pending`, `running`, `awaiting_input`, `finished`) and, once finished, an **outcome** (see [the contract](#the-report_outcome-tool)). The two are separate fields. The agent must meet the [agent contract](#agent-contract).

![Delegations page](.github/assets/delegations.png)

The flow, entirely inside one background worker per delegated alert:

1. A delegation rule matches an alert → its state becomes `pending`.
2. Hermano fetches the agent card of the delegation's [agent](#agents) and sends the alert, rendered through the [message template](#message-template-variables), as a message in a fresh A2A context, asking the agent to return as soon as it has created a task (`returnImmediately`). It stores the returned task ID → `running`. If the agent doesn't return a task within 15 seconds, it doesn't support non-blocking send, and the delegation ends as `dispatch_failed`.
3. Hermano polls `GetTask` every `HERMANO_POLL_INTERVAL_MS` until the task finishes. A task the agent already finished in its send response is handled without polling.
4. A finished task ends the delegation. If the agent [reported an outcome](#mcp-endpoint-and-token), that outcome stands. Otherwise a task that completes ends as `unreported`, with the agent's last message as the summary shown on the [Delegations page](#delegation-lifecycle). A task that is `failed` or `rejected` ends as `failed`, and one that was `canceled` ends as `cancelled`.
5. If the task hasn't finished within `HERMANO_DISPATCH_TIMEOUT_MS`, Hermano calls `CancelTask` and finishes the delegation as `timed_out`. Cancelling a delegation from the dashboard also calls `CancelTask`. Either way the outcome is recorded locally even if the cancel fails, including when the agent answers that the task isn't cancelable.

![Delegation detail](.github/assets/delegation-detail.png)

### Timeouts

- **Dispatch timeout** (`HERMANO_DISPATCH_TIMEOUT_MS`, default 30m): how long a task may run. It pauses while the delegation awaits input, and while a run of the built-in agent waits for [its turn](#parallel-runs).
- **Awaiting-input timeout** (`HERMANO_AWAITING_INPUT_TIMEOUT_MS`, default 24h): how long to wait for a human reply.
- **Poll interval** (`HERMANO_POLL_INTERVAL_MS`, default 3s): global only.

Both timeouts are global (environment or Settings → Dispatch) and each rule can override them. On expiry Hermano calls `CancelTask` and finishes the delegation as `timed_out`. After a restart Hermano re-attaches to running tasks; if the agent no longer knows a task, the existing sweeper times it out.

### Parallel runs

An alert storm doesn't start dozens of runs of the built-in agent at once. These limits don't apply to A2A agents.

- **In total** (`HERMANO_GLOBAL_MAX_PARALLEL_RUNS`, default 3): how many runs may be active.
- **Per rule** (`HERMANO_PER_RULE_MAX_PARALLEL_RUNS`, default 1): how many of them may be of the same rule, so that two runs don't fix the same cause in conflicting ways. A deleted rule still counts for the delegations it made. Manual delegations only count towards the total.

The rest wait for their turn. They show as *queued*, with the limit that holds them back in the conversation:

- The oldest delegation goes first. One held back by its rule's limit doesn't block those behind it.
- A run gives up its place among the active ones while it waits for you. After your answer it needs a free one to continue, and shows as *waiting to continue* until then. It counts as as old as its delegation, so it goes ahead of alerts that came in later.
- Waiting doesn't count towards the dispatch timeout, and a queued delegation isn't timed out however long it waits.
- A queued delegation is cancelled if its alert resolves, or from the alert's page. A run that waits to continue after your answer can be cancelled too, but goes on if the alert resolves, like any other that has started.
- The message to the agent is made when the run starts, from the alert and the rule's message template as they are then. If the rule was deleted meanwhile, its template from when the alert was delegated is used.
- After a restart, the runs that had started continue first, then the oldest delegations start. If the limits were lowered, some of the runs that had started have to wait as well.
- A run that waits for an MCP server or the LLM gateway to come back (see [Outages](#outages)) keeps its place, for at most its dispatch timeout. Others would mostly run into the same outage, and starting them would only add load to it.

### Limits

A run of the built-in agent that goes in circles is also stopped by a limit. These don't apply to A2A agents.

- **Turns** (`HERMANO_MAX_TURNS`, default 50): a turn is one response of the model.
- **Tokens** (`HERMANO_MAX_TOKENS`, default 1,000,000): input and output tokens as reported by the LLM gateway, summed over all turns. Every turn sends the whole conversation again, so its input counts each time.

Each rule can override both; empty means the default. A rule's values are frozen onto the delegation when the rule matches, while the defaults are always the current ones. Manual delegations use the defaults.

A run that reaches a limit ends as `limit_exceeded`, with the limit named in the summary. The limit is checked after each turn, so the last one may exceed the token limit. No turn follows the one that reaches the limit:

- If it contains a valid `report_outcome`, it is finished as usual: the calls before the report are made, after your approval where needed, and the run ends with the reported outcome.
- Otherwise (no report, an invalid one, or one that comes with a question to you), none of its calls are made, which the conversation says, and you aren't asked anything. If it only contained text, the summary quotes it.

A delegation shows its input, output and total tokens. If the gateway doesn't report usage, they show as unknown, the token limit doesn't apply, and a warning is logged. If it only reports some of it, the counts are shown as a minimum, and the limit applies to what was reported.

## Notifying you via Pushover

If you're already pushing Alertmanager notifications straight to [Pushover](https://pushover.net), point it at Hermano instead (`HERMANO_PUSHOVER_API_TOKEN`/`HERMANO_PUSHOVER_USER_KEY`, or the Settings page) and let Hermano decide what actually deserves a push:

- **An alert fires that matches no delegation rule** → pushed immediately (nobody, human or agent, is on it) — and pushed again when it **resolves**, the same as AlertManager's own direct notifications would.
- **A delegation gets an outcome** (when the agent reports one, or when the task ends without a report): `needs_human`, `failed`, `unreported`, `timed_out`, `limit_exceeded` or `dispatch_failed` → always pushed at high priority, since it needs you; `mitigated` → always pushed at normal priority; `cancelled` is never pushed. `resolved` and `no_action_needed` → only pushed (at low priority) if `HERMANO_PUSHOVER_NOTIFY_ON_COMPLETED` (or the Settings-page toggle) is on — off by default, since the point of delegating is *not* getting paged for things the agent already handled. The agent's reported summary, root cause, actions taken and follow-up are included.
- **A delegation is waiting for your input** (the agent asked a question) → always pushed at high priority, linking to the delegation's reply view.
- **An alert fires again after previously being marked `resolved` or `mitigated`** → always pushed, whether that's the same episode that never actually stopped firing, or a brand-new episode sometime after the alert fully resolved. Either way, the fix didn't hold.
| Outcome | Priority | When sent |
| --- | --- | --- |
| `resolved`, `no_action_needed` | low (-1) | only if "notify on completed" is on |
| `mitigated` | normal (0) | always |
| `needs_human`, `failed`, `unreported`, `timed_out`, `limit_exceeded`, `dispatch_failed` | high (1) | always |
| `cancelled` | none | never |
| awaiting input | high (1) | always, linking to the reply view |

The "fired again" notification triggers after `resolved` or `mitigated`.

Nothing else pushes a notification — an alert currently being investigated stays quiet until one of the above happens.

## Upgrading from Hermes

Hermano used to delegate to Hermes through its Runs API. That is gone, and so are the `STATUS:` marker parsing, the system-prompt contract and the `/p/{name}` routing.

- **Environment variables** were renamed, with no aliases: `HERMANO_HERMES_AGENT_URL` → `HERMANO_AGENT_URL`, `HERMANO_HERMES_AGENT_API_KEY` → `HERMANO_AGENT_TOKEN`, `HERMANO_HERMES_AGENT_DISPATCH_TIMEOUT_MS` → `HERMANO_DISPATCH_TIMEOUT_MS`, `HERMANO_HERMES_POLL_INTERVAL_MS` → `HERMANO_POLL_INTERVAL_MS`. Hermano refuses to start while any `HERMANO_HERMES_*` variable is set. New: `HERMANO_AWAITING_INPUT_TIMEOUT_MS` and `HERMANO_MCP_TOKEN`.
- **Discarded:** Hermes profiles (every rule moves to the default agent, so add your agent(s) again or set `HERMANO_AGENT_URL`), the Hermes URL and key saved on the Settings page, and the system-prompt override. The saved dispatch timeout and poll interval carry over. Until an agent exists, alerts that match a rule end as `dispatch_failed` ("no default agent configured").
- **History** is converted: `completed` → `resolved`; `failed` without a run ID → `dispatch_failed`; `failed` with a run ID → `failed`; `timed_out` and `cancelled` unchanged; in-flight `pending`/`dispatched` → `cancelled` ("abandoned during the move to A2A"). Summaries are kept, and past delegations keep the profile name stored with them.
- Token usage is only tracked for [profiles](#limits), not for A2A agents.

### Hermes support

Hermes itself is **not currently supported**. Its A2A plugin doesn't yet support non-blocking send (it blocks for up to 300 s), its cancel doesn't stop the running turn, and its tasks are kept only in memory. Support will be revisited once those are fixed.
