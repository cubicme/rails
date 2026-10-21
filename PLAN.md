# Plan: domain v2

Goal: pure domain entities with explicit relations. Agents and models become entities; a run
carries a RunContext (cwd, request, text, vars, artifacts as files); what we tell a step and how
it must answer are modeled as Prompt, Protocol and Report; edges carry typed rules; workflow
validation lives in one shared pure module.

Contracts are final and live in `shared/types.ts`, `shared/api.ts`, `server/interfaces.ts`.
Runtime: Node 22, TypeScript, ESM, `tsx`. Storage: JSON files under `data/`. Tests: `node:test`,
`npm test` runs `server/**/*.test.ts`, `shared/**/*.test.ts` and `web/src/**/*.test.ts(x)`. Baseline before this work:
149 tests green.

## What changed in the contracts (read this before touching code)

| Area | Before | After |
|---|---|---|
| Agents | `AgentId` union + command config | `Agent { id, label, efforts, models }` served by `AgentCatalog`; `GET /agents` |
| Step model/effort | free text, global effort list | must be in the preferred agent's `models` / `efforts`; validated at save |
| Edge | `outcome: string` with reserved `''`, `*`, `error` | `rule: EdgeRule` = always / outcome(label) / fallback / error |
| Run state | `run.vars`, `run.initialDispatch`, `run.tmuxSession` | `run.request` (immutable) + `run.current: RunContext { vars, artifacts }`; `vars.cwd` stays the reserved key, seeded from `context.cwd`; no tmux in the domain |
| Artifacts | none | files in `<runDir>/artifacts/`; engine registers new files after each step; each step's message is written there as `<index>-<slug>.md` |
| Prompt | string from the Fsm | `Prompt { sections }` + `renderPrompt`; stored on the StepRecord; `GET /runs/:id/steps/:i/prompt` |
| Reporting | `OUTCOME:` / `VARS:` with `cwd` key | `Protocol` object; same `OUTCOME:` / `VARS:` lines; `Report { outcome?, vars }` |
| StepRecord | `lastMessage`, `varsOut` | `context`, `protocol`, `prompt?`, `report?`, `messageArtifact?`, `artifactsOut` |
| Validation | in `api.ts`, duplicated in `web/convert.ts` | `shared/validate.ts` used by api, engine and web |
| Executor | engine names tmux sessions | executor owns naming; all methods take `runId` |
| Start run | `initialDispatch` appended to the initial step only | `request` shown to every step |

## Modules, owners, tests

Each module is one agent. Owners edit only their files. Everything typechecks together only at
integration, so each owner verifies with their own test files plus
`npx tsc --noEmit -p tsconfig.json 2>&1 | grep <own files>`.

### 1. catalog + agents + config — agent A
Files: `server/config.ts`, `server/agents/catalog.ts` (new), `server/agents/{index,claude,codex,script,shell}.ts`,
`server/modelSettings.ts` (delete; logic moves into the catalog), tests `server/agents/*.test.ts`, `server/config.test.ts`.
- `loadConfig` validates `label`, `efforts` (subset of `EFFORT_LEVELS`, non-empty), `models` (non-empty, unique ids,
  string or `{id,label}`), rejects unknown agent ids in `agents`/`fallback`.
- `createCatalog(config)`: `all()` in `AGENT_IDS` order; `get`; `settingsFor` per the interface comment.
- Adapters unchanged except: no effort mapping any more (codex gets only the levels it lists), `{model_args}` rendering as today.
Tests: config rejects a missing `models`, an effort outside `EFFORT_LEVELS`, duplicate model ids; catalog `settingsFor`
drops the model for a fallback agent and drops an effort the fallback does not list; adapter flag rendering for both agents;
existing adapter tests keep passing.

### 2. fsm — agent B
Files: `server/fsm.ts`, `server/fsm.test.ts`.
- `protocolFor`, `composePrompt`, `renderPrompt`, `parseReport`, `applyReport`, `transition` exactly per `server/interfaces.ts`.
- Pure. No I/O. `renderPrompt` headings: `# Project context`, `# Request`, `# Task`, `# Previous step`, `# Variables`,
  `# Artifacts`, `# How to finish`.
Tests: section order and omissions; the request appears for every step; the previous section names the message artifact;
artifacts listed with producer; protocol text lists outcomes and says required/optional and explains the `cwd` key;
`parseReport` last-line wins, markdown decoration, backticks, invalid JSON, blank outcome; `applyReport` merges vars,
resolves a relative or `~` `cwd` against stepCwd and keeps it absolute, ignores a blank `cwd`, never touches artifacts;
every transition rule including `error`-only edge
on exit 0 (done) and single `error` edge on exit 1 (next).

### 3. store — agent C
Files: `server/store.ts`, `server/migrations.ts` (new), `server/store.test.ts`, `server/migrations.test.ts`.
- `artifactsDir(runId)`.
- Read-time migration of old JSON: edges with `outcome` string -> `rule` (`''`->always, `*`->fallback, `error`->error,
  else outcome); runs with `vars`/`initialDispatch`/`tmuxSession` -> `request` from `initialDispatch`,
  `current = { vars: { cwd: context.cwd, ...vars }, artifacts: [] }` (an existing `vars.cwd` wins), `tmuxSession` dropped; step records gain
  `kind` (from the snapshot step), `context` (best effort: the run's migrated current), `protocol` (outcomes from the
  snapshot edges), `artifactsOut: []`, and `report` from `outcome`/`varsOut`; `lastMessage` is written to
  `<artifactsDir>/<index>-<slug>.md` and registered when present. Migrated items are written back once.
Tests: existing store tests; migration of a v1 workflow and a v1 run fixture; already-migrated items untouched.

### 4. validate — agent D
Files: `shared/validate.ts` (new), `shared/validate.test.ts` (new).
```ts
export function validateWorkflow(input: WorkflowInput, agents: Agent[]): string[]   // problems, [] when valid
export function validateContextInput(input: ContextInput): string[]
```
Rules: name non-empty; step ids unique, names non-empty; kind in `agent|script`; agent in `agents`; model in that
agent's models; effort in that agent's efforts; agent step needs non-empty dispatch, script step non-empty script;
edges reference existing steps, ids unique; per step: at most one `always`, one `fallback`, one `error`; `always` only
when it is the step's only non-error edge; outcome labels non-empty and unique per step (case-insensitive);
initialStepId null or existing. Messages are human sentences naming the step. Pure, no imports beyond `shared/types`
and `shared/api`.
Tests: one test per rule, plus a valid workflow returns `[]`.

### 5. executor — agent E
Files: `server/executor.ts`, `server/executor.test.ts`.
- All methods take `runId`; session name `wf-<runId>`, window `step-<index>`; otherwise unchanged (escaping, remain-on-exit,
  run.sh shape, exit file).
Tests: existing tests adapted; `attachCommand(runId)`; `runStep` derives the window name.

### 6. engine — agent F
Files: `server/engine.ts`, `server/engine.test.ts`, `server/testing/fakes.ts`.
- Implements `RunService` per the tick comment in `server/interfaces.ts`; `run.request` and `current.vars.cwd` are the
  run-level inputs the prompt and env draw from; uses `validateWorkflow` on start;
  registers artifacts by scanning `artifactsDir` for names not yet in `current.artifacts`; slug = lower-case, non
  `[a-z0-9]` -> `-`, trimmed; `stepPrompt`, `artifact` with tail; errors carry a numeric `status`.
- Fakes updated to the new interfaces (add `FakeCatalog`, `MemoryStore.artifactsDir`, executor by runId).
Tests: start seeds `current` and rejects an invalid workflow with 409; the request reaches the prompt of a later
step; a script that writes a file into `WF_ARTIFACTS_DIR` gets it registered with producedBy; the message artifact is
written and named; a `cwd` var moves later steps; vars merge; pause/resume/cancel; step limit; restart recovery; script
step skips the allocator; a run that fails does not stop the pass.

### 7. api + index — agent G
Files: `server/api.ts`, `server/index.ts`, `server/api.test.ts`, `server/journeys.test.ts`.
- Routes exactly as `shared/api.ts`. Workflow and context bodies are shape-checked, then `validateWorkflow` /
  `validateContextInput` decide 400 with `{ error, problems }`. `GET /agents` from the catalog. Run summaries and the
  run page read `run.request` and `run.current.vars.cwd`. Artifact route returns
  `text/plain`. `createApi(deps: { store, allocator, catalog, runs })`. `index.ts` wires `createCatalog`.
- Journeys test rewritten against the new shapes: planner on opus/max -> implementer on codex/high; claude out of quota
  -> codex keeps a listed effort, drops the model; defaults -> no flags; unknown model/effort refused at save; a plan
  written to the artifacts dir is listed in the reviewer's prompt.
Tests: as above plus existing API tests adapted.

### 8. web — agent H
Files: everything under `web/`.
- `GET /agents` feeds the step panel: agent select, model select and effort select filtered by agent, each with a
  "default" option. Edge panel edits `rule` (kind select + label). Editor warnings come from `validateWorkflow`
  (delete `workflowWarnings`). Start form sends `request`. Run page: shows `run.request`, `current.vars` (cwd first), artifacts
  with producer and a viewer using the artifact route), history items show model/effort, report, message via the
  artifact route, and a "Prompt" toggle using the prompt route rendered by section.
Tests: `convert.test.ts` adapted to `rule`; a test for rule <-> label display; `format.test.ts` kept.

## Factories (exact export names)

```ts
// server/store.ts
export function createStore(dataDir: string): Store
// server/migrations.ts
export function migrateWorkflow(raw: unknown): Workflow
export function migrateRun(raw: unknown, artifactsDir: string): Promise<Run>
// server/allocator.ts (unchanged)
export function createAllocator(config: AppConfig, dataDir: string): AgentAllocator
// server/agents/catalog.ts
export function createCatalog(config: AppConfig): AgentCatalog
// server/agents/index.ts
export function createAgentRegistry(config: AppConfig): AgentRegistry
export function createScriptRunner(): ScriptRunner
// server/executor.ts
export function createExecutor(): Executor
// server/fsm.ts
export function createFsm(): Fsm
// server/engine.ts
export function createEngine(deps: {
  store: Store; allocator: AgentAllocator; catalog: AgentCatalog; agents: AgentRegistry;
  scripts: ScriptRunner; executor: Executor; fsm: Fsm; config: AppConfig;
}): RunService
// server/config.ts
export function loadConfig(path: string): AppConfig
// server/api.ts
export function createApi(deps: { store: Store; allocator: AgentAllocator; catalog: AgentCatalog; runs: RunService }): Router
// shared/validate.ts
export function validateWorkflow(input: WorkflowInput, agents: Agent[]): string[]
export function validateContextInput(input: ContextInput): string[]
```

IDs: `crypto.randomUUID()`. Timestamps: ISO strings. `dataDir` is `<repo>/data`.

## Integration (done by the coordinator after all owners report)

1. `npm run typecheck` clean.
2. `npm test` green, count >= 149.
3. Real run through the API: script step writes `plan.md` to `WF_ARTIFACTS_DIR` and sets `cwd` in VARS; codex step sees the
   request and the plan in its prompt and reports an outcome; closing script reads `WF_VAR_*`.

## Round 3: interactive claude steps

Goal: claude steps run the interactive CLI in the step's tmux window instead of `claude -p`, so they
get the interactive tool set (`Artifact`). Contracts in `server/interfaces.ts` are unchanged.

- `config.json`: `claude-step "{prompt_file}" "{last_message_file}" "{log_file}" {model_args}`. No repo path.
- `server/agents/claude.ts`: `withClaudeStepEnvironment()` runs the rendered template in a subshell that puts `<repo>/bin` on PATH and sets `CLAUDE_STEP_NODE`
  to the server's node. `readLastMessage` reads `last.md` first, then falls back to `extractClaudeResult`
  on the log (stream-json, or transcript lines with `isSidechain: true` skipped).
- `bin/claude-step`: writes `claude-settings.json` in the step dir with one Stop hook, removes inherited
  Claude Code session variables, runs `claude {model_args} --settings <file> "<prompt>"` in the foreground,
  appends the transcript to the log, and exits non-zero when no last message was written.
- `bin/claude-stop-hook.mjs`: writes `last_assistant_message` atomically to `last.md`, saves `transcript_path`,
  then sends `tmux send-keys -t $TMUX_PANE /exit Enter` from a detached process after 1 s
  (`CLAUDE_STEP_EXIT_DELAY_MS`).
- Notes: the cwd must be under a trusted folder (the trust dialog blocks the step otherwise).
  `AskUserQuestion` and permission prompts block the step until someone attaches.
- Tests: `server/agents/claude-step.test.ts` (hook and wrapper, stub tmux and claude), `server/agents/agents.test.ts`
  (command and fallback), `server/claude-step.journey.test.ts` (real tmux, stub claude).
- Acceptance: a real run with `--model haiku` and the prompt "Call ToolSearch with query 'select:Artifact'. Reply
  with exactly one line: FOUND or MISSING." leaves FOUND in the last-message file, exits 0 and closes the window.
- Out of scope: pausing on `needs_user_input`, repeated-issues loop guard.

## Round 4: run variables

Goal: a workflow declares the variables a run exposes, and any bindable step field can take its value
from one. "easy task - orbit" and "Simple task - orbit" become one workflow with a `planning_effort` variable.

- `shared/types.ts`: `VariableDef { name, type: string|agent|model|effort, default, description? }`,
  `Workflow.variables`, `Step.bindings` (`agent`, `model`, `effort`, `dispatch`, `script` -> variable name),
  `Run.variables` (the values the run started with).
- `shared/variables.ts` (pure): `resolveStep`, `runVariables`, `variableValueProblem`, `variableOptions`,
  `bindableFields`, `BINDING_TYPES`. One strategy per variable type checks values and lists choices.
- `shared/validate.ts`: variable rules, binding rules, and step rules on the step resolved with the
  defaults (or the given values). `validateStep` checks one resolved step for the engine.
- `server/engine.ts`: `start` checks the values (400 with problems), records them and seeds them into
  `current.vars`. `dispatch` resolves the step with `current.vars` and fails the run when the result is invalid.
- `server/api.ts`: shape checks for `variables` and `bindings`; `POST /runs` passes `variables` to `runs.start`.
- `server/migrations.ts`: workflows without `variables` get `[]`, runs get `{}`; written back once.
- Web: `VariablesPanel` (shown when nothing is selected), binding options in `StepPanel`, `$name` badges,
  variable controls in `StartRunForm`, "Started with" on the run page. `web/src/flow/bindings.ts` holds the editing rules.
- Tests: `shared/variables.test.ts`, `web/src/flow/bindings.test.ts`, additions to the validate, engine, api,
  migrations and convert tests, and three journeys in `server/journeys.test.ts`.
- Out of scope: variables without a default, number and boolean types, `{{var}}` inside dispatch text,
  changing a run's variables after start.
