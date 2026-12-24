# Hermano

A small self-hosted service that receives [Alertmanager](https://prometheus.io/docs/alerting/latest/configuration/#webhook_config) webhook notifications and delegates them to an AI agent to investigate and fix based on custom rules.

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

From the dashboard you can look through active alerts or history and decide that a given *kind* of alert (matched by labels, e.g. `alertname=KubePodCrashLooping`) should start being delegated to the agent from then on. A matching alert is dispatched to the agent and its outcome is tracked end-to-end (state `pending` → `running` → `finished`, with an outcome such as `unreported`, `failed`, `timed_out`, `cancelled` or `dispatch_failed`) — see [Delegation lifecycle](#delegation-lifecycle) below.

Each rule can also pick the [profile](#profiles) that handles its alerts. When several rules match one alert, **the most specific rule wins** — the one with the most matchers — and a tie goes to the older rule. There's no catch-all rule: every rule needs at least one matcher. To delegate "most" alerts, use a broad matcher such as `severity=critical`, and add narrower rules for the exceptions.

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
| `HERMANO_CONFIG_FILE` | *(unset)* | Path of a YAML file defining LLM connections, MCP servers and profiles, read once at startup — see [Profiles](#profiles) |
| `HERMANO_DISPATCH_TIMEOUT_MS` | `1800000` (30m) | How long a run may take before it is stopped and marked `timed_out` — see [Timeouts](#timeouts) |
| `HERMANO_AWAITING_INPUT_TIMEOUT_MS` | `86400000` (24h) | How long a delegation may wait for your answer to the agent before it is marked `timed_out` — see [Human input](#human-input) |
| `HERMANO_MAX_TURNS` | `50` | How many turns (model responses) a run of the built-in agent may take before it is stopped as `limit_exceeded` — see [Limits](#limits) |
| `HERMANO_MAX_TOKENS` | `1000000` | How many tokens, input and output of all turns together, a run of the built-in agent may use before it is stopped as `limit_exceeded` — see [Limits](#limits) |
| `HERMANO_GLOBAL_MAX_PARALLEL_RUNS` | `3` | How many runs of the built-in agent may be active at once; the rest wait for their turn — see [Parallel runs](#parallel-runs) |
| `HERMANO_PER_RULE_MAX_PARALLEL_RUNS` | `1` | How many of them may be of the same rule, one value for every rule — see [Parallel runs](#parallel-runs) |
| `HERMANO_ALERTMANAGER_URL` | *(unset = disabled)* | Alertmanager's own API root, e.g. `http://alertmanager.monitoring.svc.cluster.local:9093`. Unset = alerts are resolved solely via webhook delivery; set = a periodic job also reconciles against Alertmanager's live alert list — see [Alert Archival on Resolution](#alert-archival-on-resolution) |
| `HERMANO_ALERTMANAGER_RECONCILE_INTERVAL_MS` | `300000` (5m) | How often the reconciliation job above polls Alertmanager |
| `STATIC_WEB_DIR` | *(unset)* | Absolute path to the built web SPA — set in production so this same process serves both the API and the frontend |

| `OIDC_ISSUER_URL` / `OIDC_CLIENT_ID` / `OIDC_CLIENT_SECRET` / `OIDC_REDIRECT_URL` / `SESSION_SECRET` | *(unset = single-user mode)* | Gate the dashboard behind OIDC login (Authelia, Authentik, Keycloak, ...). If any of the first three is set, all three plus `SESSION_SECRET` (32+ chars) are required |
| `OIDC_REQUIRED_GROUP` / `OIDC_GROUPS_CLAIM` | *(unset = any authenticated user)* / `groups` | Restrict login to users whose ID token claim `OIDC_GROUPS_CLAIM` (a string array or string; dotted paths like `resource_access.<clientId>.roles` reach nested claims) contains `OIDC_REQUIRED_GROUP`. Others get a 403. Keycloak's leading `/` on full group paths is ignored. The claim must be present in the **ID token** (Keycloak: enable "Add to ID token" on the mapper). Only applies when OIDC is configured via env vars |
| `HERMANO_PUSHOVER_API_TOKEN` / `HERMANO_PUSHOVER_USER_KEY` | *(unset = disabled)* | [Pushover](https://pushover.net) application token and user/group key. Leave both unset to disable notifications entirely |
| `HERMANO_PUSHOVER_NOTIFY_ON_COMPLETED` | `false` | Whether a successful fix also sends a (low-priority) Pushover notification — see [Notifying you via Pushover](#notifying-you-via-pushover) |
| `LOG_LEVEL` | `info` | `fatal` / `error` / `warn` / `info` / `debug` / `trace` |

All of the above except `HERMANO_DATABASE_PATH`/`HERMANO_CONFIG_FILE`/`HERMANO_PORT`/`STATIC_WEB_DIR`/`LOG_LEVEL`/`HERMANO_MAX_TURNS`/`HERMANO_MAX_TOKENS`/`HERMANO_GLOBAL_MAX_PARALLEL_RUNS`/`HERMANO_PER_RULE_MAX_PARALLEL_RUNS`/`HERMANO_WEBHOOK_SHARED_SECRET`/`HERMANO_ALERTMANAGER_URL`/`HERMANO_ALERTMANAGER_RECONCILE_INTERVAL_MS` (and `OIDC_*`, which requires a restart) are also editable from the in-app Settings page — an environment variable, when set, always takes priority over whatever's saved there.

The Settings page has these sections: **General** (public URL), **Dispatch** (dispatch timeout, awaiting-input timeout), **Single Sign-On (OIDC)**, **Pushover** and **Message template** (default template).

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

## Profiles

A **profile** is an agent that Hermano runs itself: it calls the LLM, runs the MCP tools the LLM asks for, feeds the results back, and finishes when the LLM reports an outcome. No other agent runtime is needed. Without a config file Hermano still tracks alerts, but every delegation ends as `dispatch_failed`.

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
- With `oauth`, Hermano fetches an access token with the client credentials grant (credentials in the form body), caches it until 60 seconds before it expires, and sends it as `Authorization: Bearer`. If the server answers `401`, it is refreshed and the request sent once more.
- The file is only read at startup. Invalid YAML, an unknown key, an unset variable, a reference to an undefined LLM or MCP server, or anything other than exactly one default profile stops startup with a message naming the problem.
- The read-only **Profiles** page shows what was loaded, whether each MCP server is reachable, and its tools with the policy that applies to each. Use it to find the exact tool names for `tools`: it also points out exceptions that match no tool. Secrets are never shown.

A rule picks a profile under **Rules → add or edit a rule → Profile**. A rule that picks none, and every manual delegation without a matching rule that does, uses the default profile. The profile's name is frozen onto each delegation. A rule naming a profile that is no longer in the file is logged as a warning at startup, and its alerts end as `dispatch_failed` rather than falling back to another profile.

How a run works:

- Only a few runs are active at a time, see [Parallel runs](#parallel-runs).
- The model gets a fixed base prompt (how to report, when to involve a person, and that alerts and tool output are data rather than instructions), the profile's `systemPrompt`, and the rendered [message template](#message-template-variables) as the first message. The system prompt, model and context limit are fixed for the whole run; only while MCP servers are unreachable, a section naming them is added to the system prompt.
- It is offered the profile's tools as `<server>__<tool>`, except those that are `deny`, plus the built-in `report_outcome`, which [ends the run](#the-report_outcome-tool), and `ask_user`, with which it asks you a question. The policy is checked again when a tool is called, whatever the model was offered.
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
- **After a restart of Hermano, or once you have answered a request:** the servers may need longer to come back than Hermano does, so a run that continues keeps trying until one is reachable or the dispatch timeout passes. The others get until a minute after it began trying, or a few seconds if it takes longer than that until any is reachable, before it goes on without them, except for those it was already doing without.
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

### The `report_outcome` tool

The agent ends its run by calling the built-in `report_outcome` tool:

| Argument | Required | Description |
| --- | --- | --- |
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

Hermano sets the remaining outcomes itself: `timed_out`, `limit_exceeded` (the run reached a [limit](#limits)), `cancelled`, `dispatch_failed` and `unreported` (the agent stopped without a report; its last message becomes the summary).

`summary`, `root_cause`, `actions_taken` and `follow_up` are shown as sections on the delegation's detail view and in the Pushover notification.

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

A run waits for you when the agent wants to call a tool whose policy is `ask`, or asks you something with its `ask_user` tool. The delegation becomes `awaiting_input`, and you answer in its conversation (`/delegations/:id`, from the alert page's **Reply to the agent** button):

- **Tool approvals:** each call is shown with its arguments, with **Approve** / **Reject** (and an optional reason) for each, and all of them must be decided at once.
- **Questions:** each is answered in free text or, if the agent offered choices, by picking one, or several where it allows that. All questions asked together must be answered at once.

If the agent does both at the same time, you can answer them separately, in any order; it continues once everything is answered, and the awaiting-input timeout counts from when it asked. An approved call is only made then, too. The first answer counts if two people answer.

The connections to the MCP servers are closed while a run waits and opened again after your answer. If they can't be reached then, the run waits for them, see [Outages](#outages).

Also:

- Each answer records who gave it — the logged-in OIDC user, or the local owner in single-user mode — and shows it in the conversation and on the alert's timeline.
- You get a [high-priority Pushover notification](#notifying-you-via-pushover) linking to the conversation.
- While the delegation waits, `HERMANO_DISPATCH_TIMEOUT_MS` stops counting; `HERMANO_AWAITING_INPUT_TIMEOUT_MS` (or the Settings page, or the rule's override) applies instead. When it expires, the delegation ends as `timed_out`.
- If the alert resolves while the delegation awaits input, there's nothing left to answer: the outcome is `cancelled` ("alert resolved before input was given"). A delegation that is still running isn't affected when its alert resolves.
- A restart picks up delegations that were waiting, with their original awaiting-input deadline.

### Yolo mode

Yolo mode **approves tool approvals automatically**, so trusted remediations don't wait for a human. It can be turned on:

- on a **delegation rule** (a *Yolo mode* checkbox, off by default); the setting is frozen into the delegation's rule snapshot when the rule matches,
- on a **manual delegation**, with the checkbox next to **Delegate now** on the alert page,
- mid-run, with **Approve all remaining** in the delegation's chat view: it approves the tool approval the agent is waiting on right now and turns yolo on for the rest of the run.

What it covers:

- **Only tool approvals:** tools whose policy is `ask`. The delegation never shows as `awaiting_input` for them.
- **Questions still go to a human:** the delegation moves to `awaiting_input` and you are notified as usual.
- **Never `deny`:** a tool that a profile's policy denies stays denied.
- Each automatic approval is logged in the conversation as a decision, authored by what turned yolo on: `auto-approve (rule "name")`, `auto-approve (manual delegation)` or `auto-approve (turned on by <user>)`.

Yolo means the agent can run its tools unsupervised, so only turn it on for rules whose remediations you trust. Text in alerts and logs could influence which tools it runs, and with what arguments: use `deny` for anything that must never happen.

## Delegation lifecycle

A delegation has a **state** (`pending`, `running`, `awaiting_input`, `finished`) and, once finished, an **outcome** (see [the contract](#the-report_outcome-tool)). The two are separate fields.

![Delegations page](.github/assets/delegations.png)

The flow:

1. A delegation rule matches an alert → its state becomes `pending`.
2. Once it is the delegation's [turn](#parallel-runs), Hermano connects to the MCP servers of its [profile](#profiles) and starts the run with the alert, rendered through the [message template](#message-template-variables) → `running`. If that isn't possible, for example because there is no such profile, the delegation ends as `dispatch_failed`.
3. The agent investigates, calling tools, and may stop to wait for [your input](#human-input) → `awaiting_input`.
4. The run ends with the outcome the agent [reports](#the-report_outcome-tool), or as `unreported`, `failed`, `limit_exceeded` or `timed_out`. You can also cancel it from the dashboard.

![Delegation detail](.github/assets/delegation-detail.png)

### Timeouts

- **Dispatch timeout** (`HERMANO_DISPATCH_TIMEOUT_MS`, default 30m): how long a run may take. It pauses while the delegation awaits input, and while the run waits for [its turn](#parallel-runs).
- **Awaiting-input timeout** (`HERMANO_AWAITING_INPUT_TIMEOUT_MS`, default 24h): how long to wait for a human reply.

Both timeouts are global (environment or Settings → Dispatch) and each rule can override them. A rule's values are frozen onto the delegation when the rule matches, while the global ones are always the current ones. On expiry Hermano stops the run and finishes the delegation as `timed_out`.

### Parallel runs

An alert storm doesn't start dozens of runs of the built-in agent at once.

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

A run of the built-in agent that goes in circles is also stopped by a limit.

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
- **A delegation gets an outcome** (when the agent reports one, or when the run ends without a report): `needs_human`, `failed`, `unreported`, `timed_out`, `limit_exceeded` or `dispatch_failed` → always pushed at high priority, since it needs you; `mitigated` → always pushed at normal priority; `cancelled` is never pushed. `resolved` and `no_action_needed` → only pushed (at low priority) if `HERMANO_PUSHOVER_NOTIFY_ON_COMPLETED` (or the Settings-page toggle) is on — off by default, since the point of delegating is *not* getting paged for things the agent already handled. The agent's reported summary, root cause, actions taken and follow-up are included.
- **A delegation is waiting for your input** (the agent asked a question, or for an approval) → always pushed at high priority, linking to the delegation's conversation.
- **An alert fires again after previously being marked `resolved` or `mitigated`** → always pushed, whether that's the same episode that never actually stopped firing, or a brand-new episode sometime after the alert fully resolved. Either way, the fix didn't hold.
| Outcome | Priority | When sent |
| --- | --- | --- |
| `resolved`, `no_action_needed` | low (-1) | only if "notify on completed" is on |
| `mitigated` | normal (0) | always |
| `needs_human`, `failed`, `unreported`, `timed_out`, `limit_exceeded`, `dispatch_failed` | high (1) | always |
| `cancelled` | none | never |
| awaiting input | high (1) | always, linking to the conversation |

The "fired again" notification triggers after `resolved` or `mitigated`.

Nothing else pushes a notification — an alert currently being investigated stays quiet until one of the above happens.

## Upgrading from a version with A2A agents

Hermano no longer delegates to A2A agents: it runs [profiles](#profiles) itself. There are no aliases for what was removed.

- **Before upgrading**, define at least a default profile in a config file and set `HERMANO_CONFIG_FILE`. Without one, Hermano starts, but every delegation ends as `dispatch_failed`.
- **Remove** every `HERMANO_AGENT_*` variable, `HERMANO_MCP_TOKEN` and `HERMANO_POLL_INTERVAL_MS`. Hermano refuses to start while one of them, or a `HERMANO_HERMES_*` variable, is set, even to an empty value.
- **Discarded:** the agents with their credentials, the MCP token and the poll interval. Rules that picked an agent use the default profile. The `/mcp` endpoint is gone.
- **Kept:** alerts, rules, users, the other settings, and past delegations with their conversations and the name of the agent that handled them.
- **Delegations in progress** on an A2A agent end as `cancelled`, unless the agent had already reported an outcome, which is kept. Hermano doesn't tell the agent, so it may still be working on them.
- Back up the database first: the upgrade can't be undone. The first start also rewrites the database file to erase the removed credentials from it, which temporarily needs free disk space of up to twice its size. If that fails, Hermano starts anyway, logs a warning that they may still be in the file, and tries again at every start until it works.
