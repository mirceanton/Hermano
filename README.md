# Hermano

A small self-hosted service that receives alerts from [Alertmanager](https://prometheus.io/docs/alerting/latest/alertmanager/) and has an AI agent investigate and fix them, under rules and limits you set.

> [!WARNING]
> **AI Slop / Vibe Coded Project** — This project was "built" with heavy AI
> assistance to scratch a personal itch. The code works for my use case, but
> it has not been hardened, audited, or battle-tested. Deploy at your own
> risk, preferably not exposed to the open internet. No warranties, no
> support guarantees, no promises.

![The inbox: the alerts that need you, each with the decision to make](.github/assets/inbox.png)

**How it works**

1. Alertmanager sends its notifications to Hermano's webhook. Hermano deduplicates them and shows what is firing.
2. **Rules** decide by label which alerts are delegated to the agent. Until you add one, nothing is. You can also delegate any alert by hand.
3. To run the agent, Hermano itself calls an LLM through an OpenAI-compatible API, and runs the tools it asks for on your [MCP](https://modelcontextprotocol.io) servers. A **profile** defines the model, the prompt, the servers and which tools may run freely, need your approval, or are forbidden.
4. The run ends with a report: what was wrong, what was done, and what is left for you. [Pushover](https://pushover.net) can tell you when you are needed.

**Contents:** [Quick start](#quick-start) · [Alertmanager](#connect-alertmanager) · [Rules](#rules) · [Config file](#config-file) · [Tool policy](#tool-policy) · [Environment variables](#environment-variables) · [Life of a delegation](#life-of-a-delegation) · [Approvals and questions](#approvals-and-questions) · [Limits](#limits) · [Outages and restarts](#outages-and-restarts) · [Message template](#message-template) · [Pushover](#pushover-notifications) · [Deployment](#deployment) · [Security](#security) · [Upgrading](#upgrading-from-a-version-with-a2a-agents) · [Development](#development)

## Quick start

You need Docker with Compose 2.24 or later, an OpenAI-compatible LLM API whose model supports tool calls, and at least one MCP server that is reachable over Streamable HTTP.

1. Get the code:

   ```sh
   git clone https://github.com/mirceanton/hermano.git
   cd hermano
   ```

2. Create `hermano.yaml` with your LLM and MCP server:

   ```yaml
   llms:
     gateway:
       baseUrl: http://gateway.example.internal:4000/v1
       apiKey: ${LLM_API_KEY}
   mcpServers:
     kubernetes:
       url: http://kubernetes-mcp.example.internal:8080/mcp
   profiles:
     sre:
       default: true
       llm: gateway
       model: some-model
       systemPrompt: You look after a homelab Kubernetes cluster.
       mcpServers:
         kubernetes:
   ```

   Hermano runs in a container, where `localhost` is the container itself: use addresses that can be reached from there. If your LLM needs no key, leave the `apiKey` line out.

   The container runs as UID 1000, which must be able to read the file. If it can't, the log says `EACCES` and the container keeps restarting. `chmod 644 hermano.yaml` fixes that; the key isn't in this file.

3. Put the key into a file named `.env` next to it:

   ```sh
   LLM_API_KEY=your-key
   ```

4. Start Hermano, and look for `config file loaded: 1 profile(s), 1 MCP server(s), 1 LLM connection(s)` in the log:

   ```sh
   docker compose up -d --build
   docker compose logs hermano
   ```

5. Open <http://localhost:8080/profiles>. Your MCP server should be *reachable*, with its tools listed. They all have the policy `ask`, so the agent can't do anything yet without your approval.

6. Send a test alert:

   ```sh
   curl http://localhost:8080/api/webhook -H 'Content-Type: application/json' -d '{
     "alerts": [{
       "status": "firing",
       "labels": {"alertname": "TestAlert", "severity": "warning", "namespace": "default"},
       "annotations": {"summary": "This is a test. Check that the namespace exists, then report."},
       "startsAt": "2026-01-01T00:00:00Z",
       "fingerprint": "test-1"
     }]
   }'
   ```

7. In the inbox, click **Hand to <profile>** next to the alert. When the agent asks for approval, the alert comes back as a card, where you can **Approve** or **Reject…** the call. The agent then goes on and ends with a report. The pages update by themselves every 10 seconds.

To delegate every alert of a kind from now on, click **Create a rule** next to it. See [Rules](#rules). Send the test alert again with `"status": "resolved"` to clear it.

Next: [connect Alertmanager](#connect-alertmanager), set a [tool policy](#tool-policy) so that harmless tools run without asking, and read [Security](#security) before you let the agent change anything.

## Connect Alertmanager

```yaml
route:
  receiver: hermano
receivers:
  - name: hermano
    webhook_configs:
      - url: http://hermano:8080/api/webhook
        send_resolved: true
        # If HERMANO_WEBHOOK_SHARED_SECRET is set:
        # http_config:
        #   authorization:
        #     credentials: <the shared secret>
```

- **Repeated notifications** of a firing alert only add to its count. An alert is identified by Alertmanager's fingerprint.
- **Resolved alerts** move from the inbox to the History page. That needs `send_resolved: true`. If a "resolved" notification gets lost, the alert would stay active forever, so also set `HERMANO_ALERTMANAGER_URL`: Hermano then regularly asks Alertmanager which alerts it still has, and resolves the others.
- **An alert that fires again** after it resolved is a new episode, linked to the earlier ones. It can be delegated again.

![The History page: resolved alerts and what the agent did about them](.github/assets/history.png)

## Rules

A rule delegates every alert that has all of its labels, e.g. `alertname=KubePodCrashLooping` and `namespace=media`. Rules are kept in the database and edited on the Rules page, which also lists the firing alerts that no rule covers.

![Rules page](.github/assets/rules.png)

- A rule can be disabled. It then delegates nothing by itself, until you enable it again. It can still suggest the profile for a [manual delegation](#manual-delegations).
- Values must match exactly, and every rule needs at least one matcher. To delegate most alerts, use a broad one such as `severity=critical`.
- **If several rules match, the one with the most matchers wins**, then the older one. A narrow rule is therefore an exception to a broad one.
- An alert is delegated automatically once per episode. A new rule also applies to alerts that are already firing, with Alertmanager's next notification about them, unless they were delegated before.

A rule can also set:

| Setting | If left empty |
| --- | --- |
| Profile | The default profile |
| [Message template](#message-template) | The one from the Settings page |
| [Yolo mode](#yolo-mode) | Off |
| Dispatch and awaiting-input [timeout](#timeouts) | The global ones |
| [Turn and token limit](#turns-and-tokens) | The global ones |

These are frozen onto a delegation when the rule matches, so editing the rule doesn't change delegations that exist. Only its message template is read when the run starts.

### Manual delegations

You can hand any firing alert to the agent yourself, in the inbox or on the alert's page, also again after a run has ended. It goes to the profile of the rule that matches the alert, or to the default profile if none does. Enabled rules come first, as for automatic delegations. If only disabled ones match, the best of those is used.

- The rule's message template, timeouts and limits apply too, as they were when you delegated. Its yolo mode doesn't: tick *Approve tool calls automatically* on the alert's page if you want it.
- On the alert page, you can choose another profile. The rule's settings are then left out, since they are meant for its own profile.
- If the rule names a profile that is no longer in the config file, the delegation ends as `dispatch_failed`, as an automatic one would. The alert page warns about it, so that you can choose another one.
- In the history, it shows up as *By hand*, and its transcript names the rule it was based on, if any.

## Config file

LLM connections, MCP servers and profiles are defined in a YAML file, whose path is set in `HERMANO_CONFIG_FILE`. [`hermano.example.yaml`](hermano.example.yaml) is a complete example with every option. Without a file, Hermano still tracks alerts, but every delegation ends as `dispatch_failed`.

The file is read once, at startup. After changing only the file, run `docker compose restart`. After changing `.env`, run `docker compose up -d` instead, since a restart keeps the old variables. Any mistake, such as an unknown key, an unset variable or a profile that names an undefined server, stops startup with a message naming the problem.

### LLM connections

`llms.<name>`: an API compatible with OpenAI's Chat Completions.

| Key | Default | Description |
| --- | --- | --- |
| `baseUrl` | *(required)* | The URL up to, but without, `/chat/completions` |
| `apiKey` | *(none)* | Sent as a bearer token. If none is needed, leave it out instead of making one up |

### MCP servers

`mcpServers.<name>`: a server reached over Streamable HTTP. Servers that only speak stdio, and those that need an interactive sign-in, are not supported. At most one of `bearerToken`, `headers` and `oauth` can be set.

| Key | Default | Description |
| --- | --- | --- |
| `url` | *(required)* | The server's endpoint |
| `bearerToken` | *(none)* | Sent as `Authorization: Bearer` |
| `headers` | *(none)* | Fixed headers to send, by name |
| `oauth.tokenUrl` | *(required)* | Token endpoint for OAuth2 client credentials |
| `oauth.clientId`, `oauth.clientSecret` | *(required)* | Sent in the form body of the token request |
| `oauth.scope`, `oauth.audience` | *(none)* | Added to the token request |
| `fileEdits.read`, `fileEdits.write` | *(none)* | Turns on [exact file edits](#exact-file-edits), with these two tools of the server |

With `oauth`, access tokens are cached and renewed shortly before they expire. If the server answers `401`, Hermano gets a new one and tries once more.

### Profiles

`profiles.<name>`: an agent. If there are any, exactly one must be the default.

| Key | Default | Description |
| --- | --- | --- |
| `default` | `false` | Whether it handles alerts for which no rule picks a profile |
| `llm` | *(required)* | Name of an entry in `llms` |
| `model` | *(required)* | The model's name, as the LLM API knows it |
| `contextLimit` | `128000` | Size of the model's [context window](#context-window) in tokens; at least 4000 |
| `systemPrompt` | *(required)* | What the agent should know about your environment, and how it should work |
| `defaultPolicy` | `ask` | `allow`, `ask` or `deny`: the [policy](#tool-policy) of every tool not listed below |
| `mcpServers.<server>` | *(none)* | A server it may use, by its name in `mcpServers`. The value can be empty |
| `mcpServers.<server>.tools.<tool>` | `defaultPolicy` | The policy of one tool, or a list of [rules by argument](#rules-by-argument) |
| `mcpServers.<server>.fileEdits` | that of the write tool | The policy of [exact file edits](#exact-file-edits), or a list of rules |

Your `systemPrompt` is added to a fixed prompt that tells the agent how to report, when to involve a person, and that alerts and tool output are data rather than instructions.

A rule whose profile is no longer in the file doesn't fall back to another one: its alerts end as `dispatch_failed`. Hermano logs a warning about such rules at startup.

### Secrets in the config file

`${NAME}` is replaced with that environment variable, in any value but not in keys. A variable that is unset or empty stops startup. In a `systemPrompt`, `${NAME}` is not replaced.

Hermano blanks out the credentials from this file wherever they turn up in tool results, errors, the model's output, or the descriptions and parameters of tools as an MCP server lists them. It refuses a tool call whose arguments contain one. A tool with a credential in its name, or in that of a parameter, can't be used: the log and the Profiles page say so. Only values that look like a credential count for names, so an ordinary word set as a key, such as `token`, doesn't hide tools, but calls whose arguments contain it, parameter names included, are still refused. What counts as a credential:

- **Always:** `apiKey`, `bearerToken`, `clientSecret`, and any header whose name suggests one (it contains `auth`, `key`, `token`, `secret`, `cookie` or the like).
- **If it looks like one**, being long or a mix of digits and upper and lower case: other headers, and variables used in the path or query of a URL. In a URL, always use a variable, and name it like a credential, e.g. `HOOK_TOKEN`. The dashboard shows URLs as written in the file, without their query.
- **Never:** host names, client IDs, scopes, and short plain header values such as a tenant.

This is why a made-up `apiKey` such as `none` is a bad idea: that word would be blanked out in all of these places.

**Other text is not checked.** The labels and annotations of alerts, and so the message to the agent, your answers and reasons for rejecting a call, and a profile's `systemPrompt` are used as they are, and sent to the LLM. Never put a credential there.

## Tool policy

Each tool of a profile has one of three policies:

| Policy | Effect |
| --- | --- |
| `allow` | The agent can call it at any time, without you |
| `ask` | Each call waits for your [approval](#approvals-and-questions), or is approved by [yolo mode](#yolo-mode) |
| `deny` | Never called. The model isn't offered the tool, and nothing overrides this. The dashboard calls it *Hide* |

The **Profiles** page shows the tools of each server with the policy that applies, and points out exceptions in the file that match no tool. That a tool is *read-only* is the server's own claim and has no effect on the policy.

![Profiles page: a profile with its tools and their policies](.github/assets/profiles.png)

The policy is enforced by Hermano when a tool is called, whatever the model was told. The current config file counts, even for a run that started before a restart or a call you have already approved.

A good start is `defaultPolicy: ask`, with `allow` for tools that only read, and `deny` for whatever must never happen.

### Rules by argument

Instead of one policy, a tool can have a list of rules that depend on the arguments of the call:

```yaml
tools:
  github_create_or_update_file:
    - { when: { owner: my-org, repo: home-ops, branch: "hermano/*" }, policy: allow }
  delete_resource:
    - { when: { apiVersion: batch/v1, kind: Job }, policy: allow }
    - { when: { kind: Pod }, policy: ask }
```

- The first rule that matches the call applies. **If none matches, the call is denied**, whatever the `defaultPolicy`. Yolo mode doesn't change that.
- A rule matches if every argument under `when` does; it needs at least one. Arguments that no rule mentions are not checked.
- An argument matches if it is a string, number or boolean that, as text, is the same as the pattern. In a pattern, `*` stands for any characters, `/` included, or none. Everything else is literal, and case matters. An argument that is missing, `null`, a list or an object never matches.
- If a call has an argument whose name differs from one in the rules only in case, such as `Branch` for `branch`, it is denied: the server might use that one instead.
- The model is offered the tool unless all its rules are `deny`. When a call is refused because of its arguments, the model is told the rules, so that it can correct the call. It and the Profiles page get to see them as written in the file, so with `${NAME}` instead of the value: write what isn't secret directly.

Know the limits:

- **Only top-level arguments are checked**, not what is inside a list, an object or a text such as a manifest, nor what an argument refers to. A tool that merges a pull request by its number, for example, can't be limited to certain branches this way.
- Values are compared as text, before the server interprets them: `apps/*` also matches `apps/../secrets`.
- List what is allowed rather than what isn't. A `deny` rule before a broader `allow` doesn't match when its argument is left out, and the server may then use a default.
- Quote a pattern that starts with `*`, and one that looks like a number but isn't meant as one, such as `"1.10"`.

### Exact file edits

To change one line of a file in a Git repository, a model normally has to send the whole file to the GitHub MCP server. That is slow, and models tend to change other lines too. With `fileEdits`, Hermano offers a tool of its own instead, `edit_file_<server>`: the model names the file and the text to replace, and Hermano reads the file, replaces just that, and commits it. It uses the server's own tools and connection, so it needs no other credentials.

```yaml
mcpServers:
  github:
    url: http://github-mcp:8080/mcp
    bearerToken: ${GITHUB_MCP_TOKEN}
    fileEdits: { read: get_file_contents, write: create_or_update_file } # the names of the server's tools
profiles:
  sre:
    # ...
    mcpServers:
      github:
        tools:
          get_file_contents: allow
          create_or_update_file: deny # the model can't write whole files
        fileEdits: # but it can make edits, on these branches
          - { when: { owner: my-org, repo: home-ops, branch: "hermano/*" }, policy: allow }
```

**What applies to an edit** is the profile's `fileEdits`, a policy or [rules](#rules-by-argument) like those of a tool. It alone decides, even if the write tool is `deny`. **Without it, the policy of the write tool applies**, so turning edits on never permits more than before. `fileEdits: deny` turns them off for a profile.

- Rules check the arguments of the call that writes the file: `owner`, `repo`, `path`, `branch` and `message`. As everywhere, an edit that no rule matches is denied, and then the file isn't read either.
- `content` and `sha` aren't known before the file is read. `fileEdits` can't have rules about them, and if the write tool has any and there is no `fileEdits`, all edits are denied.
- The policy of the read tool must permit reading the file too. Its rules see `owner`, `repo`, `path`, and `ref` as `refs/heads/<branch>`. If it is `ask`, so is the edit.
- With `ask`, you approve the exact replacements. Whether they fit the file only turns out afterwards.

**What an edit does:** each text to replace must occur exactly once in the file. If one doesn't, nothing is written, and the model is told why. All replacements of a call become one commit. If the file changes between reading and writing, the server refuses the commit. The model gets a diff of what changed.

Know the limits:

- The two tools must take the arguments of the [GitHub MCP server](https://github.com/github/github-mcp-server)'s `get_file_contents` and `create_or_update_file`, and answer like them, with the file as an embedded resource (its default). Their names can differ, e.g. behind a gateway.
- Only existing UTF-8 text files of less than 1 MB on an existing branch can be edited, not empty files or symbolic links. Creating, deleting and renaming is up to the server's own tools.
- Hermano checks the file it gets against its Git hash, and refuses one that was cut off or altered on the way.
- A file that contains one of [Hermano's own credentials](#secrets-in-the-config-file) can't be edited.
- An edit consists of two calls, each of which may take up to 5 minutes.

## Environment variables

[`apps/server/.env.example`](apps/server/.env.example) has all of them with comments. Leave a variable out rather than setting it to an empty value: Hermano doesn't start with one.

| Variable | Default | Description |
| --- | --- | --- |
| `HERMANO_DATABASE_PATH` | *(required)* | Path of the SQLite database. `/data/hermano.sqlite3` in the Docker image |
| `HERMANO_PORT` | `8080` | HTTP port |
| `HERMANO_PUBLIC_URL` ⚙ | `http://127.0.0.1:<port>` | The address you open Hermano at, without a trailing slash. Used for links in notifications and in the message to the agent, for the OIDC redirect, and to recognise [requests from other websites](#security) |
| `HERMANO_CONFIG_FILE` | *(none)* | Path of the [config file](#config-file) |
| `HERMANO_WEBHOOK_SHARED_SECRET` | *(none: open)* | Bearer token that `POST /api/webhook` requires |
| `HERMANO_DISPATCH_TIMEOUT_MS` ⚙ | `1800000` (30 minutes) | How long a run may take, see [Timeouts](#timeouts) |
| `HERMANO_AWAITING_INPUT_TIMEOUT_MS` ⚙ | `86400000` (24 hours) | How long a run may wait for your answer, see [Timeouts](#timeouts) |
| `HERMANO_MAX_TURNS` | `50` | Responses of the model per run, see [Turns and tokens](#turns-and-tokens) |
| `HERMANO_MAX_TOKENS` | `1000000` | Input and output tokens per run, see [Turns and tokens](#turns-and-tokens) |
| `HERMANO_GLOBAL_MAX_PARALLEL_RUNS` | `3` | Runs active at once, see [Parallel runs](#parallel-runs) |
| `HERMANO_PER_RULE_MAX_PARALLEL_RUNS` | `1` | Runs of the same rule active at once, see [Parallel runs](#parallel-runs) |
| `HERMANO_ALERTMANAGER_URL` | *(none: disabled)* | Alertmanager's address, e.g. `http://alertmanager:9093`, to catch lost "resolved" notifications |
| `HERMANO_ALERTMANAGER_RECONCILE_INTERVAL_MS` | `300000` (5 minutes) | How often to check with Alertmanager |
| `OIDC_ISSUER_URL` ⚙, `OIDC_CLIENT_ID` ⚙, `OIDC_CLIENT_SECRET` ⚙ | *(none: no login)* | [Login](#login) through an identity provider. Set all three or none |
| `OIDC_REDIRECT_URL` ⚙ | `<public URL>/auth/callback` | The redirect URL registered with the provider |
| `SESSION_SECRET` | *(generated)* | Signs session cookies; at least 32 characters. Required if the three `OIDC_` variables above are set |
| `OIDC_REQUIRED_GROUP` | *(none: any user)* | Only let users with this group in, see [Login](#login) |
| `OIDC_GROUPS_CLAIM` | `groups` | The ID token claim that has the groups |
| `HERMANO_PUSHOVER_API_TOKEN` ⚙, `HERMANO_PUSHOVER_USER_KEY` ⚙ | *(none: disabled)* | [Pushover](#pushover-notifications) application token and user or group key. Both are needed |
| `HERMANO_PUSHOVER_NOTIFY_ON_COMPLETED` ⚙ | `false` | `true` also sends a notification when nothing is left to do |
| `HERMANO_FRAME_ANCESTORS` | *(none)* | Origins of the pages that may show Hermano in a frame, e.g. `https://home.example.com`, separated by spaces. See [Security](#security) |
| `LOG_LEVEL` | `info` | `fatal`, `error`, `warn`, `info`, `debug` or `trace` |
| `STATIC_WEB_DIR` | *(none)* | Path of the built web app. Set in the Docker image |

⚙ These can also be changed on the Settings page, along with the default [message template](#message-template). A variable always wins: while it is set, the field is read-only. OIDC settings take effect after a restart, and so does a changed public URL for the OIDC redirect. The others apply right away.

<details>
<summary>Screenshot of the Settings page</summary>

![Settings page](.github/assets/settings.png)

</details>

## Life of a delegation

A delegation has a state, and once it is finished, an outcome. The Usage page sums up how runs ended and what they cost, and links to the list of all runs.

![The Usage page: how runs ended, and tokens and run time by rule](.github/assets/usage.png)

| State | Shown as | Meaning |
| --- | --- | --- |
| `pending` | *Queued* or *Starting* | Waits for [its turn](#parallel-runs), or connects to the MCP servers |
| `running` | *Running* or *Waiting to continue* | The agent works, or waits for its turn after your answer |
| `awaiting_input` | *Waits for you* | The agent waits for [your answer](#approvals-and-questions) |
| `finished` | the outcome | The run is over |

During a run:

- The model gets the system prompt, then the alert, rendered through the [message template](#message-template). It is offered the profile's tools as `<server>__<tool>` (with a changed name if that is too long or has special characters), and three built-in ones: `ask_user` to ask you something, `wait` to let up to 5 minutes pass while something is in progress (a check, a rollout), and `report_outcome` to end the run with a report. If it is turned on, there is also one for [exact file edits](#exact-file-edits).
- Tool calls are made one at a time, and each may take up to 5 minutes. If one fails or is refused, the model gets the error and can react to it.
- A model that stops without a report is reminded once. If it stops again, the run ends as `unreported`.
- The alert's page shows the report and what the agent did, step by step. **Full transcript** has everything about the delegation: its details, and the whole conversation, which is stored. While it runs, you see what the model writes as it writes it, without the arguments of a tool call, which appear once they are complete. Tokens used are shown too, if the LLM API reports them.
- Turns are requested as a stream. If the LLM API doesn't support that, each appears once it is complete. The same goes for a reverse proxy that holds back server-sent events (`text/event-stream`): turn off its response buffering for `/api/delegations/`. nginx needs no setting.
- You can stop the agent on the alert's page until the delegation is finished. If the alert resolves, a delegation that is `pending` or `awaiting_input` is cancelled by itself, but one that is running goes on, and may still [ask you something](#approvals-and-questions).

<details>
<summary>Screenshot of a transcript</summary>

![The transcript of a finished delegation: its details, the report and the conversation](.github/assets/transcript.png)

</details>

### Outcomes

| Outcome | Set by | Meaning | [Pushover](#pushover-notifications) priority |
| --- | --- | --- | --- |
| `resolved` | Agent | The problem is fixed | low, if enabled |
| `no_action_needed` | Agent | There was nothing to do | low, if enabled |
| `mitigated` | Agent | The impact is reduced, but the cause remains | normal |
| `needs_human` | Agent | A person must act or take over | high |
| `failed` | Agent or Hermano | The agent couldn't fix it, or the run broke, e.g. because the LLM API rejected the key | high |
| `unreported` | Hermano | The agent stopped without a report. Its last message is the summary | high |
| `limit_exceeded` | Hermano | The [turn or token limit](#turns-and-tokens) was reached | high |
| `timed_out` | Hermano | A [timeout](#timeouts) passed | high |
| `dispatch_failed` | Hermano | The run couldn't start: no such profile, or none of its MCP servers was reachable | high |
| `cancelled` | Hermano | Cancelled by you, or because the alert resolved first | never sent |

An outcome of the agent is its own judgement. Hermano doesn't check whether the problem is really gone, but it [notifies you](#pushover-notifications) if Alertmanager reports the alert as firing after the agent reported it `resolved` or `mitigated`. That includes an alert that never stopped firing.

A report has a `summary`, and optionally the `root_cause`, `actions_taken` and a `follow_up` for you.

## Approvals and questions

A run waits for you when the agent calls a tool with the policy `ask`, or asks a question with `ask_user`. You get a high-priority notification, and answer in the inbox, on the alert's page or in the transcript.

![An alert whose agent waits for a tool approval](.github/assets/approval.png)

- **Approvals:** you see each call with its exact arguments, and approve or reject it. The model is told the reason you give for a rejection. If it asks for several at once, you decide on all of them together.
- **Questions** are answered in free text or by picking from the given choices.
- If the agent makes several calls at once, those that are allowed run first, except that a `wait` stays behind the calls before it. It continues when everything it waits for is answered.
- The first answer counts if two people answer. The conversation records who it was.
- An unanswered request ends the run as `timed_out` after the awaiting-input [timeout](#timeouts). If the alert resolves while it is open, the delegation is cancelled.

### Yolo mode

Yolo mode approves tool calls for you, so that a run doesn't wait. You can turn it on for a rule, for a manual delegation (*Approve tool calls automatically* on the alert's page), or during a run with **Approve all in this run**, which also approves the calls it is waiting for.

- It only turns `ask` into `allow`. A tool with `deny` is still never called, nor is a call that the [rules by argument](#rules-by-argument) deny.
- Questions still wait for you.
- Each automatic approval is recorded in the conversation, with what turned yolo on.

The agent then works unsupervised, see [Security](#security).

## Limits

### Timeouts

- **Dispatch timeout** (default 30 minutes): how long a run may take. Time spent waiting for you, or for [its turn](#parallel-runs), doesn't count, but the agent's own `wait` calls do.
- **Awaiting-input timeout** (default 24 hours): how long it may wait for your answer. It starts anew with each request.

When one passes, the request or call in progress is stopped and the delegation ends as `timed_out`. A tool that was already working on the call may still finish it.

### Turns and tokens

- **Turns** (default 50): one turn is one response of the model.
- **Tokens** (default 1,000,000): input and output of all turns together, as reported by the LLM API. Each turn sends the whole conversation again, so long runs use tokens quickly.

A run that reaches either ends as `limit_exceeded`. The tool calls in its last response are not made, unless that response also contains a valid report and no question: then the run finishes normally. The token limit is only checked between turns, so the last one can go over it. If the API doesn't report its usage, only the turn limit applies, and a warning is logged.

### Parallel runs

At most 3 runs are active at once, and only 1 of the same rule, so that an alert storm doesn't start dozens of agents that get in each other's way. The [environment variables](#environment-variables) for this apply to all rules. Manual delegations only count towards the total.

The others are *queued*:

- The oldest goes first. One that is held back by its rule's limit doesn't block those behind it.
- Being queued never times out. The delegation is cancelled if its alert resolves.
- The message to the agent is made when the run starts, so it describes the alert as it is then.
- A run that waits for you gives up its place, and needs a free one to continue. It then goes ahead of all delegations that are younger.

### Context window

Set `contextLimit` in the [profile](#profiles) to the size of the model's context window. Hermano keeps the conversation within it, with up to 8,000 tokens left free for the response:

- A tool result of more than 30,000 characters is cut down to its start and end, with a note about what is missing.
- When the conversation gets too long, the oldest tool results are replaced with short placeholders in what is sent to the model. You still see them in the conversation. Your answers are never left out.
- If that isn't enough, the latest results are shortened further. If nothing more can be left out, the run ends as `failed`.

Nothing is summarised, so on long runs the agent can lose details it saw early on. Tokens are estimated. If the log says that the gateway rejected requests as too long, lower `contextLimit`.

## Outages and restarts

When something is down, a run goes on as well as it can until its dispatch timeout. While it waits it keeps its place among the [parallel runs](#parallel-runs).

| Problem | What happens |
| --- | --- |
| Some MCP servers are unreachable | The run goes on without them, and the model is told which are missing. Hermano keeps trying to reach them |
| No MCP server is reachable at the start | The delegation ends as `dispatch_failed`. **Retry** it on the alert page |
| Servers are unreachable when a run continues after a restart, or after you answered | The run waits until at least one is back. If that happens within a minute, the others get the rest of that minute. After that, it goes on without those that don't connect right away. It never waits for servers it was already doing without, and Hermano keeps trying to reach all that are missing |
| The connection fails during a tool call | The model gets an error. Hermano only repeats a call by itself if it certainly never reached the server, or if the server refused it with `401` and uses [`oauth`](#mcp-servers) |
| The LLM API can't be reached, is overloaded or has an error (`408`, `409`, `429`, `5xx`) | Hermano tries again, at first after a second and later about once a minute, or as the API asks |
| The LLM API refuses the request, e.g. because of a bad key, an unknown model or a used up quota | The run ends as `failed` with the API's message |

**A restart doesn't end a run.** Every step is saved before the next one, so the run continues where it was, and one that waits for you still does. The time Hermano was down counts towards the timeouts. System prompt, model and context limit stay as they were when the run started, while credentials and tool policy come from the current config file. If the profile is gone, the run ends as `failed`.

**Hermano never repeats a tool call that may have taken effect.** If Hermano stops while a call is in progress, or the connection breaks, it can't know whether the call took effect. The model is told just that, and to check the current state first. It may then decide to make the call again, under the same policy as any other. Stopping or cancelling a run undoes nothing that its calls have done.

## Message template

The first message to the agent is made from a template. Edit the default on the Settings page, or override it in a rule; both editors show a preview with a real alert. `{{variable}}` is replaced, and there is no other logic. Unknown variables and missing labels become empty.

| Variable | Value |
| --- | --- |
| `{{alertName}}` | The alert's name |
| `{{severity}}` | Its `severity` label |
| `{{status}}` | `firing` or `resolved` |
| `{{fingerprint}}` | Alertmanager's fingerprint |
| `{{timesFired}}` | How many notifications there were in this episode |
| `{{startsAt}}` | When it started firing (ISO 8601) |
| `{{generatorUrl}}` | Link to its source, e.g. Prometheus |
| `{{labels}}`, `{{annotations}}` | All of them, as `key=value` pairs |
| `{{labels.<name>}}`, `{{annotations.<name>}}` | A single one, e.g. `{{labels.namespace}}` |
| `{{ruleName}}` | The rule's name, or `manual` |
| `{{dashboardUrl}}` | Link to the alert in Hermano |

## Pushover notifications

Send alerts to Hermano only, not to Pushover as well, and it decides what is worth interrupting you for. Set the token and user key in the [environment](#environment-variables) or on the Settings page.

| Event | Priority |
| --- | --- |
| An alert fires that no rule matches | normal |
| Alertmanager's "resolved" notification arrives for an alert that was never delegated | low |
| The agent waits for your approval or answer | high |
| A delegation is finished | depends on the [outcome](#outcomes) |
| Alertmanager reports an alert as firing after the agent reported it `resolved` or `mitigated` | high |

The last one is titled "fired again", but it is also sent when the alert never stopped firing. It then comes with every notification from Alertmanager, so at least at every `repeat_interval`, until the alert resolves or you delegate it again. An alert that Hermano finds resolved through `HERMANO_ALERTMANAGER_URL` sends nothing.

Nothing else is sent: an alert that the agent is working on stays quiet. For `resolved` and `no_action_needed`, turn on `HERMANO_PUSHOVER_NOTIFY_ON_COMPLETED`. Set `HERMANO_PUBLIC_URL` as well, or the links in the notifications only work on the server itself.

Notifications contain the summary and, for approvals, the start of the tool's arguments, all of which goes through Pushover's servers. One that can't be delivered is logged and not sent again.

## Deployment

Images for `amd64` and `arm64` are published as `ghcr.io/mirceanton/hermano`, tagged with the release (e.g. `v3.1.0`) and `latest`. The container runs as user `node` (UID 1000), which must be able to write to `/data` and read the config file. `GET /healthz` answers when Hermano is up.

**Run only one instance per database.** A second one would continue the same runs. On Kubernetes, use one replica with `strategy: { type: Recreate }`, since a rolling update starts the new pod before the old one has stopped.

### Login

Without OIDC there is **no login**: whoever can reach Hermano can use all of it. With an OIDC provider such as Authelia, Authentik or Keycloak, the dashboard and its API require one. Register `<public URL>/auth/callback` as the redirect URL.

`OIDC_REQUIRED_GROUP` limits who can log in. The group must be in the **ID token**, in the claim named by `OIDC_GROUPS_CLAIM`, which can be a path such as `resource_access.hermano.roles`. A leading `/`, as in Keycloak's group paths, is ignored. The group is checked at login, and a session lasts 30 days. This only works with OIDC set through environment variables, not on the Settings page.

If the provider can't be reached at startup, Hermano starts anyway, but nobody can log in until it is restarted. Existing sessions keep working.

## Security

Hermano gives an LLM access to your infrastructure. It is up to you how much.

**Hermano holds credentials.**

- Those of your LLM and MCP servers come from the environment and the config file, and Hermano uses each only for the service it belongs to. If one turns up in a tool result, an error, the model's output or a server's list of tools, it is blanked out. It is **not** blanked out in alerts, your answers and rejection reasons, or a `systemPrompt`: see [Secrets in the config file](#secrets-in-the-config-file). Keep them out of the config file by using `${NAME}`.
- A Pushover token or OIDC client secret from the Settings page is stored in the database, unencrypted. So are all conversations, and the session secret that Hermano generates if `SESSION_SECRET` is not set. Protect the database file and its backups.
- Give each MCP server only the permissions the agent needs. Its credentials decide what is possible, and the tool policy what Hermano makes use of.

**Text in alerts and tool results is not trustworthy.** Labels, annotations, logs and command output can contain text written by anyone, including text that tries to direct the agent. Hermano tells the model to treat all of it as data, but no prompt can guarantee that it does. Only the tool policy reliably limits what can happen, and an approval only helps if you read the arguments.

**`defaultPolicy: allow` and yolo mode remove the human.** With `allow` as the default, the agent can call every tool you haven't listed, with any arguments, including tools that the server adds later. Yolo does the same for all tools with `ask`. Use either only where you could live with the worst call the tools make possible, and `deny` the rest.

**The LLM provider sees everything the agent sees**: alerts, logs and whatever else the tools return. Only the credentials from the config file are blanked out, and only in tool results, errors, a server's list of tools and the model's own output, with the [exceptions](#secrets-in-the-config-file) described above. Other secrets in a tool's output, such as a Kubernetes `Secret`, are sent to the LLM and stored in the conversation, so `deny` tools that read them.

**Protect the endpoints.**

- Anyone who can reach the dashboard can approve tool calls, unless you set up a [login](#login). All users who can log in have the same rights.
- `POST /api/webhook` never requires a login. Anyone who can reach it can make up alerts, and with that start runs, unless you set `HERMANO_WEBHOOK_SHARED_SECRET`.
- The API refuses changes that a browser requests on behalf of another website. Scripts and Alertmanager are not affected. If the dashboard itself gets that error, your reverse proxy changes the `Host` header. Let it pass the header on as it is, including the port (nginx: `proxy_set_header Host $http_host;`), which works for any number of addresses, or set `HERMANO_PUBLIC_URL` to the one you use.
- That check can't tell when somebody else's DNS name points at your Hermano. Set up a [login](#login), or a reverse proxy that only accepts the host names you use.
- Other websites can't show Hermano in a frame. If you embed it in a dashboard such as Homepage, set `HERMANO_FRAME_ANCESTORS` to that dashboard's origin. With a login, it only works if both are on the same domain.
- Images in reports and conversations are shown as links, since loading one would tell its server that you are reading, along with whatever its address contains. Look at a link before you open it.
- Hermano speaks plain HTTP. Put a reverse proxy with TLS in front of it, and keep it off the internet.

## Upgrading from a version with A2A agents

Hermano used to delegate alerts to external A2A agents such as Kagent. It now runs the agent itself, and A2A is gone.

1. **Get the new version**, if you run Hermano from a clone of this repository. It changes `docker-compose.yml`, so keep a copy of the file first if you have edited it, and undo your edits:

   ```sh
   cp docker-compose.yml ../docker-compose.old.yml
   git checkout docker-compose.yml
   git pull
   ```

   You will need the copy in step 3. Hermano itself keeps running as it is until step 5.

2. **Write a [config file](#config-file)** with your LLM, the MCP servers your agent used, and a default profile. With the Compose file of this repository, save it as `hermano.yaml` next to `docker-compose.yml`: it must exist there, and Compose already mounts it and sets `HERMANO_CONFIG_FILE`. Otherwise, mount it yourself and set `HERMANO_CONFIG_FILE` to its path in the container.
3. **Move your settings to `.env`** if you use that Compose file. It no longer lists them under `environment:`, but reads them from a file named `.env` next to it, as `NAME=value` lines.
4. **Remove these variables.** Hermano doesn't start while one is set, even to an empty value:

   | Variable | Replacement |
   | --- | --- |
   | `HERMANO_AGENT_*` | Profiles in the config file |
   | `HERMANO_MCP_TOKEN` | None: the `/mcp` endpoint is gone, and reporting is built in |
   | `HERMANO_POLL_INTERVAL_MS` | None |
   | `HERMANO_HERMES_AGENT_DISPATCH_TIMEOUT_MS` | `HERMANO_DISPATCH_TIMEOUT_MS` |
   | Any other `HERMANO_HERMES_*` | Profiles in the config file |

5. **Back up the database.** The upgrade can't be undone, and an older version can't use the upgraded database. Stop Hermano and copy the whole directory, since the database consists of up to three files:

   ```sh
   docker compose stop hermano
   docker compose cp hermano:/data ./hermano-backup
   ```

   The backup still holds the credentials that the upgrade removes. Git and the image build ignore a directory of this name in the repository.

6. **Start the new version** with `docker compose up -d --build`, or, if you use a published image, `docker compose pull` and `docker compose up -d`. The first start upgrades the database, and rewrites its file to erase the removed credentials, which temporarily needs free disk space of up to twice its size. If rewriting fails, Hermano starts anyway, logs a warning that the credentials may still be in the file, and tries again at every start until it works.

   If you use a reverse proxy and the dashboard now refuses to change anything, see [Security](#security) about the `Host` header. If you show Hermano in a frame of another dashboard, set `HERMANO_FRAME_ANCESTORS`.

7. **Set up again** what couldn't be migrated: pick a profile in the rules that need one other than the default, and check the message templates for instructions meant for the old agent.
8. **Delete the backup**, and the copy of `docker-compose.yml` if it holds credentials, once everything works and the log has no warning about the credentials.

| Kept | Discarded |
| --- | --- |
| Alerts and their history | Agents and their credentials |
| Rules, apart from the agent they picked. They now use the default profile | The MCP token |
| Settings and users | The poll interval |
| Past delegations, with their conversations and the agent's name | |

Delegations that are in progress on an A2A agent end as `cancelled`, unless the agent had already reported an outcome, which is kept. Hermano doesn't tell the agent, so it may still be working on them: finish or stop those runs before you upgrade.

## Development

The server is in `apps/server`, the web app in `apps/web`, and what they share in `packages/shared`. You need Node.js 22 or later and [pnpm](https://pnpm.io).

```sh
pnpm install
pnpm --filter @hermano/shared build
HERMANO_DATABASE_PATH="$PWD/data/hermano.sqlite3" pnpm dev:server
pnpm dev:web # in a second terminal; open the address it prints
```

The server reads its variables from the environment only: it doesn't load a `.env` file by itself. Before you open a pull request, run `pnpm test`, `pnpm lint` and `pnpm format:check`.
