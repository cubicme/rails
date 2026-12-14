# The broker

> **Status.** Wave 1.1 builds the config, the rules and the service, tested with fakes.
> Wave 1.2 adds the usage sources (the code that asks Claude and ChatGPT how much is used),
> the HTTP server and `broker/index.ts`. Until then, this page describes the target.

## What the broker is

The broker is a small service of its own. It runs next to rails, on port 3002.

It owns every provider, model, harness and account. Nothing else needs to know about accounts or usage.

A workflow step names only what it needs: a model, an effort and its needs (does it need the
interactive driver?). Rails adds whether the run's context is personal. Rails asks the broker:
"give me a runner for this step". The broker picks the harness and the account, checks what is
left on each account, and answers with a runner. Rails runs it. When the step ends, rails reports
what happened.

The broker also shows the availability of every account: how much of each limit is used, and when
it resets.

## Words

- **Provider**: the company that makes a model. Today `anthropic` and `openai`.
- **Model**: one model a step can name, such as `fable`, `opus` or `gpt-6-astra`. The id is the same everywhere.
- **Harness**: the command line tool (CLI) that runs an agent, such as `claude` or `codex`. A harness runs some
  models, maybe under its own names. It offers **drivers** (`batch` runs to the end on a prompt file;
  `interactive` runs claude in the step's tmux pane, which the Artifact tool needs). It has **capabilities**
  (`interactive`, `resume`, `skill:<name>`).
- **Account**: one login. It belongs to one provider. Some harnesses can use it. It serves work steps,
  personal steps, or both.
- **Window**: one usage limit of an account, as the provider reports it: a session, a week, or a week for one
  model only (the Fable week). The broker shows whatever windows the provider sends.
- **Request**: what a step needs: a model, an effort (how hard the model thinks: `low` to `max`) and flags.
- **Runner**: the broker's answer. It names the harness, the account, the model, the effort and the driver, and
  carries the environment and the command templates that rails needs to run the step.
- **Assignment**: a request that the broker answered and kept. The same request key always gets the same
  assignment back. A report closes it with what happened (status, failure, tokens).

## Run it

```
npm run dev:broker
```

The broker listens on port 3002 and binds to `127.0.0.1` only, so nothing outside this machine can reach it.
It reads `broker.json` from the repo root and keeps its data in `data/broker/broker.sqlite`.

## HTTP

All routes live under the base path `/broker`. No response ever carries a credential.

```
GET  /catalog                           -> Catalog
GET  /availability[?refresh=1]          -> AccountAvailability[]   (cached up to usageTtlMs)
POST /runners          RunnerRequest    -> Assignment              (400 with problems when invalid;
                                                                    the same key returns the same answer)
GET  /runners/:assignmentId             -> Runner                  (404 unknown)
POST /runners/:assignmentId/report  AttemptReport -> 204           (404 unknown; a repeat replaces)
GET  /assignments?limit=<n>             -> AssignmentRecord[]      (newest first; default 50)
GET  /costs?since=<iso>&until=<iso>     -> CostReport              (until defaults to now; 400 on a bad range)
GET  /health                            -> { ok: true }
```

Errors look like `{ error: string, problems?: string[] }`, with status 400 or 404.
The types are in `shared/broker.ts`; that file is the contract.

## broker.json

`broker.json` sits at the repo root, next to `config.json`. It holds the catalog and the accounts.
It holds no secrets: logins stay in the keychain and in each CLI's own files.

This is the real file:

```json
{
  "port": 3002,
  "usageTtlMs": 300000,
  "usageTimeoutMs": 5000,
  "models": [
    { "id": "fable", "provider": "anthropic", "label": "Fable", "fallback": "gpt-6.3-astra",
      "price": { "input": 10, "cached": 0.25, "cacheWrite": 20, "output": 50 } },
    { "id": "opus", "provider": "anthropic", "label": "Opus", "fallback": "gpt-6.3-astra",
      "price": { "input": 4, "cached": 0.2, "cacheWrite": 8, "output": 20 } },
    { "id": "sonnet", "provider": "anthropic", "label": "Sonnet",
      "price": { "input": 2, "cached": 0.1, "cacheWrite": 4, "output": 10 } },
    { "id": "gpt-6.3-astra", "provider": "openai", "label": "GPT-6.3 Astra", "fallback": "opus",
      "price": { "input": 8, "cached": 0.4, "cacheWrite": 0, "output": 40 } },
    { "id": "gpt-6.2-astra", "provider": "openai", "label": "GPT-6.2 Astra",
      "price": { "input": 8, "cached": 0.4, "cacheWrite": 0, "output": 40 } },
    { "id": "gpt-6.2-sol", "provider": "openai", "label": "GPT-6.2 Sol",
      "price": { "input": 2, "cached": 0.1, "cacheWrite": 0, "output": 10 } },
    { "id": "gpt-6-astra", "provider": "openai", "label": "GPT-6 Astra",
      "price": { "input": 10, "cached": 1, "cacheWrite": 0, "output": 50 } },
    { "id": "gpt-6-luna", "provider": "openai", "label": "GPT-6 Luna",
      "price": { "input": 0.1, "cached": 0.01, "cacheWrite": 0, "output": 0.5 } },
    { "id": "gpt-6.1-sol", "provider": "openai", "label": "GPT-6.1 Sol",
      "price": { "input": 2, "cached": 0.1, "cacheWrite": 0, "output": 10 } },
    { "id": "gpt-6.1-terra", "provider": "openai", "label": "GPT-6.1 Terra",
      "price": { "input": 1, "cached": 0.05, "cacheWrite": 0, "output": 5 } },
    { "id": "gpt-5.6-sol", "provider": "openai", "label": "GPT-5.6 Sol",
      "price": { "input": 4, "cached": 0.4, "cacheWrite": 0, "output": 20 } }
  ],
  "harnesses": {
    "claude": {
      "kind": "claude",
      "label": "Claude Code",
      "drivers": {
        "batch": {
          "command": "claude -p --output-format stream-json --verbose {model_args} < \"{prompt_file}\" | tee \"{log_file}\"",
          "resume": "claude -p --output-format stream-json --verbose {model_args} --resume \"{session}\" < \"{prompt_file}\" | tee \"{log_file}\""
        },
        "interactive": {
          "command": "claude-step \"{prompt_file}\" \"{last_message_file}\" \"{log_file}\" {model_args}",
          "resume": "claude-step \"{prompt_file}\" \"{last_message_file}\" \"{log_file}\" {model_args} --resume \"{session}\""
        }
      },
      "defaultDriver": "batch",
      "capabilities": ["interactive", "resume"],
      "models": {
        "fable": { "id": "fable", "efforts": ["low", "medium", "high", "xhigh", "max"] },
        "opus": { "id": "opus", "efforts": ["low", "medium", "high", "xhigh", "max"] },
        "sonnet": { "id": "sonnet", "efforts": ["low", "medium", "high", "xhigh", "max"] }
      }
    },
    "codex": {
      "kind": "codex",
      "label": "Codex",
      "drivers": {
        "batch": {
          "command": "codex --no-daemon exec --skip-git-repo-check --json {model_args} -o \"{last_message_file}\" - < \"{prompt_file}\" 2>&1 | tee \"{log_file}\"",
          "resume": "codex --no-daemon exec resume --skip-git-repo-check --json {model_args} -o \"{last_message_file}\" \"{session}\" - < \"{prompt_file}\" 2>&1 | tee \"{log_file}\""
        }
      },
      "defaultDriver": "batch",
      "capabilities": ["resume"],
      "models": {
        "gpt-6.3-astra": { "id": "gpt-6.3-astra", "efforts": ["low", "medium", "high", "xhigh"] },
        "gpt-6.2-astra": { "id": "gpt-6.2-astra", "efforts": ["low", "medium", "high", "xhigh"] },
        "gpt-6.2-sol": { "id": "gpt-6.2-sol", "efforts": ["low", "medium", "high", "xhigh"] },
        "gpt-6-astra": { "id": "gpt-6-astra", "efforts": ["low", "medium", "high", "xhigh"] },
        "gpt-6-luna": { "id": "gpt-6-luna", "efforts": ["low", "medium", "high", "xhigh"] },
        "gpt-6.1-sol": { "id": "gpt-6.1-sol", "efforts": ["low", "medium", "high", "xhigh"] },
        "gpt-6.1-terra": { "id": "gpt-6.1-terra", "efforts": ["low", "medium", "high", "xhigh"] },
        "gpt-5.6-sol": { "id": "gpt-5.6-sol", "efforts": ["low", "medium", "high", "xhigh"] }
      }
    }
  },
  "accounts": [
    {
      "id": "claude-work",
      "label": "Claude (work)",
      "provider": "anthropic",
      "serves": ["work"],
      "harnesses": ["claude"],
      "env": {},
      "usage": { "kind": "claude-oauth" }
    },
    {
      "id": "claude-personal",
      "label": "Claude (personal)",
      "provider": "anthropic",
      "serves": ["personal"],
      "harnesses": ["claude"],
      "env": { "CLAUDE_CONFIG_DIR": "~/.claude-personal" },
      "usage": { "kind": "claude-oauth", "configDir": "~/.claude-personal" }
    },
    {
      "id": "chatgpt",
      "label": "ChatGPT",
      "provider": "openai",
      "serves": ["work", "personal"],
      "harnesses": ["codex"],
      "env": {},
      "usage": { "kind": "codex" }
    }
  ]
}
```

What each part means:

- `port`: where the broker listens. Default 3002.
- `usageTtlMs`: how long a usage read is reused before the broker asks the provider again. Default 300000 (5 minutes).
  The web asks for the usage every 120 s while a page shows it, so most of its asks are served from this cache.
  The broker never reads the providers on a schedule, only when asked and its answer is older than this.
  An account's read also ends early once an exhausted window in it has reset, so a login with room again is seen
  at once. A new read that still says exhausted with that same passed time is kept for the full TTL.
- `usageTimeoutMs`: the longest one usage read may take, keychain included. Default 5000.
- `dataDir`: where the database lives. Default `data/broker` next to `broker.json`. A relative path is taken from
  the folder of `broker.json`.
- `models`: every model a step can name, with its `provider` and its `label` (shown in the UI; a window for one
  model names it by this label). The order is the order of preference.
  - `price`: optional. What a million tokens cost at the list price, in USD: `input` (fresh input), `cached`
    (cache reads), `cacheWrite` (cache writes) and `output`. Four numbers, each 0 or more. Without it the model's
    cost is unknown. See [Prices and costs](#prices-and-costs).
  - `fallback`: optional. Another model in `models`, tried once when no account can run this one. It is never
    followed further, so `opus` and `gpt-6.3-astra` may name each other. It must not name the model itself or a model
    the file does not list. Clients never see it: the catalog leaves it out. The shipped `broker.json` sends `fable`
    and `opus` to `gpt-6.3-astra`, and `gpt-6.3-astra` to `opus`.
- `harnesses`: one entry per harness, keyed by its id. The order is the order of preference.
  - `kind`: which family of code rails uses to run it and read its logs: `claude`, `codex` or `pi`.
  - `drivers`: the command templates per driver. `command` starts a step. `resume` continues a session and must
    contain `{session}`; `command` must not. Placeholders: `{prompt_file}`, `{log_file}`, `{last_message_file}`,
    `{cwd}`, `{model_args}`, and `{session}` in `resume`. These are today's templates from `config.json`, moved.
  - `defaultDriver`: the driver used when the step does not need `interactive`.
  - `capabilities`: what the harness can do. `interactive` needs an interactive driver; `resume` needs a
    `resume` template on every driver.
  - `models`: the models this harness runs. `id` is the name its CLI wants (it may differ from the model id).
    `efforts` are the efforts it accepts for that model, in any order; the broker sorts them from `low` to `max`.
- `accounts`: the logins. The order is the order of preference.
  - `serves`: `work`, `personal` or both.
  - `harnesses`: the harnesses that can run with this login. Each one must run a model of the account's provider.
  - `env`: environment variables a command needs to run as this login, such as `CLAUDE_CONFIG_DIR`. Optional.
  - `usage`: where the broker reads what is used. `claude-oauth` asks Claude's usage endpoint with the keychain
    token of the login in `configDir` (default `~/.claude`). `codex` asks ChatGPT's usage endpoint with the token
    in `authFile` (default `~/.codex/auth.json`). A `claude-oauth` account must be `anthropic`; a `codex` account
    must be `openai`.

Good to know:

- **Rails renders the templates.** The broker never runs a command. It hands out the templates of the chosen
  driver, the `{model_args}` text (the model and effort flags, already quoted for bash) and the `env`.
- **`~/` is expanded.** A leading `~/` (or a lone `~`) in `dataDir`, in `env` values, in `configDir` and in
  `authFile` becomes your home directory when the file is loaded. So everything after the loader sees full paths.
- **Every problem at once.** The loader (`broker/config.ts`) checks the whole file and lists every problem in
  one error. A key it does not know is a problem too, because it is usually a typo.

## The rules

These rules are pure code in `broker/domain/`. Tests check them in business terms.

### When an account is exhausted

An account is **exhausted for a model** when it cannot run that model right now:

- A window marked exhausted counts for every model, unless it is scoped to one model. A scoped window counts
  only for the model whose label it names (case does not matter). So when only the Fable week is used up,
  `fable` is exhausted and `opus` is not.
- A model that the provider lists as unavailable on the account is exhausted there.
- When the usage could not be read, the account is **not** exhausted. Its availability shows the error. If the
  login is really out, the harness itself will refuse.

What the providers say:

- Claude: a limit is exhausted at 100% or more. Its `is_active` flag is not read: it marks the window the
  provider shows first, at any percent.
- Codex: the weekly window is exhausted when the limit is reached, when it is not allowed, or at 100% or more.
  When the provider says the limit is reached but gives no usable window, a `Limit` window at 100% stands in.
  A model marked not available goes on the account's unavailable list.

### How a runner is picked

The broker goes through these steps in order. The first runner it finds wins. Every account it skips gets a
reason, and that reason ends up in the runner's `reason` or in the "none" answer.

1. **Harnesses.** Keep the harnesses that run the model, accept the effort for it (no effort always fits) and
   have every capability the step needs. A pin keeps only the pinned harness. If none is left, the answer is
   "none: no harness runs this model with these needs or this effort".
2. **Accounts.** For each harness, in the order of `broker.json`, take the accounts of the model's provider that
   list the harness, in the order of `broker.json`.
   - A **personal** step keeps only accounts that serve `personal`. It never runs on a work-only account.
   - A **work** step takes every (harness, account) pair whose account serves `work` first, harness by harness.
     Pairs whose account serves only `personal` come after all of them, as the last resort. So a work account on a
     later harness beats a personal account on an earlier one. The reason then says
     `work accounts exhausted; using personal account <id>`.
   - A pin keeps only the pinned account.
3. **Pick.** Skip the accounts that are exhausted for the model, and the accounts the request lists in `blocked`
   until their time. A block counts even when the usage shows room or could not be read; it ends at its time
   exactly. The first account left gives the runner. The driver is `interactive` when the step needs it, otherwise
   the harness's default driver.
4. **Fallback.** If no account can run the model, the request has no pin, and `broker.json` gives the model a
   `fallback`, steps 1 to 3 run once more for that model, on the same usage read, with the same effort, needs and
   personal rule. So another login for the same model always wins over another model. The runner is built from the
   model that runs: its harness, templates, flags and price. Its reason starts with `fallback to <model>:` and ends
   with why the first model could not run.
5. **None.** If nothing is left, the answer is "none". It lists each account and why it was skipped, for both models.
   `retryAt` says when to try again:
   - An account that is out for now (an exhausted window or a block) has room again when the last of them ends.
     That time is unknown when a window has no reset time, or has one that already passed while the provider still
     says exhausted.
   - `retryAt` is the earliest known time over every such account, of either model.
   - When accounts are out for now but none has a known time, `retryAt` is a check 5 minutes on, and the reason
     ends with `no reset time is known, so check again at <time>`. It is a time to look again, not a promise.
   - A model the provider calls unavailable, a personal rule or a missing harness promise nothing, so on their own
     they give no `retryAt`.

Also:

- **Same key, same answer.** A request key the broker has seen before gets the stored assignment back, even if
  the accounts changed in between.
- **One at a time.** Requests are handled in one queue, so they are answered in order and a key is never stored
  twice. The broker has no local quota: two steps may land on the same account, and the provider's usage decides.
- **Pins.** A continuation or a retry pins the harness and the account of the earlier attempt, so the session
  can be resumed. The broker still refuses when that account is exhausted. A pinned request never falls back to
  another model, and it cannot carry `blocked`.
- **Blocked accounts.** A request may list accounts that refused an earlier attempt of the step, each with the
  time until which it is out: `blocked: [{ account, until }]`. Each account at most once, and `until` an ISO time;
  the broker keeps it in UTC. An id that is no longer in `broker.json` matches nobody. Blocks belong to their
  request: they never block another request, and the broker keeps no list of its own.
- **Reports.** A failed attempt says why with `failure.kind`: `capacity`, `usage_limit` (the provider refused
  the login for its usage), `auth` or `other`, and a `message`. Only succeeded attempts count in the costs.
- **Resume.** `resume` means every driver of the harness can continue a session.

## Prices and costs

The broker can say what the work cost, per account and per model. It is a **list-price equivalent**: every
account is a subscription, so nobody pays these amounts. It is what the same tokens would cost on the provider's
API at its public price. Read it as "how much work was done", not as a bill.

**What is stored: tokens, never money.** Rails reports each attempt with the tokens it used (`input`, `output`,
`cached`, `cacheWrite`; `input` holds all three kinds of input). The broker keeps them on the assignment.

**What is computed: money, every time it is listed.** `broker.json` holds one price per model. The cost of an
attempt is worked out from today's price each time it is asked for (`costUsd` in `shared/cost.ts`):

```
fresh input  = input - cached - cacheWrite
cost         = (fresh input x input price + cached x cached price
                + cacheWrite x cacheWrite price + output x output price) / 1,000,000
```

So when you change a price and restart the broker, every cost changes, old attempts too. The broker never tells
you what a price was back then.

**The prices** are the official list prices of 2026-11-03 (the two GPT-6.2 rows: 2026-11-19, the GPT-6.3 Astra row: 2026-12-14), per million tokens:

| model         | input | cache read | cache write | output | source |
| ------------- | ----: | ---------: | ----------: | -----: | ------ |
| fable         |    10 |       0.25 |          20 |     50 | Claude Fable 5.1, [Anthropic pricing](https://platform.claude.com/docs/en/about-claude/pricing) |
| opus          |     4 |       0.20 |           8 |     20 | Claude Opus 5.5, same page |
| sonnet        |     2 |       0.10 |           4 |     10 | Claude Sonnet 5.5, same page |
| gpt-6.3-astra |     8 |       0.40 |           0 |     40 | [OpenAI pricing](https://developers.openai.com/api/docs/pricing), Standard, short context (up to 272K input tokens) |
| gpt-6.2-astra |     8 |       0.40 |           0 |     40 | same page, short context |
| gpt-6.2-sol   |     2 |       0.10 |           0 |     10 | same page, short context |
| gpt-6-astra   |    10 |       1    |           0 |     50 | same page |
| gpt-6-luna    |  0.10 |       0.01 |           0 |   0.50 | same page |
| gpt-6.1-sol   |     2 |       0.10 |           0 |     10 | same page |
| gpt-6.1-terra |     1 |       0.05 |           0 |      5 | same page |
| gpt-5.6-sol   |     4 |       0.40 |           0 |     20 | same page, short context (up to 272K input tokens) |

- Claude's cache write is the **1-hour** rate. That is the cache Claude Code uses on a subscription.
- OpenAI's cache write is 0: Codex reports no cache writes, so there is nothing to price.
- One price per model. Higher prices for very long prompts, batch or fast modes are not modelled.

**What counts.** Only attempts whose report says `succeeded` and that have token counts. A failed or cancelled
attempt keeps its tokens on its record, but no sum includes them (`countedTokens` in `shared/cost.ts` holds this
rule for the broker and for rails). A runner without a report does not count either.

**The route.** `GET /broker/costs?since=<iso>&until=<iso>` sums the attempts whose report's `finishedAt` is in
`[since, until)`: `since` is in, `until` is out. `until` defaults to now. Times may carry an offset; the answer
gives both in UTC, and a report's `finishedAt` is kept in UTC too (older reports are rewritten in UTC when the
broker starts). A missing or broken `since`, a broken `until`, or a `since` that is not before `until` is a
400 with the problems.

```
curl 'http://127.0.0.1:3002/broker/costs?since=2026-11-01T00:00:00Z'
```

The answer (`CostReport` in `shared/broker.ts`) has one line per account and one line per model, in the order
of `broker.json`. A line has its `id`, `label`, `attempts` (how many attempts counted), the summed `tokens` and
`usd`. A line with no counted attempt is left out.

- `usd` is **absent** when any attempt in the line is on a model without a price. The tokens are still there.
- An attempt on a model or an account that is no longer in `broker.json` still counts. Its line comes after the
  others and is labelled with the id. A model that left has no price, so every line with one of its attempts
  has no `usd`.
- The search reads every assignment (no index). That took about 50 ms for 50,000 assignments; the broker keeps
  a few dozen a day.

## Where things live

```
broker/README.md
broker/index.ts                   composition root: broker.json -> modules -> HTTP on 127.0.0.1:3002
broker/config.ts                  loads and validates broker.json; every problem reported at once
broker/domain/catalog.ts          builds the Catalog from config; which harness runs which model with which needs
broker/domain/availability.ts     windows -> is this account exhausted for this model?
broker/domain/selection.ts        the policy: request + catalog + availability + fallback + time -> decision (pure)
broker/domain/events.ts           RunnerDecided | NoRunnerAvailable (what selection returns)
broker/application/ports.ts       BrokerService (input), UsageSource, AssignmentStore, Clock, Ids (output)
broker/application/broker.ts      BrokerService: validate, serialize, decide, attach command + env, store
broker/application/commands.ts    per HarnessKind: model and effort flags for {model_args} (pure)
broker/application/isoTime.ts     the one time form the broker keeps (toISOString) and its parser
broker/infra/usage/claudeOauth.ts GET api.anthropic.com/api/oauth/usage with the keychain token -> windows
broker/infra/usage/codex.ts       GET chatgpt.com/backend-api/wham/usage with ~/.codex/auth.json -> windows
broker/infra/usage/keychain.ts    `security find-generic-password -s <service> -w` under a timeout; service name
                                  for a CLAUDE_CONFIG_DIR login = "Claude Code-credentials-" + sha256(dir)[0:8]
broker/infra/usage/cache.ts       per-account TTL cache, ended early by a reset; one refresh in flight per account
broker/infra/assignments.ts       sqlite (node:sqlite) at data/broker/broker.sqlite; one table of assignments
broker/config.types.ts            the loaded shape of broker.json
broker/infra/http.ts              express router for the contract in shared/broker.ts
broker/testing/fakes.ts           FakeUsageReader, FakeUsageSource, MemoryAssignmentStore, FixedClock, SequenceIds
broker.json                       the catalog and the accounts (no secrets)
shared/broker.ts                  the contract: types and words, shared with rails and the web
```

The domain is pure: no files, no network, no clock. The application service talks to the outside only through
the ports in `broker/application/ports.ts`. The infra code implements those ports.
