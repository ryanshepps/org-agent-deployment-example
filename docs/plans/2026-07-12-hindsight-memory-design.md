# Persistent memory for Colombus, on Hindsight

**Date:** 2026-07-12
**Status:** Reviewed by `code-plan-eng-review`. Ready for `code-generate-spec`.

## Problem

Colombus knows the `Lasting-Software/orbit` repository and nothing else. Every fact a human
teaches him — that deploys are gated on the `orbit-ci` check, that a module is deprecated, that
Ryan wants terse replies — dies with the thread. The repo tools give him *current code*; nothing
gives him *accumulated understanding*.

Add durable memory, under three constraints:

1. Memory is [Hindsight](https://github.com/vectorize-io/hindsight) (MIT, Vectorize).
2. Fully self-hosted. No cloud memory service, no cloud embeddings, no managed anything.
3. **Colombus asks before he remembers.** Nothing is written without a human clicking a button.

## Why Hindsight fits, and the thing that could have broken it

Hindsight is an agent memory system: `retain` (an LLM extracts facts, entities, relationships and
temporal data from text), `recall` (four parallel strategies — semantic, BM25, entity-graph,
temporal — reranked by a cross-encoder), and `reflect` (analysis over stored memories). Its scoping
unit is a **bank**. It ships a Docker image, a Node client, a REST API on `:8888`, and an admin UI
on `:9999`.

Semantic search plus cross-encoder reranking needs an embedding model and a reranker. Anthropic
ships neither, so cloud-only embeddings would have killed constraint (2). It does not:

- `HINDSIGHT_API_EMBEDDINGS_PROVIDER=local` (default) — `BAAI/bge-small-en-v1.5`, 384-dim,
  in-process via SentenceTransformers.
- `HINDSIGHT_API_RERANKER_PROVIDER=local` (default) — `cross-encoder/ms-marco-MiniLM-L-6-v2`.
- Both pulled from HuggingFace on first boot, then run on CPU. No API key, no egress.

Only the *extraction LLM* needs a provider, and it takes an OpenAI-compatible base URL — which is
the LiteLLM gateway this repo already runs. Memory extraction therefore routes through the same
gateway as everything else: one place to see spend, one place to swap models, no second provider
secret.

**Verify this at boot rather than trust it.** If a Hindsight release flips an embeddings default to
a cloud provider, self-hosting breaks silently. The image tag is pinned for this reason.

## Topology

```
Slack ──Socket Mode──▶ Colombus ──/v1/chat/completions──▶ LiteLLM ──▶ Anthropic
   ▲                     │  │                                ▲
   │  block_actions      │  │ recall  (model-invoked tool)   │
   │  (buttons)          │  └──▶ Hindsight :8888 ────────────┘
   └─────────────────────┘        │      retain: extraction LLM goes
        retain on click           │      back out through the gateway
                                  ▼
                          hindsight-db (pgvector/pg18)
                                  │
                          Hindsight admin UI :9999  (localhost only)
```

Hindsight and its database join `docker-compose.yml` as two new services. Hindsight gets a
**dedicated Postgres**, not a database on the existing `db` container.

That was reviewed and is deliberate. Hindsight requires `pgvector`, which `postgres:16` does not
ship, so sharing means swapping the image out from under LiteLLM's spend, budgets and logs. It also
means an init script to create the role, database and extension — and init scripts only run on an
empty data directory, so every future edit to one demands nuking the volume. A dedicated container
on `pgvector/pgvector:0.8.5-pg18` needs **no init script and no superuser grant**: the official
entrypoint creates the role and database from `POSTGRES_*`, and Hindsight owns its own instance so
it can create the extension itself. The "simpler" shared option had more moving parts.

While `litellm-db` is still disposable (pre-production), `db` moves to `postgres:18` so both
databases sit on the current major and neither inherits a dump/restore later.

```yaml
db:
  image: postgres:18                      # was postgres:16

hindsight-db:
  image: pgvector/pgvector:0.8.5-pg18     # exact tag: bare `pg18` drifts
  environment:
    POSTGRES_USER: hindsight
    POSTGRES_PASSWORD: ${HINDSIGHT_DB_PASSWORD:?set HINDSIGHT_DB_PASSWORD in .env}
    POSTGRES_DB: hindsight
  volumes:
    - hindsight-db:/var/lib/postgresql/data
  healthcheck:
    test: ['CMD-SHELL', 'pg_isready -U hindsight -d hindsight']

hindsight:
  image: ghcr.io/vectorize-io/hindsight:<pinned>
  depends_on:
    hindsight-db: { condition: service_healthy }
  ports: ['127.0.0.1:${HINDSIGHT_PORT:-8888}:8888', '127.0.0.1:${HINDSIGHT_UI_PORT:-9999}:9999']
  environment:
    HINDSIGHT_API_DATABASE_URL: postgresql://hindsight:${HINDSIGHT_DB_PASSWORD}@hindsight-db:5432/hindsight
    HINDSIGHT_API_LLM_PROVIDER: openai
    HINDSIGHT_API_LLM_BASE_URL: http://litellm:4000/v1
    HINDSIGHT_API_LLM_MODEL: claude-haiku-4-5
    HINDSIGHT_API_LLM_API_KEY: ${HINDSIGHT_LITELLM_KEY:?}
  volumes:
    - hindsight-models:/home/hindsight/.cache    # HF model cache survives rebuilds
  healthcheck:                                    # a real recall — warms both models
    test: ['CMD-SHELL', 'curl -fsS -X POST localhost:8888/recall -d ... || exit 1']
    start_period: 300s                            # first boot downloads ~150MB
```

Both ports bind to `127.0.0.1`. **The Hindsight UI has no authentication by default** and personal
banks contain what people said in DMs — it must not be reachable off-host.

Three consequences:

- **Extraction runs on Haiku.** `claude-haiku-4-5` is *already* in `litellm/config.yaml`'s
  `model_list`; no model change is needed there.
- **Hindsight authenticates with a LiteLLM virtual key, not the master key.** It sends no
  `end_user`, so its spend cannot be attributed to a Slack user, and it is not covered by anyone's
  budget. A dedicated key keeps memory cost as its own line in the LiteLLM UI rather than an
  unattributable blob under the master key.
- **The healthcheck performs a real recall.** It doubles as a warmup: the models load before any
  human is waiting, so the cold-start stall never lands on a user.

## Memory scope: two banks

| Bank | `bank_id` | Holds |
| --- | --- | --- |
| Shared | `colombus` | Workspace knowledge. Alice teaches it; Bob benefits. |
| Personal | `slack:U123ABC` | One person's preferences and context. Never leaks. |

The user chooses at save time — *Save for everyone* vs *Save just for me* — because only a human
knows whether "we always squash-merge" is a team fact or one person's habit. Recall reads both.

`src/budget.js`'s `customerId()` already namespaces Slack ids as `slack:U123`. A bank id and a
LiteLLM customer id are therefore the same string, produced by the same function.

## Recall is a tool the model calls, not a preamble

The model invokes `local-recall_memory` with a query it writes itself. This was reviewed against
the alternative — an unconditional pre-turn recall injected into the system turn — and the tool won
on three counts:

- **The model writes better queries.** A preamble can only use the raw last message, and in a
  thread that is frequently anaphoric ("why?", "yeah do that"). Those retrieve noise. The model
  turns the same turn into `"why are orbit deploys gated"`.
- **It can recall mid-loop.** The model can read code with the `orbit_*` tools, find something
  confusing, *then* consult memory. A preamble fires once, before the model has thought at all.
- **Latency lands where it's visible and expected.** Recall inside the tool loop shows up as
  `:hammer_and_wrench: recall_memory` in the Slack progress message, which the user is already
  watching. A pre-turn recall is a silent stall before the first token.

**The cost: compliance is prompt-level, not structural.** A model that never calls the tool
silently answers without memory, and nothing catches it. The mitigation is the same idiom the
system prompt already uses successfully for the GitHub tools ("use the tools to read the actual
code before answering — never guess"):

> Before answering, call `local-recall_memory`. You have been taught things you will not otherwise
> remember. Never assume you have no memory of a topic without checking. Prefer what the GitHub
> tools show about current code over what memory says — memory can be stale.

This asymmetry is deliberate: the *write* gate is structural and cannot be prompted away, because a
rogue retain corrupts shared knowledge. A missed recall merely degrades one answer. The expensive
guarantee is spent where the damage is permanent.

## The memory port — `src/memory.js`

Same shape as `src/github/repo.js`: a thin adapter over one external system, deps injectable so
tests never touch a live Hindsight.

```js
export const sharedBank = () => config.memory.sharedBank;   // "colombus"
export const userBank = (slackUserId) => `slack:${slackUserId}`;

export async function recallFor({ userId, query }, deps = {}) { … }  // → string
export async function retain({ bank, content, context, metadata }, deps = {}) { … }
```

`recallFor` queries both banks in **parallel with `Promise.allSettled`** — not `all`, so one bank
failing still returns the other's results — tags each memory with its origin, merges, ranks by
Hindsight's score, truncates to `MEMORY_RECALL_LIMIT` (default 8), and returns text the tool loop
hands back to the model:

```
[everyone] Deploys to orbit are gated on the orbit-ci check passing.
[ryan] Prefers terse replies with no preamble.
```

Nothing recalled returns `No memories found for that query.` — an explicit negative, so the model
knows the lookup happened and came back empty rather than wondering whether it failed.

Recall is wrapped in a `MEMORY_TIMEOUT_MS` (default 2000) timeout. On timeout or 5xx it **throws**,
and the existing tool loop already converts a throwing tool into `Error: …` for the model, which
can then tell the user it couldn't check its memory. Memory being down degrades an answer; it never
takes the bot down.

## The approval gate — `local-propose_memory`

The bot cannot write to memory. Only a human click can. Enforced structurally, not by prompt.

Today the bot owns no tools: `listTools()` asks LiteLLM's MCP gateway what exists and `callTool()`
asks the same gateway to run it. Memory breaks that, and must — proposing a memory means posting
Slack buttons, which lives in the Slack process, not in a gateway-side MCP server. The break is
made explicit in the filesystem rather than buried in a conditional:

```
src/tools/
  index.js                 ← the only module llm.js imports; merges both worlds
  mcp.js                   ← today's tools.js, moved: listTools/callTool over LiteLLM /mcp
  local.js                 ← registry of bot-local tools (definition + handler pairs)
  local/recall-memory.js   ← reads memory
  local/propose-memory.js  ← writes nothing
```

```js
export async function listTools() {
  const gateway = await mcp.listTools();
  assertNoShadowing(gateway, localTools);          // boot-time throw, never a silent override
  return [...gateway, ...localTools.map((t) => t.definition)];
}

export async function callTool(name, args, context) {
  const local = localTools.find((t) => t.definition.function.name === name);
  return local ? local.handle(args, context) : mcp.callTool(name, args);
}
```

- Gateway tools arrive prefixed by their MCP server (`orbit_github-orbit_read_file`); local ones use
  the same hyphen grammar (`local-recall_memory`). A Slack progress line or a LiteLLM log tells you
  which side executed.
- Routing is a **registry lookup**, not a string test on the prefix. The name is declared once, in
  the tool's own module. The prefix is a convention for humans and never load-bearing.
- `assertNoShadowing` throws at boot if a future MCP server claims a name a local tool holds.
- Local tools receive a `context` (Slack user, channel, thread) that MCP tools never see. That
  asymmetry is why they are separate modules, not a flag on a shared one.

`propose_memory` writes nothing:

```js
{ name: 'local-propose_memory',
  parameters: {
    content: string,   // one self-contained fact; no pronouns, no thread references
    context: string,   // why it is worth keeping
  } }
// returns: "Proposed. The user will be asked whether to save it. Do not assume it was saved."
```

**`src/app.js` posts the proposal as a second message in the thread**, after `progress.finish(reply)`
resolves — not as blocks on the reply. `src/progress.js` owns the reply message and its `update`
callback passes `text` only; anything Block Kit written there would be clobbered on the next flush.
A separate message also keeps the buttons from racing the streaming answer.

```
🧠 Remember this?
> Deploys to orbit are gated on the orbit-ci check passing.
[Save for everyone]  [Save just for me]  [Discard]
```

The button `value` carries the whole candidate as JSON, so **there is no server-side proposal
store** — no TTL, no eviction, nothing lost to a restart between reply and click. Slack signs the
payload, so it cannot be forged; Slack's 2000-char limit on `value` caps `content` at ~1200 chars,
enforced in the tool schema.

`app.action(/^memory_(save_shared|save_user|discard)$/)` retains to the chosen bank, then
`chat.update`s the proposal into a terminal state (`✅ Saved for everyone — @ryan`), which makes
stale buttons harmless. Two people clicking simultaneously can produce two retains; Hindsight
extracts the same fact from identical text, and the cost is a duplicate memory rather than a
corruption. Not worth a lock.

Retain metadata records `slack_user` (who clicked), `slack_channel`, `slack_thread`, and
`proposed_by` — the provenance trail.

At most **one proposal per turn**; extras are dropped with a log line.

One Slack app change: **Interactivity must be toggled on**. Under Socket Mode that needs no request
URL, no tunnel, and no inbound firewall rule, so the repo's "no public URL" property survives.

## Administration — `npm run memory`

Hindsight's UI on `:9999` browses banks, memories and mental models. Alongside it, a thin
`src/memory-cli.js` mirroring `budget-cli.js`, because every governance concern in this repo has a
CLI:

```sh
npm run memory -- list                # every bank, memory count
npm run memory -- list colombus       # memories in one bank
npm run memory -- show <memory-id>
npm run memory -- forget <memory-id>
npm run memory -- clear slack:U123ABC
```

## Failure modes

| Failure | Test | Handling | User sees |
| --- | --- | --- | --- |
| Hindsight down at boot | `tests/llm.test.js` | `health()` logs, does not throw | Bot starts normally |
| Recall times out or 5xx | `tests/memory.test.js` | Tool throws → loop returns `Error:` to model | Model says it couldn't check memory |
| One bank fails, one succeeds | `tests/memory.test.js` | `allSettled` — survivor's memories used | A normal answer |
| Recall returns nothing | `tests/memory.test.js` | Explicit `No memories found` | A normal answer |
| Retain fails on click | `tests/approval.test.js` | Buttons replaced with the error | `⚠️ Couldn't save that — <reason>`; the fact is still in the message text |
| Extraction LLM fails inside Hindsight | `tests/approval.test.js` | Surfaces as a retain error | As above |
| Two people click at once | `tests/approval.test.js` | Accepted: duplicate memory, not corruption | Terminal state either way |
| Model proposes repeatedly | `tests/llm.test.js` | Capped at one per turn, extras logged | One proposal |
| Model never calls recall | `tests/llm.test.js` (asserts the mandate is in the prompt) | **Prompt-level only** | A memory-less answer, silently |
| Memory contradicts current code | — | Prompt tells the model to prefer the GitHub tools | — |

The last-but-one row is the one honest soft spot in the design, and it is named rather than hidden.

## Tests

All stubbed. No Hindsight container in CI.

- **`tests/memory.test.js`** — bank naming; parallel dual-bank recall with origin tags;
  merge/rank/truncate to `recallLimit`; one bank failing still yields the other's results; timeout
  throws; empty recall returns the explicit negative, not an empty string.
- **`tests/tools.test.js`** — `listTools()` merges gateway and local; `callTool` routes local by
  registry rather than by prefix; `assertNoShadowing` throws on collision; the existing MCP→OpenAI
  translation coverage (`toOpenAiTools`, `flattenContent`) moves here intact.
- **`tests/llm.test.js`** (extended) — `local-propose_memory` returns "pending approval" **and
  performs no write**; the assertion that the retain spy was never called is the most important test
  in the suite, because it is the approval guarantee in executable form. Plus: the system prompt
  contains the recall mandate; a second proposal in one turn is dropped.
- **`tests/approval.test.js`** — each button retains to the correct bank with the correct metadata;
  the message updates to a terminal state; a retain failure surfaces on the message; a click on an
  already-resolved proposal is harmless.

Existing test imports of `../src/tools.js` must become `../src/tools/index.js` — Node ESM does not
resolve directory indexes.

## Environment

| Variable | Default | Purpose |
| --- | --- | --- |
| `HINDSIGHT_BASE_URL` | `http://localhost:8888` | Where the bot reaches Hindsight. |
| `HINDSIGHT_PORT` | `8888` | Host port for the API. Bound to `127.0.0.1`. |
| `HINDSIGHT_UI_PORT` | `9999` | Host port for the admin UI. Bound to `127.0.0.1`. **No auth by default.** |
| `HINDSIGHT_DB_PASSWORD` | — | Password for the `hindsight` Postgres. Required. |
| `HINDSIGHT_LITELLM_KEY` | — | LiteLLM **virtual** key Hindsight uses for extraction. Required. |
| `MEMORY_SHARED_BANK` | `colombus` | Bank id for workspace-wide memory. |
| `MEMORY_RECALL_LIMIT` | `8` | Memories returned per recall. |
| `MEMORY_TIMEOUT_MS` | `2000` | Recall gives up after this and reports an error to the model. |

---

## Engineering Review Handoff

Reviewed 2026-07-12 by `code-plan-eng-review`. Resolved during review:

| Raised | Outcome |
| --- | --- |
| Shared Postgres init script | **Dead on arrival** — init scripts only run on an empty data dir. Replaced with a dedicated `hindsight-db` container; both DBs moved to PG18 while the volume is disposable. |
| Prompt caching broken by a per-user system turn | **Moot** — `src/llm.js` sets no `cache_control` breakpoints; there is no cache to break. Question withdrawn. |
| `claude-haiku-4-5` must be added to `litellm/config.yaml` | **Already there.** No model change needed. |
| Reuse `src/progress.js` for the proposal `chat.update` | **False** — its `update` callback passes `text` only and owns the reply's render loop. The proposal is a separate message. |
| Recall as an unconditional preamble | **Reversed.** The model writes better queries than a raw last-message can, and can recall mid-tool-loop. Recall is a model-invoked tool, with a system-prompt mandate replacing the structural guarantee. |
| Cold-start model load blows the 2s timeout | Compose healthcheck performs a real recall, warming both models before anything depends on them. Model cache is a named volume. |
| Anaphoric recall queries ("why?") | Dissolved by the tool decision — the model resolves the anaphora when it writes the query. |
| Concurrent button clicks | Accepted: a duplicate memory, not a corruption. No lock. |

### Open questions for implementation

1. **Bank cardinality.** One Hindsight bank per human. No known scaling wall, but unverified above
   a few hundred banks.
2. **Extraction spend is unbudgeted.** Hindsight sends no `end_user`, so memory cost sits on a
   virtual key outside every Slack user's budget. Accepted for now; revisit if it becomes material.
3. **Detecting a self-hosting regression.** If a future Hindsight release changes an embeddings or
   reranker default to a cloud provider, the constraint breaks silently. The pinned tag defends
   against it; a boot-time assertion on the effective provider would be better.

### Files that change

New: `src/memory.js`, `src/tools/index.js`, `src/tools/mcp.js`, `src/tools/local.js`,
`src/tools/local/recall-memory.js`, `src/tools/local/propose-memory.js`, `src/memory-cli.js`,
`tests/memory.test.js`, `tests/tools.test.js`, `tests/approval.test.js`.

Modified: `docker-compose.yml` (`hindsight`, `hindsight-db`; `db` → `postgres:18`),
`src/config.js` (`memory` block), `src/llm.js` (tool `context` threading, one-proposal cap),
`src/app.js` (proposal message, `app.action` handlers), `src/tools.js` (deleted → `src/tools/`),
`config.bot.systemPrompt` (recall mandate), `tests/llm.test.js` (imports + new cases),
`package.json` (`memory` script, `@vectorize-io/hindsight-client`), `.env.example`, `README.md`.

`litellm/config.yaml`: no functional change. Add a comment stating that registering Hindsight's MCP
server there would hand the model a `retain` tool and destroy the approval gate — one of the rare
cases where a comment records a constraint the code cannot.

Slack app config: enable **Interactivity**. No new bot scopes (`chat:write` already covers
`chat.update`).

### Reuse

- `src/github/repo.js` — the template for `src/memory.js`: thin adapter, injected deps.
- `src/budget-cli.js` — the template for `src/memory-cli.js`, down to the argument grammar.
- `src/budget.js#customerId` — already produces `slack:U123`; `userBank()` is the same string.
- The tool loop in `src/llm.js` — unchanged apart from threading `context`. Both local tools ride
  the loop that already exists, including its `Error: …` conversion for failing tools.
- `src/progress.js#toolLabel` — already renders `local-recall_memory` correctly; it splits on `-`
  and takes the last segment.

### Not in scope

- `reflect` and mental models. Hindsight generates them; nothing here reads them.
- In-Slack memory browsing and a `[Forget this]` button on recalled facts. The UI and CLI are the
  admin surface.
- Automatic retention without a human click, in any form.
- Non-text memory: no files, images, or attachments.
- Per-channel banks.
- Editing a proposal before saving. Save or discard, nothing between.
- Authenticating the Hindsight UI. It is bound to localhost instead.

### Validation

```sh
npm test                                  # stubbed; must stay green offline
npm run gateway:up                        # db + litellm + hindsight-db + hindsight
docker compose ps                         # hindsight healthy only after models load (~5 min first boot)
npm run memory -- list                    # CLI reaches hindsight
npm run start:mcp && npm start            # boot log shows N tools, including the two local ones
```

Manual, in Slack:

1. Teach a fact ("deploys are gated on orbit-ci") → proposal buttons appear.
2. *Save for everyone* → terminal state; `npm run memory -- list colombus` shows it.
3. New thread, **different user**, ask about deploys → the model calls `recall_memory` (visible in
   the progress message) and uses the fact.
4. *Save just for me* on something else → a second user asking the same question does not get it.
5. *Discard* → nothing written; confirm with the CLI.
6. `docker stop colombus-hindsight` → the bot still answers; the model reports it could not check
   memory rather than failing.
7. LiteLLM UI: extraction calls appear under the Hindsight virtual key; Slack traffic under end
   users, unchanged.

### Risk areas

- **Architecture** — the local/MCP tool split contradicts the README's promise that "adding a
  capability means registering an MCP server, no change to this app." Amend the README honestly.
- **Correctness of the gate** — the feature rests on the model having no write path. Registering
  Hindsight's MCP server in `litellm/config.yaml` would silently destroy that. Hence the comment.
- **Recall compliance** — prompt-level, not structural. The known soft spot.
- **Failure modes** — `allSettled` vs `all` is exactly the kind of thing that passes review and
  fails in production. It has a test for that reason.
- **Security / privacy** — personal banks hold DM content. The Hindsight UI has no auth by default
  and must stay bound to localhost. This belongs in the README beside the existing
  `STORE_PROMPTS_IN_SPEND_LOGS` warning, which has the same shape.
- **Rollout** — first boot downloads ~150MB of models; the healthcheck `start_period` must tolerate
  it or the stack looks broken on day one.
