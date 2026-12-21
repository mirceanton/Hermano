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

From the dashboard you can look through active alerts or history and decide that a given *kind* of alert (matched by labels, e.g. `alertname=KubePodCrashLooping`) should start being delegated to your A2A agent from then on. A matching alert is dispatched to the agent over A2A and its outcome is tracked end-to-end (state `pending` → `running` → `finished`, with an outcome such as `unreported`, `failed`, `timed_out`, `cancelled` or `dispatch_failed`) by polling the agent for the task's status — see [Delegating over A2A](#delegating-over-a2a) below.

Each rule can also pick *which* agent handles its alerts — see [Agents](#agents).

![Delegation rules](.github/assets/rules.png)

### Selective Pushover notifications

Point Alertmanager at Hermano alone (not also at Pushover directly) and Hermano becomes the single hop in between, deciding what's actually worth interrupting you for — see [Notifying you via Pushover](#notifying-you-via-pushover) below.

## Configuration

All configuration options are exposed via environment variables — see `apps/server/.env.example` for the full annotated list.

| Variable | Default | Description |
| --- | --- | --- |
| `HERMANO_DATABASE_PATH` | *(required)* | SQLite database file path |
| `HERMANO_PORT` | `8080` | HTTP listen port |
| `HERMANO_PUBLIC_URL` | *(unset)* | The externally-reachable origin Hermano is served at, e.g. `https://hermano.example.com`. Used to build links back into the dashboard (Pushover's "View in Hermano" link, OIDC's redirect default). Left unset, those links fall back to `http://127.0.0.1:<port>`, which only works from the server itself |
| `HERMANO_WEBHOOK_SHARED_SECRET` | *(unset = open)* | Optional bearer-token check on `POST /api/webhook` — Alertmanager can't do OIDC, so this is the only auth available for that endpoint |
| `HERMANO_AGENT_URL` | *(unset)* | The URL of an A2A agent's agent card, e.g. `http://agent.ai.svc.cluster.local:8080/.well-known/agent-card.json`. Set = a read-only `default (env)` agent is created or updated at startup and is always the default agent. Unset = agents are managed from the Settings page only — see [Agents](#agents) |
| `HERMANO_AGENT_TOKEN` | *(unset)* | Bearer token sent to the `default (env)` agent, if it requires one |
| `HERMANO_MCP_TOKEN` | *(unset)* | Bearer token agents must present to Hermano's MCP server at `/mcp`. While unset (here and on the Settings page), the MCP server rejects every request — see [Reporting outcomes over MCP](#reporting-outcomes-over-mcp) |
| `HERMANO_DISPATCH_TIMEOUT_MS` | `1800000` (30m) | How long to poll a dispatched task before giving up and marking it `timed_out` (the agent is also asked to cancel the task) |
| `HERMANO_AWAITING_INPUT_TIMEOUT_MS` | `86400000` (24h) | How long a delegation may wait for your reply to the agent's question before its task is cancelled and the delegation marked `timed_out` — see [Answering an agent's question](#answering-an-agents-question) |
| `HERMANO_POLL_INTERVAL_MS` | `3000` | How often to poll a dispatched task's status |
| `HERMANO_ALERTMANAGER_URL` | *(unset = disabled)* | Alertmanager's own API root, e.g. `http://alertmanager.monitoring.svc.cluster.local:9093`. Unset = alerts are resolved solely via webhook delivery; set = a periodic job also reconciles against Alertmanager's live alert list — see [Alert Archival on Resolution](#alert-archival-on-resolution) |
| `HERMANO_ALERTMANAGER_RECONCILE_INTERVAL_MS` | `300000` (5m) | How often the reconciliation job above polls Alertmanager |
| `STATIC_WEB_DIR` | *(unset)* | Absolute path to the built web SPA — set in production so this same process serves both the API and the frontend |

> **Upgrading:** the former `HERMANO_HERMES_*` variables were renamed (`HERMANO_HERMES_AGENT_URL` → `HERMANO_AGENT_URL`, `HERMANO_HERMES_AGENT_API_KEY` → `HERMANO_AGENT_TOKEN`, `HERMANO_HERMES_AGENT_DISPATCH_TIMEOUT_MS` → `HERMANO_DISPATCH_TIMEOUT_MS`, `HERMANO_HERMES_POLL_INTERVAL_MS` → `HERMANO_POLL_INTERVAL_MS`). There are no aliases: Hermano refuses to start while any `HERMANO_HERMES_*` variable is set. The dispatch timeout and poll interval saved on the Settings page carry over unchanged; the Hermes URL and key saved there, and all Hermes profiles, are discarded — see [Agents](#agents).
| `OIDC_ISSUER_URL` / `OIDC_CLIENT_ID` / `OIDC_CLIENT_SECRET` / `OIDC_REDIRECT_URL` / `SESSION_SECRET` | *(unset = single-user mode)* | Gate the dashboard behind OIDC login (Authelia, Authentik, Keycloak, ...). If any of the first three is set, all three plus `SESSION_SECRET` (32+ chars) are required |
| `OIDC_REQUIRED_GROUP` / `OIDC_GROUPS_CLAIM` | *(unset = any authenticated user)* / `groups` | Restrict login to users whose ID token claim `OIDC_GROUPS_CLAIM` (a string array or string; dotted paths like `resource_access.<clientId>.roles` reach nested claims) contains `OIDC_REQUIRED_GROUP`. Others get a 403. Keycloak's leading `/` on full group paths is ignored. The claim must be present in the **ID token** (Keycloak: enable "Add to ID token" on the mapper). Only applies when OIDC is configured via env vars |
| `HERMANO_PUSHOVER_API_TOKEN` / `HERMANO_PUSHOVER_USER_KEY` | *(unset = disabled)* | [Pushover](https://pushover.net) application token and user/group key. Leave both unset to disable notifications entirely |
| `HERMANO_PUSHOVER_NOTIFY_ON_COMPLETED` | `false` | Whether a successful fix also sends a (low-priority) Pushover notification — see [Notifying you via Pushover](#notifying-you-via-pushover) |
| `LOG_LEVEL` | `info` | `fatal` / `error` / `warn` / `info` / `debug` / `trace` |

All of the above except `HERMANO_DATABASE_PATH`/`HERMANO_PORT`/`STATIC_WEB_DIR`/`LOG_LEVEL`/`HERMANO_WEBHOOK_SHARED_SECRET`/`HERMANO_ALERTMANAGER_URL`/`HERMANO_ALERTMANAGER_RECONCILE_INTERVAL_MS` (and `OIDC_*`, which requires a restart) are also editable from the in-app Settings page — an environment variable, when set, always takes priority over whatever's saved there.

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

## Delegating over A2A

Hermano is a generic client for the [A2A (Agent2Agent) protocol](https://a2a-protocol.org), version 1.0, over JSON-RPC, so any A2A-compliant agent runtime can handle your alerts. The agent must support **non-blocking send**: Hermano doesn't wait for the agent to finish, it only needs a task back.

![Delegations page](.github/assets/delegations.png)

The flow, entirely inside one background worker per delegated alert:

1. A delegation rule matches an alert → its state becomes `pending`.
2. Hermano fetches the agent card of the delegation's [agent](#agents) and sends the alert, rendered through the [message template](#message-templates), as a message in a fresh A2A context, asking the agent to return as soon as it has created a task (`returnImmediately`). It stores the returned task ID → `running`. If the agent doesn't return a task within 15 seconds, it doesn't support non-blocking send, and the delegation ends as `dispatch_failed`.
3. Hermano polls `GetTask` every `HERMANO_POLL_INTERVAL_MS` until the task finishes. A task the agent already finished in its send response is handled without polling.
4. A finished task ends the delegation. If the agent [reported an outcome](#reporting-outcomes-over-mcp), that outcome stands. Otherwise a task that completes ends as `unreported`, with the agent's last message as the summary shown on the [Delegations page](#using-the-dashboard). A task that is `failed` or `rejected` ends as `failed`, and one that was `canceled` ends as `cancelled`.
5. If the task hasn't finished within `HERMANO_DISPATCH_TIMEOUT_MS`, Hermano calls `CancelTask` and finishes the delegation as `timed_out`. Cancelling a delegation from the dashboard also calls `CancelTask`. Either way the outcome is recorded locally even if the cancel fails, including when the agent answers that the task isn't cancelable.

![Delegation detail](.github/assets/delegation-detail.png)

### Answering an agent's question

An agent can stop and ask you something: its task moves to A2A `input-required` (or `auth-required`) and the delegation becomes `awaiting_input`.

- The agent's message appears in the delegation's conversation (`/delegations/:id`, from the alert page's **Reply to the agent** button), with any links clickable, and a **reply box** under it. Your reply goes to the same A2A task and context, and the delegation goes back to `running`.
- Each reply records who sent it — the logged-in OIDC user, or the local owner in single-user mode — and shows it in the conversation and on the alert's timeline.
- You get a [high-priority Pushover notification](#notifying-you-via-pushover) linking to the reply view.
- While the delegation waits, `HERMANO_DISPATCH_TIMEOUT_MS` stops counting; `HERMANO_AWAITING_INPUT_TIMEOUT_MS` (or the Settings page) applies instead. When it expires, Hermano calls `CancelTask` and finishes the delegation as `timed_out`.
- If the alert resolves while the delegation waits, there's nothing left to answer: the task is cancelled and the outcome is `cancelled` ("alert resolved before input was given"). A delegation that is still running isn't affected when its alert resolves.
- A restart picks up delegations that were waiting, with their original awaiting-input deadline.

#### Kagent human-in-the-loop requests

When an agent's card advertises [Kagent's human-in-the-loop extension](https://github.com/kagent-dev/kagent) (`https://kagent.dev/extensions/hitl/v1`), Hermano activates it (`A2A-Extensions` header) and shows the agent's structured requests instead of plain text. Other agents keep the text reply box.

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

- **Only tool approvals** (Kagent's human-in-the-loop extension, so it needs an agent that advertises it). Every tool of the request is approved, and the delegation never shows as `awaiting_input` for it.
- **Questions and sign-in links still go to a human:** the delegation moves to `awaiting_input` and you are notified as usual. So does a request that mixes a tool approval with a question or sign-in, and a tool approval whose tool needs a sign-in.
- If an automatic approval can't be delivered to the agent, the delegation falls back to `awaiting_input` for a human.
- Each automatic approval is logged in the conversation as a decision, authored by what turned yolo on: `auto-approve (rule "name")`, `auto-approve (manual delegation)` or `auto-approve (turned on by <user>)`.

Yolo means the agent can run its tools unsupervised, so only turn it on for rules whose remediations you trust.

## Message templates

The message Hermano sends to an agent is rendered from a [Mustache](https://mustache.github.io/)-style template with no logic: only `{{variable}}` substitution. The **default template** is edited on the Settings page, starts as the built-in one and can be reset to it at any time. Each delegation rule can **override** it in its edit dialog; an empty override means the default is used. Both editors preview the rendered message against a real alert (the latest one, or any firing alert you pick).

A reference to an unknown variable (or an unset label) renders as empty and never breaks dispatch. After the rendered body, Hermano always appends the fixed outcome-reporting footer (the delegation's token and the `report_outcome` instructions); templates can't change or remove it.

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

## Reporting outcomes over MCP

Agents report their result by calling a tool on an MCP server that Hermano hosts, instead of Hermano parsing their text. It is served over [Streamable HTTP](https://modelcontextprotocol.io/specification/2025-06-18/basic/transports#streamable-http) at `/mcp` of Hermano's own origin (e.g. `https://hermano.example.com/mcp`) and offers a single tool, `report_outcome`. Point your agent runtime's MCP configuration at that URL.

**Access.** Every request needs `Authorization: Bearer <token>`, where the token is `HERMANO_MCP_TOKEN` or the MCP token saved on the Settings page (the environment variable wins). It is one global token, shared by all agents, and it is the only credential for `/mcp` (OIDC doesn't apply). Without a token configured, or with a wrong one, requests are rejected (`503` and `401`).

**The delegation token.** Each delegation gets its own random token, not its database ID. Hermano appends a **fixed footer** to every message it sends, after the message body, which tells the agent to call `report_outcome` with that token when it's done. Message templates can never change or remove the footer. It looks like this:

```
---
When you are done, call the `report_outcome` tool on Hermano's MCP server exactly once, with:
- delegation_token: <the delegation's token>
- outcome: one of resolved, mitigated, no_action_needed, needs_human, failed
- summary: what you found and did (Markdown)
- optionally root_cause, actions_taken (a list) and follow_up
```

**The `report_outcome` tool:**

| Argument | Required | Description |
|---|---|---|
| `delegation_token` | yes | The token from the footer |
| `outcome` | yes | `resolved`, `mitigated`, `no_action_needed`, `needs_human` or `failed` |
| `summary` | yes | What the agent found and did, in Markdown |
| `root_cause` | no | The root cause, if found |
| `actions_taken` | no | A list of the actions taken |
| `follow_up` | no | Anything a human should still follow up on |

**Rules.**

- A valid report is recorded straight away, even while the task is still running. Hermano keeps tracking the task until it ends (and still cancels it at the dispatch timeout), but the reported outcome and summary stand.
- The **first report wins**. A second report, a report for a delegation that has already finished, timed out or been cancelled, and an unknown token all get a tool error saying why.
- A task that ends without a report still ends as `unreported`, with the agent's last message as the summary.
- `summary`, `root_cause`, `actions_taken` and `follow_up` are shown as sections on the delegation's detail view and in the Pushover notification.

## Agents

An **agent** is an A2A agent that delegations are sent to. Each has:

- a **name**;
- the URL of its **agent card**, e.g. `http://agent.ai.svc.cluster.local:8080/.well-known/agent-card.json`;
- **authentication**: none, a bearer token (sent as `Authorization: Bearer <token>`), or custom fixed headers (sent as-is with every request). Secrets are write-only: the dashboard never shows them again once saved.

Agents are created, edited and deleted under **Settings → Agents**. Exactly one agent is the **default**. It handles every rule that doesn't pick an agent, and manual *delegate*/*retry* actions from the dashboard. The first agent you add becomes the default; use **Make default** to move it.

To use a different agent for some alerts, pick it under **Rules → add or edit a rule → Agent**; leave it empty to use the default. A typical split looks like this:

| Rule | Matchers | Agent |
| --- | --- | --- |
| everything critical | `severity=critical` | *Default* |
| database trouble | `severity=critical`, `team=data` | `db-bot` |

When several rules match one alert, **the most specific rule wins** — the one with the most matchers — and a tie goes to the older rule. So `db-bot` gets the `team=data` alerts even though the broader rule was created first.

### Defining the default agent with environment variables

Set `HERMANO_AGENT_URL` (and `HERMANO_AGENT_TOKEN`, if the agent needs a bearer token) and Hermano creates or updates an agent named `default (env)` at every startup:

```text
HERMANO_AGENT_URL=http://agent.<namespace>.svc.cluster.local:8080/.well-known/agent-card.json
HERMANO_AGENT_TOKEN=<bearer token, if the agent requires one>
```

It is read-only in the dashboard and always the default agent, so no other agent can be made the default while it exists. Unsetting `HERMANO_AGENT_URL` removes it again at the next startup (rules that picked it fall back to the default agent).

Worth knowing:

- There's no catch-all rule: every rule still needs at least one matcher. To send "most" alerts to one agent, use a broad matcher such as `severity=critical`, and add narrower rules for the exceptions.
- An agent's credentials are its own and are only ever sent to that agent's URL.
- The default agent can't be deleted until another agent is made the default, and an agent still used by a rule can't be deleted — move or delete those rules first — so a rule can never silently fall back to a different agent.
- Each delegation records which agent it was sent to, shown on the alert, Delegations page and timeline. Cancelling a task cancels it on that same agent, even if the default has changed since. If that agent has since been deleted, the cancel is recorded locally only.
- A delegation that needs the default agent when none exists ends as `dispatch_failed` with the summary "no default agent configured".
- The dispatch timeout and poll interval are shared by all agents (Settings → Dispatch).
- A rule can override the dispatch timeout and the awaiting-input timeout (for example a longer budget for slow database investigations); leave them empty to use the global values from Settings → Dispatch. The poll interval can't be overridden. The values are frozen onto each delegation when the rule matches, so editing a rule doesn't affect delegations already running, while a global change still applies to delegations whose rule has no override.
- **Upgrading from Hermes profiles:** profiles, and the Hermes URL and key that were saved on the Settings page, are discarded rather than migrated. Every rule moves to the default agent, so add your agent(s) again (or set `HERMANO_AGENT_URL`) after upgrading. Past delegations keep the profile name stored with them, so history still shows where they went.

## Notifying you via Pushover

If you're already pushing Alertmanager notifications straight to [Pushover](https://pushover.net), point it at Hermano instead (`HERMANO_PUSHOVER_API_TOKEN`/`HERMANO_PUSHOVER_USER_KEY`, or the Settings page) and let Hermano decide what actually deserves a push:

- **An alert fires that matches no delegation rule** → pushed immediately (nobody, human or agent, is on it) — and pushed again when it **resolves**, the same as AlertManager's own direct notifications would.
- **A delegation gets an outcome** (when the agent reports one, or when the task ends without a report): `needs_human`, `failed`, `unreported`, `timed_out` or `dispatch_failed` → always pushed at high priority, since it needs you; `mitigated` → always pushed at normal priority; `cancelled` is never pushed. `resolved` and `no_action_needed` → only pushed (at low priority) if `HERMANO_PUSHOVER_NOTIFY_ON_COMPLETED` (or the Settings-page toggle) is on — off by default, since the point of delegating is *not* getting paged for things the agent already handled. The agent's reported summary, root cause, actions taken and follow-up are included.
- **A delegation is waiting for your input** (the agent asked a question) → always pushed at high priority, linking to the delegation's reply view.
- **An alert fires again after previously being marked `resolved` or `mitigated`** → always pushed, whether that's the same episode that never actually stopped firing, or a brand-new episode sometime after the alert fully resolved. Either way, the fix didn't hold.

Nothing else pushes a notification — an alert currently being investigated stays quiet until one of the above happens.
