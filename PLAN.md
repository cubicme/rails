# Implementation plan

Contracts live in `shared/types.ts`, `shared/api.ts` and `server/interfaces.ts`.
Modules implement one interface each and import others only via `server/interfaces.ts`.
Storage is JSON files under `data/`. Runtime is Node 22, TypeScript, ESM, run with `tsx`.

## Modules

| # | Module | Files | Implements | Depends on | Owner |
|---|--------|-------|-----------|------------|-------|
| 1 | store | `server/store.ts` | `Store` | fs | agent A |
| 2 | allocator | `server/allocator.ts` | `AgentAllocator` | `AppConfig`, `data/usage.json` | agent A |
| 3 | agents | `server/agents/{index,claude,codex,script}.ts` | `AgentRegistry`, `AgentAdapter`, `ScriptRunner` | `AppConfig` | agent A |
| 4 | executor | `server/executor.ts` | `Executor` | tmux CLI | agent B |
| 5 | fsm | `server/fsm.ts` | `Fsm` | nothing | agent B |
| 6 | engine | `server/engine.ts` | `RunService` | 1 to 5 via interfaces | agent B |
| 7 | api | `server/api.ts`, `server/index.ts`, `server/config.ts` | HTTP in `shared/api.ts` | 1, 2, 6 | agent C |
| 8 | web | `web/**` | consumes `shared/api.ts` | 7 over HTTP | agent D |

## Per-module notes

**store** — one JSON file per item: `data/contexts/<id>.json`, `data/workflows/<id>.json`,
`data/runs/<id>/run.json`. Atomic writes (write temp, rename). `stepDir` is `data/runs/<id>/steps/<index>`.

**allocator** — weekly window starts Monday 00:00 local. Usage persisted in `data/usage.json`
as `{ [weekStart]: { [agent]: count } }`. Fallback from `config.fallback`.

**agents** — adapters render `config.agents[id].command` with the placeholders.
Claude: stream-json log; `readLastMessage` finds the last line with `"type":"result"` and returns `result`.
Codex: the command writes the last message to `{last_message_file}` with `-o`; `readLastMessage` reads it.
Script: `ScriptRunner` writes `script.sh` next to the prompt file and returns `bash <script.sh> 2>&1 | tee <log>`;
`readLastMessage` returns the log. No permission flags are passed to either CLI; they inherit the user's defaults.

**executor** — writes `<stepDir>/run.sh`:
```
#!/bin/bash
set -o pipefail
cd "<cwd>"
export WF_RUN_ID='...'   # one line per env entry, single-quote escaped
<command>
echo $? > "<stepDir>/exit"
```
Session: `tmux new-session -d -s <session> -c <cwd>` with `remain-on-exit on`.
Step: `tmux new-window -d -t <session>: -n <windowName> -c <cwd> "bash <stepDir>/run.sh"`.
`stepExit` reads `<stepDir>/exit`. Treat a dead session with no exit file as exit code 137.

**fsm** — pure. Prompt sections and transition rules are specified in `server/interfaces.ts`.
`VARS:` values are coerced with `String()`; nested objects are JSON-stringified.

**engine** — `tick()` is the only place that mutates run state besides start/pause/resume/cancel.
Prompt file: `<stepDir>/prompt.md`. Log: `<stepDir>/log.txt`. Last message: `<stepDir>/last.md`.
On restart, `tick()` must recover: a running StepRecord with an exit file is processed; without one and
with a dead session it is marked failed with exit 137.

**api** — Express, `express.json()`, CORS, routes exactly as in `shared/api.ts`.
`index.ts` is the composition root: load config, build store, allocator, registry, executor, fsm,
engine, mount the API, `setInterval(engine.tick, config.tickMs)`. Validate inputs with plain checks and
return `{ error }` with 400/404/409.

**web** — Vite + React 18 + react-router + `@xyflow/react`. Pages: Contexts (list + form),
Workflows (list), Workflow editor (React Flow canvas; node side panel: name, kind (agent/script), agent + dispatch or
script textarea, set as initial, delete; edge side panel: outcome, delete; save), Runs (start form + list), Run detail
(read-only canvas with current node highlighted and visited nodes marked, pause/resume/cancel buttons,
history with outcome, vars and last message, log tail polled every 2 s, attach command).
Poll `GET /runs/:id` every 2 s. Vite dev server proxies `/api` to `http://localhost:3001`.

## Execution order

1. Agents A, B, C, D run in parallel against the interfaces. Each owns only its files.
2. Agent B uses in-memory fakes of Store/Allocator/Registry/Executor to test the engine; it must not
   edit agent A's files.
3. Integration: `npm install`, `npm run typecheck`, start `npm run dev`, create a context pointing at a
   scratch git repo, a two-step workflow (claude then codex), start a run, watch it finish.

## Done when

- A workflow can be drawn, saved and reloaded in the editor.
- A run executes claude, codex and script steps in its own tmux session, runs later steps in the `cwd` var, follows `OUTCOME:` edges,
  passes `VARS:` to later steps, can be paused at a step boundary, resumed and cancelled.
- The run page shows the active step and the agent's last message without a reload.

## Factories (exact export names, so modules wire together without coordination)

```ts
// server/store.ts
export function createStore(dataDir: string): Store
// server/allocator.ts
export function createAllocator(config: AppConfig, dataDir: string): AgentAllocator
// server/agents/index.ts
export function createAgentRegistry(config: AppConfig): AgentRegistry
export function createScriptRunner(): ScriptRunner
// server/executor.ts
export function createExecutor(): Executor
// server/fsm.ts
export function createFsm(): Fsm
// server/engine.ts
export function createEngine(deps: {
  store: Store; allocator: AgentAllocator; agents: AgentRegistry; scripts: ScriptRunner;
  executor: Executor; fsm: Fsm; config: AppConfig;
}): RunService
// server/config.ts
export function loadConfig(path: string): AppConfig
// server/api.ts  (express Router mounted at /api by index.ts)
export function createApi(deps: { store: Store; allocator: AgentAllocator; runs: RunService }): Router
```

Tests: `node:test` files named `*.test.ts` next to the module, run with `npm test`.
IDs: `crypto.randomUUID()`. Timestamps: ISO strings. `dataDir` is `<repo>/data`.
