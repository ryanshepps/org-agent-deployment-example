# Colombus — Slack bot on LiteLLM, with GitHub repo knowledge and persistent memory

A Slack bot that answers `@Colombus` mentions and DMs. Every LLM call *and* every tool call is routed
through a local [LiteLLM](https://docs.litellm.ai) gateway, which runs from the `docker-compose.yml`
in this repo. Ask about the `Lasting-Software/orbit` repository and the agent reads the actual code
before answering. Teach him something and — once you click a button — he remembers it for good.

```
Slack ──Socket Mode──▶ Colombus ──/v1/chat/completions──▶ LiteLLM ──▶ Anthropic
   ▲                      │  │                               ▲
   │  block_actions       │  │  recall  (model-invoked)      │
   │  (buttons)           │  └──▶ Hindsight :8888 ───────────┘
   └──────────────────────┘        │   retain's extraction LLM goes
        retain on click            │   back out through the gateway
                          │        ▼
                          │   hindsight-db (pgvector)
                          │
                          └──────────/mcp (MCP gateway)──────┐
                                             │               │
                                             ▼               ▼
                                    orbit-github MCP    GitHub App
                                        server          (read-only)
```

Four things matter about this shape:

- **The tool loop runs in the bot** (`src/llm.js`), not in the gateway. LiteLLM *can* auto-execute
  MCP tools server-side (`require_approval: "never"`), but it only does a single model→tool→model
  round-trip. Colombus needs to chain — search for a file, then read it — so it drives the loop
  itself and stops when the model returns text instead of tool calls (capped by
  `LITELLM_MAX_TOOL_STEPS`).
- **Almost all the bot's tools come from the gateway, but not quite all.** Repo tools are MCP tools:
  the bot asks LiteLLM what exists and asks it to execute them, so adding a repo capability still
  means registering an MCP server in `litellm/config.yaml` and changing nothing here. The two
  *memory* tools are the exception — they run inside this process, because proposing a memory means
  posting Slack buttons, which the gateway cannot do. See [Memory](#memory).
- **Socket Mode** means no public URL, no tunnel, and no inbound firewall rule. Memory's buttons need
  Interactivity switched on in the Slack app, which under Socket Mode still needs no request URL.
- **Every call is attributed to the Slack user who caused it**, so spend, prompts, and budgets are
  per-person rather than one anonymous blob. See [Governance](#governance).

## Processes

| Process | Command | Purpose |
| --- | --- | --- |
| LiteLLM gateway | `npm run gateway:up` | Routes models to Anthropic and fronts the MCP tools on port `4000`. |
| Postgres | (same command) | Spend, budgets, and request logs. Started alongside the gateway. |
| Hindsight | (same command) | Persistent memory on port `8888`, admin UI on `9999`. Own Postgres with `pgvector`. |
| MCP server | `npm run start:mcp` | Serves the orbit GitHub tools to LiteLLM on port `8790`. |
| Slack bot | `npm start` | Connects to Slack, calls LiteLLM. |

`npm run start:all` runs the two Node processes. `npm run gateway:down` stops the gateway,
`npm run gateway:logs` tails it.

> **First `gateway:up` is slow.** Hindsight loads a local embedding model and a local cross-encoder
> reranker before it reports healthy. The compose healthcheck allows a 300s `start_period` for this.
> `docker compose ps` will show it as `starting` until then; that is not a failure.

## Setup

1. `npm install`
2. `cp .env.example .env` and fill it in (see below). `ANTHROPIC_API_KEY` and `LITELLM_MASTER_KEY`
   are read by `docker-compose.yml`; the rest are read by the bot.
3. `npm run gateway:up` — starts Postgres and LiteLLM on `http://localhost:4000`. First boot runs the
   migrations, so give it a few extra seconds.
4. `npm run start:mcp` — the gateway dials this back on `host.docker.internal:8790`.
5. `npm start`
6. Open `http://localhost:4000/ui` and log in with `UI_USERNAME` / `UI_PASSWORD`. See
   [Governance](#governance).

On boot the bot logs the models and tools it can see, which is the fastest way to tell whether the
gateway and the MCP server found each other:

```
LiteLLM reachable at http://localhost:4000/v1 — 3 model(s), 7 tool(s): orbit_github-orbit_overview, …
```

## The gateway

`litellm/config.yaml` holds everything LiteLLM knows:

- **`model_list`** maps a client-facing name (`claude-sonnet-5`) to a provider route
  (`anthropic/claude-sonnet-5`). The bot sends the client-facing name as `model`; add a model here
  and it is immediately selectable via `LITELLM_MODEL`.
- **`mcp_servers`** registers the orbit MCP server over streamable HTTP. LiteLLM exposes its tools
  at `http://localhost:4000/mcp`, prefixed with the server name — `orbit_github-orbit_read_file`.

Postgres backs the admin UI, spend tracking, and budgets — `docker-compose.yml` starts it and
LiteLLM runs its own migrations on boot, so there is nothing to set up by hand.

Two naming constraints, both enforced by LiteLLM at startup: **MCP server names cannot contain
hyphens** (the hyphen is the tool-name prefix separator), and the master key must be set — the bot
sends it as `Authorization` on model calls and `x-litellm-api-key` on MCP calls.

## Governance

### The admin UI

`http://localhost:4000/ui`, log in with `UI_USERNAME` / `UI_PASSWORD`.

- **Logs** — one row per request, with an **End User** column carrying the Slack user id. Click a row
  to read the exact prompt and the model's reply, with a token and cost breakdown.
- **Usage** — cost over time, by model and by key.
- **Budgets / Internal Users** — the budget rows this app creates.

### Who spent what

```sh
npm run budget -- list              # every Slack user, spend against cap, biggest spender first
npm run budget -- show U123ABC      # one user
npm run budget -- set U123ABC 25    # cap this user at $25 per BUDGET_PERIOD
```

### How a Slack user becomes a budget

The bot sends the Slack user id as `user` on every model call — `slack:U123ABC`, namespaced so it
can never collide with an internal LiteLLM user. LiteLLM records that as the request's *end user*:
it lands in the `end_user` column of `LiteLLM_SpendLogs` and increments that user's running spend.
The Slack channel and thread ride along in `spend_logs_metadata`, so a log row points back at the
conversation it came from.

The first time someone talks to the bot, `src/budget.js` gives them a `BUDGET_DEFAULT_USD` cap
(`/customer/new`). From then on LiteLLM enforces it, and a user who runs out is told so in Slack
instead of getting a stack trace. Raise a cap with `npm run budget -- set`; it takes effect on the
next request.

Enforcement holds even though the bot authenticates with the master key — the end-user budget check
runs before the master-key branch in LiteLLM's auth path. Three behaviours are worth knowing, all
of them observed rather than inferred:

- **A budget change takes up to 60 seconds to bite.** LiteLLM caches the end-user record for 60s,
  so a user you just cut off can keep asking questions until it expires.
- **The check is `spend > budget`, not `>=`**, and the spend it compares against lags real usage by
  a flush interval. A user can overshoot their cap by roughly one request. Budgets are a cost
  control, not a hard paywall.
- Budgets reset every `BUDGET_PERIOD` (`30d` by default).

`setBudget` changes a cap by creating a new budget row and re-pointing the customer at it, which
looks roundabout and is deliberate: posting `max_budget` straight to `/customer/update` silently
**unlinks the customer's budget entirely** — it reports the old cap, drops `budget_id` to null, and
the user ends up with no enforceable limit at all. `tests/budget.test.js` pins this. The older rows
it leaves behind in `LiteLLM_BudgetTable` are inert.

### Prompts in the logs

`STORE_PROMPTS_IN_SPEND_LOGS` makes LiteLLM keep the full request and response body — that is what
puts the question text in the UI. **Every Slack DM to the bot is then readable by anyone with the
admin password.** Tell the workspace before you turn it on. To keep spend tracking but drop the
message bodies, remove that variable from `docker-compose.yml` and restart the gateway; budgets and
per-user spend keep working.

The prompt lands in the `proxy_server_request` column, not `messages` — LiteLLM only fills
`messages` for realtime calls. To read questions straight from SQL:

```sql
SELECT end_user, proxy_server_request->'messages' AS question, spend
FROM "LiteLLM_SpendLogs" ORDER BY "startTime" DESC LIMIT 20;
```

## Environment

| Variable | Default | Purpose |
| --- | --- | --- |
| `SLACK_BOT_TOKEN` | — | Bot token, `xoxb-…`. Required. |
| `SLACK_APP_TOKEN` | — | App-level token with `connections:write`, `xapp-…`. Required. |
| `ANTHROPIC_API_KEY` | — | Read by the gateway container, not the bot. Required. |
| `LITELLM_MASTER_KEY` | — | Gateway auth, `sk-…`. Required by both the gateway and the bot. |
| `LITELLM_BASE_URL` | `http://localhost:4000` | Where the bot reaches the gateway. |
| `LITELLM_PORT` | `4000` | Host port the gateway binds to. |
| `LITELLM_MODEL` | `claude-sonnet-5` | A `model_name` from `litellm/config.yaml`. |
| `LITELLM_MAX_TOKENS` | `64000` | Budget for thinking **and** the reply together. Thinking is charged against this, so a small value can be spent entirely on reasoning, leaving no answer. |
| `LITELLM_REASONING_EFFORT` | `medium` | `none`, `low`, `medium`, `high`, `xhigh`, or `max`. Sets `output_config.effort`. `none` disables thinking. |
| `LITELLM_MAX_TOOL_STEPS` | `8` | Model→tool round-trips before the loop gives up. |
| `SLACK_STREAM_INTERVAL_MS` | `900` | Minimum gap between edits of the in-progress Slack message. |
| `POSTGRES_PASSWORD` | — | Password for the bundled Postgres. Required. |
| `LITELLM_SALT_KEY` | — | Encrypts credentials LiteLLM stores in the DB. Required. Changing it later orphans anything already encrypted. |
| `UI_USERNAME` | `admin` | Admin UI login. |
| `UI_PASSWORD` | — | Admin UI password. Required. Defaults to the master key if unset, which you do not want. |
| `BUDGET_DEFAULT_USD` | `5` | Cap a Slack user gets on their first message. |
| `BUDGET_PERIOD` | `30d` | How often every budget resets. |
| `GITHUB_APP_ID` | — | The GitHub App's ID. |
| `GITHUB_INSTALLATION_ID` | — | Installation ID for the org. |
| `GITHUB_PRIVATE_KEY_PATH` | — | Path to the App's `.pem`. Keep it out of the repo. |
| `GITHUB_OWNER` / `GITHUB_REPO` | `Lasting-Software` / `orbit` | Repository the tools are scoped to. |
| `MCP_PORT` | `8790` | Port the MCP server listens on. |
| `HINDSIGHT_BASE_URL` | `http://localhost:8888` | Where the bot reaches Hindsight. |
| `HINDSIGHT_PORT` | `8888` | Host port for the memory API. Bound to `127.0.0.1`. |
| `HINDSIGHT_UI_PORT` | `9999` | Host port for the memory admin UI. Bound to `127.0.0.1`. **No auth by default.** |
| `HINDSIGHT_DB_PASSWORD` | — | Password for Hindsight's own Postgres. Required. |
| `HINDSIGHT_LITELLM_KEY` | — | LiteLLM **virtual** key Hindsight uses for fact extraction. Required. Not the master key. |
| `MEMORY_SHARED_BANK` | `colombus` | Bank id for workspace-wide memory. |
| `MEMORY_RECALL_LIMIT` | `8` | Memories returned per recall, across both banks. |
| `MEMORY_MIN_SCORE` | `0.01` | Relevance floor. Below it a memory is not recalled at all — see [Two things that will bite you](#two-things-that-will-bite-you). |
| `MEMORY_TIMEOUT_MS` | `2000` | Recall gives up after this and reports the failure to the model. |

## Memory

Colombus remembers what people teach him, in [Hindsight](https://github.com/vectorize-io/hindsight)
(MIT, self-hosted). Two rules define the feature:

**He asks before he remembers.** The bot has no write path to memory. When someone teaches him
something durable he calls `local-propose_memory`, which writes nothing and instead posts a message
with buttons:

```
🧠 Remember this?
> Deploys to orbit are gated on the orbit-ci check passing.
[Save for everyone]  [Save just for me]  [Discard]
```

Only the click retains. This is structural, not a matter of prompting: `src/tools/local/propose-memory.js`
imports nothing that can write, and `tests/llm.test.js` runs a whole turn with `fetch` stubbed to
throw, asserting a proposal touches Hindsight zero times. That test is the guarantee in executable
form — treat it as load-bearing.

**Recall is a tool the model calls**, not a preamble stuffed into every turn. The model writes its own
query, so an anaphoric thread ("why?", "yeah do that") still produces a good one, and it can consult
memory *after* reading code rather than only before. The cost is that compliance is prompt-level: a
model that never calls the tool answers without memory and nothing catches it. That asymmetry is
deliberate — a missed recall degrades one answer, whereas a rogue write corrupts shared knowledge
permanently, so the expensive guarantee is spent on the write.

### Two banks

| Bank | `bank_id` | Holds |
| --- | --- | --- |
| Shared | `colombus` | Workspace knowledge. Alice teaches it; Bob benefits. |
| Personal | `slack:U123ABC` | One person's preferences and context. Never leaks to anyone else. |

The human picks at save time, because only a human knows whether "we always squash-merge" is a team
fact or one person's habit. Recall reads **both** banks in parallel, tags each hit with its origin,
ranks them together and returns the top `MEMORY_RECALL_LIMIT`. A bank id is the same string as the
LiteLLM customer id, from the same `customerId()` function.

If one bank fails the other's memories are still used (`Promise.allSettled`, not `all`); if both
fail, the tool throws and the model tells the user it could not check its memory. Memory being down
degrades an answer — it never takes the bot down.

### Self-hosted, including the models

Hindsight needs an embedding model and a cross-encoder reranker, and Anthropic ships neither. Both
run **locally on CPU** inside the container — `BAAI/bge-small-en-v1.5` and
`cross-encoder/ms-marco-MiniLM-L-6-v2`, baked into the image, no API key and no egress. Only *fact
extraction* needs an LLM, and that is pointed back at this repo's LiteLLM gateway, so memory spend
lands in the same UI as everything else.

Use the **plain image tag, never `-slim`**: the slim variant omits the local model stack and forces
you onto a cloud embeddings provider, which quietly breaks self-hosting. The tag is pinned for the
same reason.

Hindsight gets a **dedicated Postgres** on `pgvector/pgvector`, rather than a second database inside
the LiteLLM one. It needs the `pgvector` extension, which `postgres:18` does not ship, so sharing
would mean swapping the image out from under LiteLLM's spend and budgets. A separate container needs
no init script and no superuser grant: the official entrypoint creates the role and database, and
Hindsight runs its own migrations on boot.

### Administration

The Hindsight UI on `:9999` browses banks, memories and the entity graph. There is also a CLI:

```sh
npm run memory -- list                             # every bank, with fact counts
npm run memory -- list colombus                    # memories in one bank
npm run memory -- show colombus <memory-id>
npm run memory -- forget colombus <memory-id>      # invalidate: dropped from recall, reversible
npm run memory -- clear slack:U123ABC              # delete every memory in a bank
```

Hindsight scopes memories by bank, so `show` and `forget` take the bank the memory lives in.
`forget` invalidates rather than hard-deletes — the memory leaves recall and consolidation but stays
in the archive, and the UI can revert it.

### Recall ranks; it does not filter

Two defaults in Hindsight's recall are wrong for this use and are overridden in `src/memory.js`.
Both are invisible in a unit test and obvious the moment you talk to a real instance:

- **It ranks but never filters.** Ask about the mating habits of the axolotl and Hindsight cheerfully
  returns your deploy conventions — scored `0.0`, but returned. Left alone, `MEMORY_RECALL_LIMIT`
  memories come back for *every* query no matter how unrelated, the model gets irrelevant facts
  pushed at it constantly, and `No memories found` never fires. Recall therefore passes a
  `MEMORY_MIN_SCORE` floor. The cross-encoder makes this easy: a real hit scores above `1.0` and
  anything it rejects scores exactly `0.0`, so the two are far apart.
- **Every memory is stored twice** — once as the raw fact you retained, and again as a consolidated
  *observation* derived from it. Recall returns both by default, so each memory appears twice in the
  model's context. `preferObservations` lets the observation supersede the fact it was built from.

Both are pinned by tests in `tests/memory.test.js`, because a future refactor that drops either
option would still pass every other test while quietly degrading every answer.

That fact/observation split also explains `forget`: observations are *derived*, so Hindsight refuses
to curate them and regenerates them from their sources. Forget the source fact and the observation
goes with it. The CLI says so if you aim at the wrong one.

### Two things that will bite you

**The memory UI has no authentication.** Personal banks contain what people said in DMs. Both
Hindsight ports are bound to `127.0.0.1` in `docker-compose.yml` for exactly this reason. Do not
publish them; this has the same shape as the `STORE_PROMPTS_IN_SPEND_LOGS` warning above.

**Never register Hindsight's MCP server in `litellm/config.yaml`.** It would hand the model a
`retain` tool and silently destroy the approval gate — the model could then write to shared memory
with no human in the loop. There is a comment in that file saying so.

## GitHub access

Auth is a **GitHub App** (`colombus-orbit-reader`), not a personal token — the bot's access is
scoped to one repository and survives any individual leaving. Permissions are read-only: Contents,
Metadata, Issues, Pull requests. It is installed on `Lasting-Software/orbit` only.

`src/github/auth.js` signs a short-lived RS256 JWT with the App's private key, exchanges it for an
installation access token, and caches that token until a minute before it expires. Installation
tokens live one hour; the refresh is automatic, so there is no long-lived credential to rotate.

## Tools exposed to the agent

LiteLLM prefixes each with its server name, so the model sees `orbit_github-orbit_overview` and so on.

| Tool | What it does |
| --- | --- |
| `orbit_overview` | Description, default branch, languages, README. |
| `orbit_list_directory` | List files/directories at a path. |
| `orbit_read_file` | Read a file, line-numbered, with optional line range. |
| `orbit_search_code` | GitHub code search scoped to the repo. |
| `orbit_list_commits` | Recent commits, optionally for one path. |
| `orbit_list_pull_requests` | Open/closed/all PRs. |
| `orbit_list_issues` | Open/closed/all issues. |

The system prompt tells the model to use these before answering anything about the repo, chain them
(search or list to locate, then read), and cite the file paths it relied on.

Two more tools do **not** come from the gateway. They run inside the bot (`src/tools/`), because both
need things the gateway does not have — the Slack user's identity, and the ability to post buttons:

| Tool | What it does |
| --- | --- |
| `local-recall_memory` | Searches the shared and personal banks. Read-only. |
| `local-propose_memory` | Offers a fact for the human to save. **Writes nothing.** |

`src/tools/index.js` merges the two worlds and routes each call by a **registry lookup on the tool's
declared name**, never by testing the `local-` prefix — the prefix is a convention for humans reading
Slack progress lines and LiteLLM logs, and is not load-bearing. If a future MCP server ever claims a
name a local tool holds, `assertNoShadowing` throws at boot rather than letting one silently
override the other.

## Behaviour

- **`@Colombus` in a channel** — replies in a thread.
- **`@Colombus` inside an existing thread** — he reads the whole thread first, whether or not he has
  spoken in it — see [Thread history](#thread-history).
- **DM** — every message is answered, no mention needed.
- A `_thinking…_` placeholder is posted immediately, then **edited in place as the model works** —
  see [Streaming the answer](#streaming-the-answer).
- A tool that fails is reported back to the model as `Error: …` so it can recover or say it could
  not find the thing; only a gateway failure surfaces in the thread as a warning.

## Thread history

`src/thread.js` turns a Slack thread into the message list the model sees. `conversations.replies`
is paginated to the end of the thread (200 per page, 1000 messages hard stop), so a long thread
yields its *latest* turns rather than only its first page.

Two rules keep that transcript valid:

- **The user's message is always last.** Messages at or after the triggering event's `ts` are
  dropped and the event is re-appended, so the `_thinking…_` placeholder Colombus just posted — and
  anything a colleague types while he is working — can never end up as the final turn. Anthropic
  rejects a conversation ending in an `assistant` turn as an attempted prefill, which is exactly
  what a naive read of the thread produces.
- **Everyone is named.** Only Colombus's own messages map to `assistant`; every other human *and
  bot* is a `user` turn prefixed with `<@U123>:`. A thread is a group conversation, so the model is
  told who said what, and mentions of third parties survive in the text (only Colombus's own
  `@`-mention is stripped).

The last `BOT_HISTORY_LIMIT` turns are kept, plus the thread's parent message — the parent sets the
topic, so it is never windowed out.

## Streaming the answer

Slack has no streaming API, so the bot posts one message and edits it. `src/progress.js` coalesces
the model's output and calls `chat.update` at most once every `SLACK_STREAM_INTERVAL_MS`, which
keeps it well inside Slack's rate limit no matter how fast tokens arrive. The user sees, in order:

1. the model's reasoning, quoted, as a rolling window of the last few lines;
2. a `:hammer_and_wrench:` line per tool call, with the file or query it was given;
3. the answer itself, replacing the reasoning as soon as the first word of it arrives.

`src/llm.js` requests reasoning with `thinking: {type: "adaptive", display: "summarized"}`. Both
halves matter on Claude Sonnet 5: `adaptive` is the only supported thinking mode (the older
`{type: "enabled", budget_tokens: N}` is rejected), and `display` defaults to `"omitted"`, which
streams thinking blocks whose text is **empty** — the reasoning happens and is billed, but there is
nothing to show. `summarized` is what makes it visible.

Thinking is adaptive, so the model decides per-question whether to reason at all; simple questions
go straight to the answer. Depth is controlled by `LITELLM_REASONING_EFFORT`, and thinking tokens
count against `LITELLM_MAX_TOKENS` — set that generously (the default is `64000`) or a hard question
can spend the whole budget reasoning and return no answer. That case is reported explicitly rather
than as an empty reply.

When the model calls a tool mid-thought, its signed thinking blocks are echoed back to the gateway
with the tool results; Anthropic rejects the continuation otherwise.

## Slack app configuration

Bot scopes: `app_mentions:read`, `chat:write`, `channels:history`, `channels:join`,
`groups:history`, `im:history`, `im:read`, `im:write`.
Event subscriptions: `app_mention`, `message.im`. Socket Mode: on.
**Interactivity: on** — required for the memory buttons. Under Socket Mode it needs no request URL,
so the "no public URL" property survives. No extra scope: `chat:write` already covers `chat.update`.

## Tests

```sh
npm test
```

Covers the tool loop (chaining, parallel tool calls, tool failures, malformed arguments, the step
cap), MCP→OpenAI tool translation, mention stripping, Slack-thread → chat-message mapping
(pagination, speaker labelling, the parent-message window, and the guarantee that the user's turn is
last), the GitHub tool layer against a stubbed GitHub API, and the governance layer — per-user
attribution on every step of a tool loop, budget provisioning, and the budget-exceeded shapes the
gateway really returns.

## Adding capabilities later

Add another entry under `mcp_servers` in `litellm/config.yaml` and restart the gateway. The bot
discovers the new tools on its next start — this app does not change.
