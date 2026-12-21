# Hermano

A small self-hosted service that receives [Alertmanager](https://prometheus.io/docs/alerting/latest/configuration/#webhook_config) webhook notifications and delegates them to Hermes to investigate and fix based on custom rules.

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

From the dashboard you can look through active alerts or history and decide that a given *kind* of alert (matched by labels, e.g. `alertname=KubePodCrashLooping`) should start being delegated to your [Hermes agent](https://github.com/NousResearch/hermes-agent) from then on. A matching alert is dispatched via Hermes' OpenAI-compatible Runs API and its outcome is tracked end-to-end (state `pending` → `running` → `finished`, with an outcome such as `resolved`, `failed`, `timed_out`, `cancelled` or `dispatch_failed`) by directly polling Hermes for the run's status — see [Delegating to Hermes](#delegating-to-hermes) below.

Each rule can also pick *which* Hermes profile handles its alerts — see [Routing rules to different Hermes profiles](#routing-rules-to-different-hermes-profiles).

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
| `HERMANO_AGENT_URL` | *(unset)* | Hermes' OpenAI-compatible API server root, e.g. `http://hermes-api.ai.svc.cluster.local:8642`. Unset = rules still match, but nothing is ever dispatched (every match ends up `failed`) |
| `HERMANO_AGENT_TOKEN` | *(unset)* | Bearer token for that API (Hermes' configured `API_SERVER_KEY`), if it requires one |
| `HERMANO_DISPATCH_TIMEOUT_MS` | `1800000` (30m) | How long to poll a dispatched Hermes run before giving up and marking it `timed_out` (the run is also told to stop) |
| `HERMANO_POLL_INTERVAL_MS` | `3000` | How often to poll a dispatched run's status |
| `HERMANO_ALERTMANAGER_URL` | *(unset = disabled)* | Alertmanager's own API root, e.g. `http://alertmanager.monitoring.svc.cluster.local:9093`. Unset = alerts are resolved solely via webhook delivery; set = a periodic job also reconciles against Alertmanager's live alert list — see [Alert Archival on Resolution](#alert-archival-on-resolution) |
| `HERMANO_ALERTMANAGER_RECONCILE_INTERVAL_MS` | `300000` (5m) | How often the reconciliation job above polls Alertmanager |
| `STATIC_WEB_DIR` | *(unset)* | Absolute path to the built web SPA — set in production so this same process serves both the API and the frontend |

> **Upgrading:** the former `HERMANO_HERMES_*` variables were renamed (`HERMANO_HERMES_AGENT_URL` → `HERMANO_AGENT_URL`, `HERMANO_HERMES_AGENT_API_KEY` → `HERMANO_AGENT_TOKEN`, `HERMANO_HERMES_AGENT_DISPATCH_TIMEOUT_MS` → `HERMANO_DISPATCH_TIMEOUT_MS`, `HERMANO_HERMES_POLL_INTERVAL_MS` → `HERMANO_POLL_INTERVAL_MS`). There are no aliases: Hermano refuses to start while any `HERMANO_HERMES_*` variable is set. Values saved on the Settings page carry over unchanged.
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

## Delegating to Hermes

Hermes exposes an [OpenAI-compatible API server](https://hermes-agent.nousresearch.com/docs/user-guide/features/api-server) with an async Runs API (`POST /v1/runs` to start an agentic run with its full configured toolset, `GET /v1/runs/{id}` to poll it, `POST /v1/runs/{id}/stop` to cancel it) — Hermano talks to that directly rather than firing a webhook and waiting for a callback.

![Delegations page](.github/assets/delegations.png)

The flow, entirely inside one background worker per delegated alert:

1. A delegation rule matches an alert → its state becomes `pending`.
2. Hermano calls `POST /v1/runs` (Bearer-authed) with the alert's details as `input` and a fixed `instructions` contract → `running`.
3. It then polls `GET /v1/runs/{id}` until Hermes reports the run `completed`/`failed`/`cancelled`; the delegation then finishes with outcome `resolved` or `failed`.
4. Hermes' Runs API has no client-supplied tool-calling, so there's no structured way for the agent to signal success vs. failure — the `instructions` require the agent's response to end with a literal `STATUS: completed` or `STATUS: failed` marker as its last line, which Hermano parses out; everything before it becomes the postmortem shown on the [Delegations page](#using-the-dashboard). A response that omits the marker is conservatively reported as `failed`.
5. If the run hasn't reached a terminal state within `HERMANO_DISPATCH_TIMEOUT_MS`, Hermano stops it and finishes the delegation as `timed_out`.

Hermes' own per-run `usage` accounting (real, server-side token counts — not the agent's self-report) is stored alongside the outcome and shown as the "Tokens Used" stat on the Overview page.

![Delegation detail](.github/assets/delegation-detail.png)

### Hermes-side configuration

Enable the API server in Hermes' `config.yaml` (this lives in the Hermes deployment, not in this repo):

```yaml
gateway:
  api_server:
    enabled: true
    host: "0.0.0.0" # binds 127.0.0.1-only otherwise - unreachable from another pod
    port: 8642
    key: "${API_SERVER_KEY}"
```

Then point Hermano at it:

```text
HERMANO_AGENT_URL=http://hermes.<namespace>.svc.cluster.local:8642
HERMANO_AGENT_TOKEN=<the same API_SERVER_KEY>
```

### Routing rules to different Hermes profiles

If you run several Hermes profiles (say, a general-purpose bot and a specialist one) you can send different alerts to different ones. A **Hermano profile** is just a named Hermes endpoint — a base URL plus an optional API key — so it works however you expose your Hermes profiles: each with its own API server (own port and `API_SERVER_KEY`), or under per-profile URLs on a shared gateway.

1. **Settings → Hermes Profiles → Add profile**: give it a name, the URL of that Hermes' API server, and its API key.
2. **Rules → add or edit a rule → Hermes profile**: pick the profile that should handle alerts matching that rule.

The endpoint configured under **Settings → Hermes Agent** (or via `HERMANO_AGENT_URL`) is the **default**: any rule that doesn't pick a profile uses it, so existing setups keep working unchanged. A typical split looks like this:

| Rule | Matchers | Profile |
| --- | --- | --- |
| everything critical | `severity=critical` | *Default* |
| database trouble | `severity=critical`, `team=data` | `db-bot` |

When several rules match one alert, **the most specific rule wins** — the one with the most matchers — and a tie goes to the older rule. So `db-bot` gets the `team=data` alerts even though the broader rule was created first. (Before profiles existed, overlapping rules were resolved purely oldest-first; if you have overlapping rules, check this still routes the way you expect.)

Worth knowing:

- There's no catch-all rule: every rule still needs at least one matcher. To send "most" alerts to one bot, use a broad matcher such as `severity=critical`, and add narrower rules for the exceptions.
- A profile's API key is its own. It is never borrowed from the default endpoint, so one endpoint's credential is never sent to another URL.
- Each delegation records which profile it was sent to, shown on the alert, Delegations page and timeline. Cancelling a run stops it on that same endpoint, and a manual *delegate*/*retry* from the dashboard is routed by whichever rule currently matches the alert (the default endpoint if none does).
- A profile still used by a rule can't be deleted — move or delete those rules first — so a rule can never silently fall back to a different bot.
- The dispatch timeout, poll interval and system prompt are shared by all profiles.
- Profiles are managed from the dashboard only; there are no environment variables for them.

## Notifying you via Pushover

If you're already pushing Alertmanager notifications straight to [Pushover](https://pushover.net), point it at Hermano instead (`HERMANO_PUSHOVER_API_TOKEN`/`HERMANO_PUSHOVER_USER_KEY`, or the Settings page) and let Hermano decide what actually deserves a push:

- **An alert fires that matches no delegation rule** → pushed immediately (nobody, human or agent, is on it) — and pushed again when it **resolves**, the same as AlertManager's own direct notifications would.
- **A delegation finishes**: `failed` or `timed_out` → always pushed, since it needs you. `completed` → only pushed if `HERMANO_PUSHOVER_NOTIFY_ON_COMPLETED` (or the Settings-page toggle) is on — off by default, since the point of delegating is *not* getting paged for things Hermes already handled.
- **An alert fires again after previously being marked `completed`** → always pushed, whether that's the same episode that never actually stopped firing, or a brand-new episode sometime after the alert fully resolved. Either way, the fix didn't hold.

Nothing else pushes a notification — an alert currently being investigated stays quiet until one of the above happens.
