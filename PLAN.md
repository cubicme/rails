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
- All methods take `runId`; session name `wf-<runId>`, window `<index>-<slug(step name)>` (like `1-planning`, matching the message artifact); otherwise unchanged (escaping, remain-on-exit,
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

## Round 5: drivers, and runs that ask

Goal: a step can end its turn by asking for something instead of reporting an outcome. The run
waits with no process alive. The answer re-dispatches the same step, resuming the agent's session
when the agent can, and that continuation reports as usual or asks again. One inbox page lists
every open request across runs. Separately, every agent exposes drivers: `batch` (the CLI run to
completion: `claude -p`, `codex exec`) and `interactive` (the CLI in the step's tmux pane; claude
only, for steps that need the Artifact tool). A step picks a driver the way it picks a model.

### Decisions

- Asking happens only at a step boundary. There is no mid-step channel. Under the interactive driver
  a PreToolUse hook denies `AskUserQuestion` with a reason that points at `ASK`, so a step never hangs
  on a question nobody sees.
- The answer always goes back to the step that asked, as a continuation step. That step decides the
  outcome afterwards. No human-driven transitions in this round (that is the later `human` step kind).
- A continuation resumes the agent's session when the adapter captured a resume token, the driver has
  a resume template, and the run's cwd is still the asking step's cwd. Otherwise it starts fresh with
  the answer and the asking step's message in the prompt. Both paths must work; resume is an optimization.
- A continuation is pinned to the asking step's agent, driver, model and effort. No allocation, because
  a fallback agent cannot resume another agent's session. Usage is still recorded.
- One open request per run, enforced by the engine (the FSM is linear), not by the schema.
- Requests live on the run (`run.requests`). The inbox endpoint aggregates across runs. No second collection.
- Declining a request fails the run. No timeouts in this round.
- `to` is on the request from day one, default `user`; the inbox is the only responder. The door for
  external responders is `POST /requests/:id/answer` plus the optional `onRequest` command in config.json,
  which is also how notifications get out.
- Default driver is `batch`. Interactive is opt-in per step.
- `driver` is a literal step field in this round. Binding it to a run variable (a `driver` variable type)
  is out of scope.

### Contracts

| Area | Before | After |
|---|---|---|
| Driver | implied by the agent's one `command` | `Driver = 'batch' \| 'interactive'`; `Agent.drivers: Driver[]`, `Agent.defaultDriver`; `Step.driver?` validated like `model`; `ModelSettings.driver?` |
| Config | `agents.<id>.command` | `agents.<id>.drivers.<driver> = { command, resume? }` (resume templates get `{session}`), `agents.<id>.defaultDriver`; optional top-level `onRequest` (bash, fire and forget) |
| Report | `{ outcome?, vars }` | `+ ask?: Ask { title, options: string[], to: string }`; new `ASK:` line; when `ask` is present `outcome` is ignored, `vars` still apply |
| Request | none | `Request { id, runId, stepIndex, stepName, to, title, options, status: 'open' \| 'answered' \| 'cancelled', createdAt, answer? }`; `Answer { option?, text, by, at }` |
| Run | running/paused/done/failed/cancelled | `+ 'waiting'`; `run.requests: Request[]`; `run.pendingAnswer: string \| null` (request id the next dispatch continues) |
| StepRecord | as in round 4 | `+ driver?`, `session?` (opaque resume token), `asked?` (request id this step raised), `continues?: { request: string; resumed: boolean }` |
| Adapter | `command`, `readLastMessage` | `+ resumeCommand(inv, settings, session): string \| undefined` (undefined when the driver has no resume template); `+ readSession(inv): Promise<string \| undefined>` |
| Prompt | sections as today | `+ { kind: 'answer'; request: Request; answer: Answer; askedAt: { stepIndex, messageArtifact } }`; a resumed continuation gets `answer` + `protocol` only, a fresh one gets every section plus `answer` after `previous` |
| Script env | as today | continuation adds `WF_ANSWER`, `WF_ANSWER_OPTION`, `WF_REQUEST_TITLE`, `WF_REQUEST_JSON` |
| API | as today | `GET /requests?status=open\|answered\|all -> RequestSummary[]`; `POST /requests/:id/answer { option?, text } -> Run`; `POST /requests/:id/decline -> Run`; `RunSummary.openRequest?: { id, title }` |

```ts
export interface RequestSummary {
  request: Request;
  workflowName: string;
  contextName: string;
  runStatus: RunStatus;
  /** The asking step's final message, when written. */
  messageArtifact?: string;
}
```

### The ASK line

Same place and rules as `OUTCOME` and `VARS`: at the end of the message, plain text, last one wins.
Two forms. `ASK: <one-line question>` asks for free text. `ASK: {"title": "<question>", "options": ["works", "broken"], "to": "user"}`
offers choices (`options` optional, unique, non-empty; `to` optional, default `user`). Invalid JSON after
`ASK:` is taken as a plain title. Blank means absent. The step's final message is the body: the inbox
shows it next to the title, so the step writes what to check above the lines.

Protocol text added to `# How to finish`:

> - ASK (optional): when you cannot finish without something from the user, such as a test on a
>   device, a decision or a review, end with ASK instead of OUTCOME. The run waits until the user
>   answers in the inbox; then you continue in this same session with the answer and finish as usual,
>   or ask again. Describe what to check in your message above these lines. Write `ASK: <one-line question>`
>   for a free-text answer, or `ASK: {"title": "<question>", "options": ["works", "broken"]}` to offer choices.
>   Never ask through your harness's own question tool: nobody is watching the terminal.

### Modules, owners, tests

Same ownership rules as round 1.

#### 1. config + catalog + agents + bin — agent A
Files: `server/config.ts`, `server/agents/{catalog,index,claude,codex}.ts`, `bin/claude-stop-hook.mjs`, `config.json`,
tests `server/config.test.ts`, `server/agents/*.test.ts`.
- `loadConfig`: `drivers` is a non-empty object keyed by known drivers, each `{ command: string, resume?: string }`;
  `defaultDriver` names one of them; the old `command` key is rejected with a message that names `drivers`;
  `onRequest` optional string.
- Catalog: `Agent.drivers` in the order batch, interactive; `settingsFor` adds `driver`: the step's when the serving
  agent lists it, otherwise that agent's default (same travel rule as effort).
- Registry: `command` picks the driver's `command` template; `resumeCommand` renders the driver's `resume` template
  with `{session}`, undefined when there is none. A session token must match `^[A-Za-z0-9_-]+$` or it is not used.
- claude adapter: both drivers wrapped in `withClaudeStepEnvironment`. `readSession`: `<stepDir>/session` written by
  the Stop hook (interactive), else the `session_id` of the `init` or `result` event in a stream-json log (batch).
- codex adapter: `readSession`: `thread_id` of the `thread.started` event when the template runs with `--json`;
  undefined otherwise.
- `bin/claude-stop-hook.mjs`: `--session-file`, written from the hook payload's `session_id`. `--write-settings` also
  installs a PreToolUse hook (matcher `AskUserQuestion`) that runs this script with `--deny-ask`, which answers
  `permissionDecision: deny` with a reason telling the model to end its turn with an `ASK:` line.
- `config.json`: claude `batch` = the round-1 `-p --output-format stream-json --verbose` template, resume = same with
  `--resume "{session}"`; claude `interactive` = the `claude-step` template, resume = same plus `--resume "{session}"`;
  `defaultDriver: "batch"`. codex `batch` adds `--json`; its resume template uses `codex exec resume` and must be
  verified against the installed codex (see integration); drop it if unsupported.
Tests: config rejects `command`, a missing `defaultDriver`, an unknown driver key; catalog `settingsFor` driver travel;
registry picks the right template per driver, `resumeCommand` undefined without a template, refuses an unsafe token;
claude `readSession` from the session file and from a stream-json log; codex `readSession` from `--json`;
the Stop hook writes the session file; the settings file carries both hooks; `--deny-ask` prints a deny decision.

#### 2. fsm — agent B
Files: `server/fsm.ts`, `server/fsm.test.ts`.
- `KEYWORD_LINE` gains `ASK`. `parseReport` sets `report.ask` per the rules above.
- `composePrompt` takes `answer?: { request, answer, askedAt }` and `resumed: boolean`: resumed -> `[answer, protocol]`;
  otherwise the usual sections with `answer` after `previous`.
- `renderPrompt`: `# Answer` names the asking step and its message artifact, the title, the options, the chosen option and
  the text, and says to continue from there. `# How to finish` gains the ASK paragraph above.
- `transition` is unchanged; the engine does not call it when `report.ask` is set.
Tests: ASK plain and JSON forms, last wins, invalid JSON as title, blank absent, options de-duplicated, ASK next to
OUTCOME keeps both in the report; the answer section in both prompt shapes; the protocol text mentions ASK and the inbox.

#### 3. store + migrations — agent C
Files: `server/store.ts`, `server/migrations.ts`, their tests.
- Run migration: `requests` defaults to `[]`, `pendingAnswer` to `null`. Step records keep `driver` absent when unknown.
Tests: a round-4 run fixture migrates; already-migrated untouched.

#### 4. validate — agent D
Files: `shared/validate.ts`, `shared/validate.test.ts`.
- `step.driver`: blank rejected, must be in the preferred agent's `drivers`, same wording as the model rule. `resolveStep`
  leaves `driver` alone, so the resolved-step check sees the literal value.
Tests: one per rule.

#### 5. executor — agent E
No change.

#### 6. engine — agent F
Files: `server/engine.ts`, `server/engine.test.ts`, `server/testing/fakes.ts`.
- `finishStep`: parse, apply vars and artifacts as today, `rec.session = adapter.readSession(inv)` for agent steps.
  When `exitCode === 0` and `report.ask`: refuse if the run already has an open request (fail the run), else create the
  request (`status: 'open'`, `to`), push it, `rec.asked = id`, `run.status = 'waiting'`, `pendingStepId = null`, no
  transition, then fire `onRequest` detached with `WF_RUN_ID`, `WF_REQUEST_ID`, `WF_REQUEST_TITLE`, `WF_STEP_NAME`,
  `WF_WORKFLOW_NAME`; a failing hook is logged, never fails the run. Otherwise transition as today.
- `answer(requestId, { option?, text })`: finds the run (scan), `withLock`: request open and run waiting, else 409;
  with options the option must be one of them (case-insensitive, stored canonical), without options the text must be
  non-blank; sets `answer { by: 'user', at }`, `status: 'answered'`, `run.status = 'running'`,
  `pendingStepId = history[request.stepIndex].stepId`, `pendingAnswer = requestId`.
- `decline(requestId)`: request `cancelled`, run failed with `request declined: <title>`.
- `dispatch` with `pendingAnswer`: the asking record pins agent, driver, model, effort (reason `continues step <i>`),
  no `allocate`, `recordUsage` still; `resume = session && cwd === asking cwd ? adapter.resumeCommand(...) : undefined`;
  prompt per the fsm; env gains the `WF_ANSWER*` keys; `rec.continues = { request, resumed }`; `pendingAnswer = null`.
  Script continuations re-run the script with the extra env.
- `cancel` cancels the open request. `pause` and `resume` answer 409 on a waiting run ("answer the open request").
  `tickAll` skips waiting runs. Continuations count toward `maxStepsPerRun`.
- `requests(status)`: `RequestSummary[]` across runs, newest first.
Tests: ask -> waiting with the request on the run and no transition; vars from the asking report applied; second ask while
one is open fails the run; answer validates option/text; answer -> continuation pinned to the asking agent, resumed when
the fake adapter returns a token, fresh when it returns none or the cwd moved; the resumed prompt has only answer + protocol;
script continuation env; decline fails the run; cancel closes the request; pause/resume 409 while waiting; `onRequest` env.

#### 7. api + index — agent G
Files: `server/api.ts`, `server/index.ts`, `server/api.test.ts`, `server/journeys.test.ts`.
- Routes per the contract. `answer` body shape-checked (`option` string or absent, `text` string). `RunSummary.openRequest`.
- Journey: implementer asks with options -> `GET /requests?status=open` lists it with workflow and context names -> answer
  `broken` with text -> the continuation's `run.sh` carries `--resume <token>` (stub claude that prints a session id) -> the
  continuation reports `OUTCOME: done` -> next step. Second journey: codex step asks, no resume template, fresh continuation
  prompt carries the answer and the previous message.

#### 8. web — agent H
Files: everything under `web/`.
- Nav gains `Inbox` with an open count (poll `GET /requests?status=open`). `/inbox`: open requests newest first; each shows
  workflow, context, step, title, age, a link to the run, the asking step's message (artifact route, collapsible), option
  buttons or a text area, Answer and Decline. Answered requests below, collapsed.
- Run page: a "Waiting for you" banner with the same form while the run waits; history items show `asked: <title>` and
  `continues <title> (resumed | fresh)`; `StatusBadge` knows `waiting`.
- Step panel: driver select (default option) filtered by agent, next to model and effort. No "Extract to variable" for it.
Tests: `convert.test.ts` carries `driver`; a test for the option/text validation in the answer form.

### Integration

1. `npm run typecheck` clean, `npm test` green.
2. Real run, claude batch: a one-step workflow whose dispatch says "ask the user which of the words alpha and beta to
   print, offering both as options, then print the chosen word and report OUTCOME: done". The run waits, the inbox lists
   it, answering `beta` dispatches a continuation whose `run.sh` has `--resume`, the step prints beta, the run is done.
3. Same with `driver: interactive`: `AskUserQuestion` is denied and the step uses ASK.
4. Verify `claude -p --resume <id>` takes the prompt on stdin the way the batch template feeds it; if not, pass it as
   an argument in the resume template.
5. Codex: run `codex exec resume --help` on the installed version. If `exec resume` cannot take a thread id and a prompt
   on stdin, remove the codex resume template; the fresh continuation path must still pass step 2's workflow on codex.
6. A run cancelled while waiting shows the request as cancelled in the inbox.

Out of scope: the `human` step kind and human-driven transitions, timeouts, external responders beyond `onRequest`,
a codex interactive driver, binary artifacts in the inbox, mid-step asking, a `driver` variable type.

### Verified (2026-10-21, claude 2.1.306, codex-cli 0.163.0)

- Integration 4: `claude -p --output-format stream-json --verbose --resume <id> < prompt.md` takes the prompt on
  stdin and keeps the session id, so the batch resume template feeds the prompt like the batch command.
- Integration 5: `codex exec resume [SESSION_ID] -` takes the thread id and the prompt on stdin, with `--json`
  and `-o`. The codex resume template stays.
- Real runs on the API (port override), one-step "alpha or beta" workflow, answer `beta` in the inbox:
  claude batch, claude interactive and codex each waited, were listed with workflow and context names,
  continued with `--resume "<id>"` (codex: `exec resume "<thread id>"`), printed beta and finished `done`.
  Codex with its resume template removed continued fresh (`resumed: false`, full prompt with `# Previous step`
  and `# Answer`) and finished `done`.
- Integration 3: an interactive step told to call `AskUserQuestion` got the PreToolUse denial and ended its
  turn with an `ASK:` line instead.
- Integration 6: a run cancelled while waiting lists its request as `cancelled` under `GET /requests?status=all`.

Decisions beyond the design:
- `onRequest` runs after the run is saved, so a hook that calls `GET /requests` sees the request. Tests replace it
  through `EngineDeps.notify`.
- A pause requested while a step asks survives the wait: the answered run pauses before its continuation.
- Decline and cancel set the request to `cancelled`. `GET /requests?status=all` lists cancelled requests too.
- An unsafe session token is dropped when the resume command is built, so that continuation starts fresh.
- The request rules are `server/requests.ts`, the continuation strategy is `server/continuation.ts`, and
  `onRequest` runs through `server/hooks.ts`. Both claude drivers unset a parent Claude Code session's variables.

## Round 6: run names, and system steps

Goal: every run gets a short name that says what it is for. The runs list, the run page, the inbox and
the notification hook show `AJNOW-1827 Don't show .md file for text submissions` instead of
`Simple task - orbit v7`. The name comes from the request at start and gets better as the run learns
more. A request can be a bare ticket link, a one-line brief or a long plan.

The model that names a run is not a hidden helper. It is a **system step**: a step the system owns, set
up like a workflow step (agent, driver, model, effort, dispatch text), run like a workflow step (same
adapters, allocator, tmux session, log and prompt files), and recorded on the run as a **job**. The job
is the identity that changed the name. Later system work (cost estimates, summaries) uses the same shape.

### What the stored requests look like (data/runs, 2026-10-22)

| Shape | Example | Name we want |
|---|---|---|
| Bare ticket link | `https://ajdigital.atlassian.net/browse/AJNOW-1827` | `AJNOW-1827 Don't show .md file for text submissions` |
| Ticket plus filler | `let's fix this. if it's not already https://.../AJNOW-1700` | `AJNOW-1700 <ticket summary>` |
| Ticket plus brief | `https://.../AJNOW-1814 PO decision to remove it and not show the location there. so remove ...` | `AJNOW-1814 Remove the location from content cards` |
| Key inline | `AJNOW-1719: remove polling from the reporter app. Start after PR #1535 merges ...` (2.4k chars) | `AJNOW-1719 Remove polling from the reporter app` |
| Brief | `minor ui tweaks: - in the tables, hovering over an item should have feedback ...` | `Table row hover feedback and trackpad panning` |
| Plan | `Implement "Round 5: drivers, and runs that ask" from the design below. Baseline: ...` (15k chars) | `Round 5: drivers and runs that ask` |
| Empty | `` (pause-test) | the workflow name |

### What was measured (2026-10-22, claude 2.1.306, codex-cli 0.163.0, twg installed)

- `twg jira workitem get AJNOW-1827 --output json` answers in 1 s from a background process, no login step.
  The summary is `Reporter App - Don't show .md file for text submissions`.
- `claude -p` runs with permission mode `default`, even though the user's settings say `auto`. In `-p` nobody can
  approve, so `Bash` answers "This command requires approval" and the model gives up. With
  `--allowedTools 'Bash(twg *)'` on the command, haiku read the ticket and answered
  `AJNOW-1827 Reporter App hide .md file for text submissions` in 7 s.
- `codex exec` blocks the network in its sandbox. With `-c sandbox_workspace_write.network_access=true` twg ran,
  but luna still answered with the key alone in the test. Not reliable.
- Naming the "minor ui tweaks" brief from the text alone: haiku 3 s, "Table row hover feedback and trackpad panning
  for React Flow"; luna (`gpt-6-luna`) 7 s, "Improve Table Hover and Trackpad Panning". Both fine.

Conclusion: the server reads the ticket itself (1 s, works for every agent) and puts it in the prompt. The
system step then only writes the name. Tool flags on the command are not needed for that. A step may still
get them later through its own permissions field; that is a separate round.

### Decisions

- **Four setters of the name.** A stronger one always wins. A weaker one never overwrites it:
  `user` (typed in the start form, or changed on the run page) > `step` (a workflow step set it) >
  `job` (a system step set it) > `rule` (computed from the request at start, no model).
  The same kind may replace itself, so a later step may rename. The run stores `title` and `titleSetBy`,
  which names the setter: the step index, the job index, or the user.
- **Ticket lookup.** When the request holds a ticket key, the server runs the lookup command from settings
  (default: twg) with a short timeout before the run is saved. The result is stored as `run.ticket`. The rule
  uses it, the prompts show it, and every step sees it. So a bare link is well named in about one second.
- **The rule** runs in `start`, with no model. A run always has a name and the API never waits on a model.
  It is shared code so the start form can preview it.
- **System steps and jobs.** `settings.system.name` is a `SystemStep`: enabled, agent, driver, model, effort,
  dispatch text, timeout. When a run starts with a `rule` name and the step is enabled, the engine dispatches a
  **job** for it: allocation through the allocator (fallback and usage count like a step), the agent's adapter
  builds the command, the executor runs it in the run's tmux session as window `job-0-name`, files live in
  `<runDir>/jobs/0/`. The tick finishes it like a step: it reads the last message, and the engine applies the
  job's result by kind. For `name` the first non-empty line becomes the name when `job` still outranks the
  current setter. A job past its deadline is killed and marked failed. A failed job never fails the run.
  A job runs beside the run's steps and may finish after the run is done. Cancel kills it with the session.
- **Settings.** `data/settings.json`, edited on a new Settings page, holds the system steps and the ticket
  lookup. The page shows each system step with the same controls as a workflow step (agent, driver, model,
  effort, dispatch) plus enabled and timeout, a "Reset to default" for the dispatch, and a "Try it" box that
  runs the lookup, the rule, and the system step on a pasted request and shows the result and the time.
  Models not in the catalog (haiku) must be added to config.json first.
- **Workflow steps name the run** through the reserved variable `title` in `VARS:`. The engine lifts it out of
  the vars. It is never kept in `current.vars`, never becomes `WF_VAR_TITLE`, never listed under `# Variables`.
  `title` is an output of a step; `cwd` is an input to later steps. A workflow cannot declare a variable named
  `title`, like `cwd`.
- Every agent step and job sees the run's name and the ticket in its `# Request` section. When the setter is
  `rule` the prompt says the name is a placeholder and asks the step to set a better one when it knows more.
- A name is one line, at most 80 characters, no quotes around it, no trailing period. Longer text is cut at a
  word boundary with `…`. Every setter goes through the same normalizer. A blank result is refused (400 for the
  user, ignored for a job and a step).
- **tmux.** The session name stays `wf-<run id>`: the executor finds the session by that name, and tmux turns `.`
  and `:` in a name into other characters and gets targets wrong when a name holds them. Instead the executor sets the
  session option `@run_title` and a `status-left` that shows it, so an attached user sees the name in the status bar
  and `tmux ls -F '#{session_name} #{@run_title}'` lists it. The engine refreshes it whenever the name changes.
  Verified on tmux 3.7b. Old runs get a `rule` name at read time, no lookup, no job.
- Out of scope: running a job again by hand, a name history, per-workflow dispatch texts, a `title` type for run
  variables, tool permissions on steps, other job kinds (the shape is ready for them).

### Contracts

| Area | Before | After |
|---|---|---|
| Run | no title | `+ title`, `+ titleSetBy: TitleSetter`, `+ ticket?: TicketInfo`, `+ jobs: JobRecord[]` |
| Job | none | `JobRecord` (a StepRecord for system work), `JobKind = 'name'` |
| System step | none | `SystemStep` in `Settings.system[kind]`; validated like a workflow step against the catalog |
| Settings | none | `Settings { system, ticket }` in `data/settings.json`; `GET /settings`, `PUT /settings`, `POST /settings/try` |
| Reserved vars | `{ cwd }` | `{ cwd, title }`; `title` is write-only: lifted from a report's vars, never stored in `current.vars` |
| Prompt | `{ kind: 'request'; text }` | `{ kind: 'request'; text; title; titleSetBy; ticket? }`; `PromptInput` gains the same |
| Protocol text | `cwd` paragraph | `+ title` paragraph (workflow steps only) |
| Executor | as today | `+ killWindow(runId, window)`; `+ setTitle(runId, title)`; `RunStepOptions.window?` (explicit window name, else derived) |
| Fsm | as today | `+ composeJobPrompt(input): Prompt`, `+ parseJobResult(kind, output): JobResult` |
| TicketLookup | none | `TicketLookup.get(key, settings)` in `server/interfaces.ts`; `EngineDeps.tickets?` |
| SettingsStore | none | `SettingsStore { get, put }`; `EngineDeps.settings` |
| RunService | as today | `+ rename(runId, title)`; `start` takes `title?`; the tick also drives jobs |
| API | as today | `StartRunInput.title?`; `PATCH /runs/:id { title }`; `GET /runs/:id/jobs/:index/log`, `/prompt`; `RunSummary.title`, `.titleSetBy`; `RequestSummary.runTitle` |
| onRequest env | 5 keys | `+ WF_RUN_TITLE` |
| Migration | round-5 run | missing `title` -> rule, `titleSetBy: { kind: 'rule' }`, `jobs: []`, after `variables` |

```ts
// shared/types.ts
export const RESERVED_VARS = { cwd: 'cwd', title: 'title' } as const;

/** Who set the run's name. rule < job < step < user. */
export type TitleSetter =
  | { kind: 'rule' }
  | { kind: 'job'; index: number }     // run.jobs[index]
  | { kind: 'step'; index: number }    // run.history[index]
  | { kind: 'user' };
export type TitleSetterKind = TitleSetter['kind'];

/** What the ticket lookup found for the key in the request. */
export interface TicketInfo { key: string; summary: string; url?: string; status?: string }

export type JobKind = 'name';

/** A step the system owns. A workflow Step without id, name and position, plus a switch and a deadline. */
export interface SystemStep {
  enabled: boolean;
  agent: AgentId;
  driver?: Driver;
  model?: string;
  effort?: Effort;
  /** Rendered as the job's `# Task`. Placeholders: none; the request, name and ticket come as prompt sections. */
  dispatch: string;
  timeoutMs: number;
}

/** System work done for a run, recorded like a StepRecord. Window `job-<index>-<kind>`, dir <runDir>/jobs/<index>. */
export interface JobRecord {
  index: number;
  kind: JobKind;
  preferredAgent: AgentId;
  agent: AgentId;
  allocationReason: string;
  driver?: Driver;
  model?: string;
  effort?: Effort;
  prompt: Prompt;
  startedAt: string;
  /** startedAt + the system step's timeoutMs. The tick kills and fails the job after it. */
  deadline: string;
  finishedAt?: string;
  exitCode?: number;
  status: StepStatus;
  /** The last message, trimmed to 2000 characters. */
  output?: string;
  /** What the engine did with the output, in words: "named the run", "answer blank", "a step had already named the run". */
  applied?: string;
  error?: string;
}

export interface Settings {
  system: Record<JobKind, SystemStep>;
  ticket: {
    /** Bash template with {key}. Empty disables lookup. stdout must be JSON; see the lookup section. */
    command: string;
    timeoutMs: number;
  };
}

export interface Run {
  // ...after `variables`:
  title: string;
  titleSetBy: TitleSetter;
  ticket?: TicketInfo;
  // ...after `history`:
  jobs: JobRecord[];
}
// PromptSection: { kind: 'request'; text: string; title: string; titleSetBy: TitleSetter; ticket?: TicketInfo }

// shared/title.ts  (pure; imports only shared/types)
export const TITLE_MAX_LENGTH = 80;
export const DEFAULT_NAME_DISPATCH: string;
export const DEFAULT_SETTINGS: Settings;   // name: enabled, claude, batch, model '', effort '', default dispatch, 60000; ticket: twg, 15000
export function normalizeTitle(raw: string): string | undefined;
export function ticketKey(request: string): string | undefined;
/** Never blank. With a ticket: `<key> <summary>`. Else the rule over the request. Else `fallback`. */
export function ruleTitle(request: string, ticket: TicketInfo | undefined, fallback: string): string;
export function setterOutranks(candidate: TitleSetterKind, current: TitleSetterKind): boolean;   // equal kinds: true
export function describeSetter(setter: TitleSetter, run: Pick<Run, 'history' | 'jobs'>): string;  // "step 2 Setup", "job 0 name (claude, haiku)", "you", ""

// shared/validate.ts
export function validateSystemStep(step: SystemStep, agents: Agent[], label: string): string[];
export function validateSettings(input: Settings, agents: Agent[]): string[];

// shared/api.ts
export interface StartRunInput { /* ... */ title?: string; }   // non-blank: run.title with setter user; no name job
export interface RenameRunInput { title: string; }
export interface RunSummary { /* after contextName */ title: string; titleSetBy: TitleSetter; }
export interface RequestSummary { /* after contextName */ runTitle: string; }
export interface TrySettingsInput { request: string; workflowName?: string; contextName?: string }
export interface TrySettingsResult {
  ticket?: TicketInfo; rule: string;
  /** The name job's outcome: its output and what the rule would apply, or the error. */
  job?: { agent: AgentId; model?: string; output?: string; title?: string; error?: string; ms: number };
}
//   PATCH  /runs/:id                   RenameRunInput    -> Run             (400 blank; 404)
//   GET    /runs/:id/jobs/:index/log?tail=<bytes>        -> StepLog
//   GET    /runs/:id/jobs/:index/prompt                  -> PromptText
//   GET    /settings                                     -> Settings
//   PUT    /settings                   Settings          -> Settings        (400 with problems)
//   POST   /settings/try               TrySettingsInput  -> TrySettingsResult   (runs lookup, rule and the name job
//                                                                               once, synchronously, in data/tmp/try-<id>/)

// server/interfaces.ts
export interface TicketLookup {
  /** Runs settings.ticket.command for `key`. undefined when disabled, unknown, failed, timed out or unparsable. Never throws. */
  get(key: string, settings: Settings): Promise<TicketInfo | undefined>;
}
export interface SettingsStore { get(): Promise<Settings>; put(s: Settings): Promise<Settings> }
export interface JobPromptInput {
  kind: JobKind;
  step: SystemStep;
  project: { text: string; cwd: string };
  request: string;
  title: string; titleSetBy: TitleSetter; ticket?: TicketInfo;
}
export type JobResult = { kind: 'name'; title?: string };
export interface Fsm {
  /** Sections: project, request, task (the system step's dispatch), and the answer format for the kind. No protocol. */
  composeJobPrompt(input: JobPromptInput): Prompt;
  /** name: normalizeTitle of the first non-empty line, ignoring markdown decoration. */
  parseJobResult(kind: JobKind, output: string): JobResult;
}
export interface Executor {
  /** Kills one window of the run's session. Idempotent. */
  killWindow(runId: string, window: string): Promise<void>;
  /** Shows the run's name in the session's status bar (`@run_title` option + status-left). No-op when the session is not alive. */
  setTitle(runId: string, title: string): Promise<void>;
}
export interface RunStepOptions { /* ... */ window?: string; }
export interface StartRunOptions { /* ... */ title?: string; }
export interface RunService {
  /** Sets the name with setter user. 400 when blank after normalizing; 404 unknown. Any status. */
  rename(runId: string, title: string): Promise<Run>;
  /** Runs the name job once for a pasted request and returns what it would do. Used by POST /settings/try. */
  trySettings(input: TrySettingsInput): Promise<TrySettingsResult>;
}
export interface EngineDeps { /* ... */ settings: SettingsStore; tickets?: TicketLookup }

// server/tickets.ts
export function createTicketLookup(): TicketLookup;
// server/settings.ts
export function createSettingsStore(dataDir: string, agents: Agent[]): SettingsStore;
```

### The rule

`ruleTitle(request, ticket, fallback)`, pure, no model:

1. Strip per line: leading `#`, `-`, `*`, `>` and backticks; collapse whitespace.
2. Key: the first match of `\b[A-Z][A-Z0-9]{1,9}-\d+\b`, in a URL or bare (`ticketKey`).
3. Rest: the text without URLs (`https?://\S+`) and without the key, then its first sentence: up to `. `, `! `,
   `? `, a `:` followed by a line break or ` - `, or a line break. A sentence made only of filler words is
   dropped. Filler: `let's lets please do fix resolve this that the ticket task issue it one now can you could
   we and also` and punctuation.
4. With a ticket summary: `<key> <summary>`. Without: `<key> <rest>`, or `<rest>`, or `<key>`.
   Through `normalizeTitle`; blank -> `fallback`.

So a bare link with lookup becomes `AJNOW-1827 Reporter App - Don't show .md file for text submissions` with no
model. The brief becomes `minor ui tweaks` and the plan `Implement "Round 5: drivers, and runs that ask" from
the design below`; the name job improves those two.

### The ticket lookup

Default command: `twg jira workitem get {key} --output json --output-summary none`. The server runs it with
`bash -c`, `{key}` single-quote escaped, parses stdout as JSON, and reads `data.key`, `data.summary` (or
`data.fields.summary`), `data.url` and `data.status.name`. `data` may be an object, an array, or `{ items: [] }`;
the first item counts. Any other shape is "not found". The command is a template, so another tool can replace twg.

### The name job

Default dispatch (`DEFAULT_NAME_DISPATCH`):

> Name this run. Reply with exactly one line: a title of 3 to 8 words, no quotes, no trailing period. Keep the
> ticket key first when there is one. Do not run tools; answer from the text you were given.

Prompt sections, rendered by the fsm: `# Project context`, `# Request` (with `Run name:` and `Ticket:` lines),
`# Task` (the dispatch), `# How to answer` ("Your whole reply is the name. One line."). The request is cut to
6000 characters. The command comes from the agent's adapter with the job's driver, model and effort; claude is
wrapped in `withClaudeStepEnvironment` as for steps. No permission flags.

### Protocol text added to `# How to finish` (workflow steps)

> - `title` in VARS (optional): a short name for this whole run, 3 to 8 words, at most 80 characters, the
>   ticket key first when there is one, for example `{"title": "AJNOW-1827 Hide the .md file for text submissions"}`.
>   Set it when you learn what the run is about and the name shown under Request does not say it, such as
>   after reading the ticket. It names the run in the runs list and the inbox. It is not kept as a variable.

`# Request` renders, before the text: `Run name: <title>`, then `Ticket: <key> <summary> (<status>)` when known,
and when the setter is `rule`: `The name is a placeholder taken from the request; set the title variable once
you know better.`

### Modules, owners, tests

The coordinator writes the contracts (`shared/types.ts`, `shared/api.ts`, `server/interfaces.ts`) first.
Same ownership rules as round 1.

#### 1. shared title + validate — agent A
Files: `shared/title.ts` (new), `shared/title.test.ts` (new), `shared/validate.ts`, `shared/validate.test.ts`.
- `shared/title.ts` per the contracts and the rule.
- `validateSystemStep`: agent known; driver, model, effort in that agent's lists or absent; dispatch non-blank;
  `timeoutMs` integer >= 1000; `enabled` boolean. Messages name `label` ("The name step ..."). `validateSettings`
  checks every kind in `system`, `ticket.command` contains `{key}` when non-empty, `ticket.timeoutMs` >= 1000.
- `validateWorkflow`: a variable named `title` (ignoring case) is refused with the reserved-name message.
Tests: the seven table rows with and without a ticket; key in a URL and bare; filler-only sentence dropped; the cut at
each boundary; markdown stripped; the 80-char cut with `…`; blank -> fallback; `normalizeTitle` cases; `setterOutranks`
for every pair; `describeSetter` for each kind; each settings rule; the reserved `title` variable.

#### 2. tickets + settings store — agent B
Files: `server/tickets.ts` (new), `server/tickets.test.ts` (new), `server/settings.ts` (new), `server/settings.test.ts` (new).
- `createTicketLookup` per the lookup section; kills the process group at the timeout; never rejects; logs.
- `createSettingsStore`: `data/settings.json`; missing or unreadable -> `DEFAULT_SETTINGS`; a stored file missing a
  kind gets the default for it; `put` validates (throws with status 400 and problems) and writes atomically.
Tests: lookup with an `echo` of each JSON shape, bad JSON, non-zero exit, timeout, empty command; store defaults,
round trip, a partial file filled in, invalid refused.

#### 3. fsm — agent C
Files: `server/fsm.ts`, `server/fsm.test.ts`.
- `composePrompt` passes `title`, `titleSetBy`, `ticket` into the request section; `renderRequest` as above.
- `protocolText` gains the `title` paragraph after the `cwd` one.
- `composeJobPrompt` and `parseJobResult` per the contracts; `renderPrompt` learns a `{ kind: 'answer-format'; text }`
  section rendered as `# How to answer`.
- `applyReport` unchanged: it merges `title` into vars; the engine lifts it.
Tests: the request section shows the name and the ticket; the placeholder sentence only for `rule`; the protocol names
`title` and the limit; the job prompt has the four sections and no protocol; `parseJobResult` takes the first
non-empty line, strips `**`, quotes and a trailing period, blank -> no title.

#### 4. store + migrations — agent D
Files: `server/migrations.ts`, `server/migrations.test.ts`, `server/store.ts`, `server/store.test.ts`.
- `Store.jobDir(runId, index)`: `<runDir>/jobs/<index>`, created on demand.
- Run migration: missing `title` -> `ruleTitle(run.request, undefined, run.workflow.name)`, `titleSetBy: { kind: 'rule' }`
  after `variables`; missing `jobs` -> `[]` after `history`. A run that has them is untouched.
Tests: a round-5 fixture gains a name from its ticket link and `jobs: []`; already-migrated untouched.

#### 5. executor — agent E
Files: `server/executor.ts`, `server/executor.test.ts`.
- `RunStepOptions.window` overrides the derived name. `killWindow(runId, window)`: `tmux kill-window -t =<session>:<window>`,
  ignores a missing window or session.
- `setTitle(runId, title)`: `tmux set-option -t =<session> @run_title '<title>'`, then `status-left ' #[bold]#{@run_title}#[default] | '`
  and `status-left-length 100`, once per session for the two status options. Single-quote escaped. Resolves when the
  session is not alive.
Tests: the override is used; `killWindow` on a missing window resolves; `setTitle` renders the three commands and
escapes a quote in the name.

#### 6. engine — agent F
Files: `server/engine.ts`, `server/engine.test.ts`, `server/testing/fakes.ts`.
- `start`: `settings = deps.settings.get()`; `key = ticketKey(request)`; when `key` and `deps.tickets`:
  `run.ticket = await tickets.get(key, settings)`. `opts.title` non-blank -> `{ title, titleSetBy: { kind: 'user' } }`;
  else the rule with `{ kind: 'rule' }`. `jobs: []`. After the first save, when the setter is `rule` and
  `settings.system.name.enabled`: `dispatchJob(run, 'name', settings.system.name)` under the lock.
- `dispatchJob`: `allocate({ preferred, runId, stepId: 'job:name' })`, `catalog.settingsFor`, `recordUsage`,
  `ensureSession`, prompt from `fsm.composeJobPrompt`, written to `<jobDir>/prompt.md`, command from the adapter,
  `executor.runStep({ ..., window: 'job-<index>-<kind>', stepDir: jobDir })`, push the `JobRecord` with `deadline`.
- Tick: for every run with a running job (any run status but cancelled): exit file present or session dead -> finish
  the job: `output = adapter.readLastMessage`, `result = fsm.parseJobResult`; for `name`: when `result.title` and
  `setterOutranks('job', run.titleSetBy.kind)` -> set the name with `{ kind: 'job', index }` and `applied = 'named the run'`;
  else `applied` says why not. Past the deadline -> `executor.killWindow`, status failed, `error: 'timed out after <ms>'`.
  A failed job is logged; the run goes on.
- `finishStep`: after `fsm.applyReport`, if `RESERVED_VARS.title in current.vars`: delete it; when `normalizeTitle` gives a
  value and `setterOutranks('step', ...)`, set the name with `{ kind: 'step', index }`. `record.report.vars` keeps the key.
- `rename(runId, title)`: `withLock`; 400 when blank; setter `user`; any status.
- `cancel`: running jobs are marked failed (`cancelled`) with the session kill.
- `trySettings(input)`: lookup, rule, and when enabled one name job in `data/tmp/try-<id>/` through the same `dispatchJob`
  path but with a throwaway run object that is not stored; waits for it (bounded by the timeout); returns the result.
- `onRequest` env gains `WF_RUN_TITLE`.
- `executor.setTitle(run.id, run.title)` after `ensureSession` and after every change of the name (job, step, rename).
- Fakes: `FakeTicketLookup`, `MemorySettings`, and the fake executor learns `killWindow` and windows by name.
Tests: start gives the rule name; with a ticket hit `<key> <summary>` and `run.ticket`; a start title skips the job; disabled
skips the job; the job dispatches through the allocator with the system step's model and a `job-0-name` window; its
answer lands with `{ kind: 'job', index: 0 }` and `applied`; a job finishing after a step set `title` does not overwrite
it; a job past its deadline is killed and failed and the run is fine; a job finishes after the run is done; a step's `title`
is lifted out of vars and out of the next script's `WF_VAR_*`; a later step renames; a step cannot overwrite a user name;
rename validates; cancel fails the job; `WF_RUN_TITLE` reaches the hook; the placeholder sentence appears for `rule` only.

#### 7. api + index — agent G
Files: `server/api.ts`, `server/api.test.ts`, `server/index.ts`, `server/journeys.test.ts`.
- Routes per the contracts; job log and prompt routes mirror the step ones with `jobDir`; `toRunSummary` adds `title`,
  `titleSetBy`; `RequestSummary.runTitle`; `PUT /settings` turns the store's problems into 400.
- `index.ts` wires `createSettingsStore` and `createTicketLookup`.
Tests: PATCH happy, blank, unknown; settings round trip and 400; try with fakes; job log and prompt; summaries carry the
name; a journey: a ticket run starts as `<key> <summary>`, the worktree step reports `title`, the inbox lists the new name.

#### 8. web — agent H
Files: everything under `web/`.
- `api.ts`: `renameRun`, `getSettings`, `putSettings`, `trySettings`, `jobLog`, `jobPrompt`; `startRun` passes `title`.
- Runs list: Status, Run (the name as the link; workflow, version and context in a muted second line), Current step,
  Steps done, Started, Updated.
- Run page: `h1` is the name with a pencil button (Enter saves, Escape cancels); a muted hint from `describeSetter`
  ("named by job 0 name (claude, haiku)", "named by step 2 Setup", "renamed by you"); the ticket line under the request
  with a link when it has a URL; a "System" section under History listing jobs with kind, agent, model, status, duration,
  `applied`, output, and the same Prompt and Log toggles as a step.
- Start form: optional "Name" field after the request; placeholder = `ruleTitle(request, undefined, workflowName)`.
- Inbox cards: the run name first, then workflow and context.
- Settings page (nav "Settings"): one card per system step reusing the step panel's agent, driver, model and effort
  selects and the dispatch textarea, plus Enabled, Timeout and "Reset to default"; a Ticket lookup card; Save with the
  server's problems; a "Try it" box showing ticket, rule, and the job's output, name, agent, model and time.
Tests: the start form placeholder follows the request; rename submits; the settings form sends the edited values and
shows problems; `describeSetter` text in the hint.

### Factories (exact export names)

```ts
// shared/title.ts
export const TITLE_MAX_LENGTH = 80;
export const DEFAULT_NAME_DISPATCH: string;
export const DEFAULT_SETTINGS: Settings;
export function normalizeTitle(raw: string): string | undefined;
export function ticketKey(request: string): string | undefined;
export function ruleTitle(request: string, ticket: TicketInfo | undefined, fallback: string): string;
export function setterOutranks(candidate: TitleSetterKind, current: TitleSetterKind): boolean;
export function describeSetter(setter: TitleSetter, run: Pick<Run, 'history' | 'jobs'>): string;
// shared/validate.ts
export function validateSystemStep(step: SystemStep, agents: Agent[], label: string): string[];
export function validateSettings(input: Settings, agents: Agent[]): string[];
// server/tickets.ts
export function createTicketLookup(): TicketLookup;
// server/settings.ts
export function createSettingsStore(dataDir: string, agents: Agent[]): SettingsStore;
// server/testing/fakes.ts
export class FakeTicketLookup implements TicketLookup { constructor(tickets: Record<string, TicketInfo>); calls: string[] }
export class MemorySettings implements SettingsStore { constructor(initial?: Settings) }
```

### Integration

1. `npm run typecheck` clean, `npm test` green.
2. Add `haiku` to claude's models in config.json. On Settings pick claude, batch, haiku for the name step and save.
   "Try it" with the "minor ui tweaks" brief shows the rule name and the job's name within ten seconds. Switch the
   step to codex and `gpt-6-luna`; try again; both work.
3. Real run on the Orbit context with a bare ticket link: the run lists as `AJNOW-<n> <summary>` within a tick; the job
   runs in window `job-0-name` of the run's tmux session; the run page's System section shows it with
   "a step had already named the run" or "named the run"; the hint names the setter.
4. Rename on the run page; a later step's `title` does not change it; the inbox shows the renamed name.
5. Start a run with a name typed in the form: no job is dispatched.
6. Old runs in `data/runs` show rule names after restart and their files gain `title`, `titleSetBy` and `jobs`.
7. Remove twg from PATH, start a bare ticket run: named by the key within the lookup timeout; the job still runs.
8. Set the name step's timeout to 1000 ms with a slow model: the job is killed and failed; the run is unaffected.

## Round 7: the model broker

**Goal (repeat it at every wave):** one separate service, the **broker**, owns every provider, model,
harness and account. A step names a model, an effort and flags (personal, interactive). The broker
picks the harness and the account, checks what is left on each account, and hands rails a runner.
The broker shows the availability of every account (session, week, Fable week; whatever the provider
reports). The old agent, model, effort and driver selector goes away. Nothing else in rails learns
about accounts or usage.

Decisions taken with the user on 2026-11-02:

- The broker is a **separate process** in this repo (`broker/`, port 3002, `broker.json`, own tests).
  Rails and the web are clients over HTTP. Rails keeps thin per-harness-kind adapters that render the
  runner's command and read the logs.
- Branch from main. The unmerged `feat/token-usage-tracking` branch is ignored, but the runner contract
  must let an attempt **report its token usage** (`AttemptReport.tokens`, `HarnessAdapter.readTokenUsage`).
- A step picks **model + effort + flags**. The harness is hidden. The `agent` variable type goes away.
- Accounts: a **personal** step never runs on a work-only account. A **work** step prefers work accounts
  and falls back to a personal account when they are exhausted; the reason is recorded.
- Usage windows are **open-ended data**: the broker shows what each provider reports. Claude: the free
  OAuth usage endpoint (`/api/oauth/usage`) lists session, week and a scoped Fable week. Codex: one weekly
  window and per-model availability. No local dispatch counter and no local quota any more; the broker
  keeps every assignment and its report as history.
- All accounts that can run the model exhausted: the broker answers **none**; rails fails the step
  (error edge when there is one, else the run fails). No fallback model.
- Name: **broker**. "Ask the broker for a runner."

### Gaps found in the code (not in the request)

1. Today a fallback agent drops the step's model and keeps the effort only when listed. The broker replaces this
   with one clear rule: no runner for the model means the step fails.
2. Continuations and retries pin the agent so a session can be resumed. The runner must be pinnable:
   `RunnerRequest.pin` fixes harness and account; the broker still checks availability.
3. The usage probe in usage-dashboard sends a billed message and gets 429 when the account is out. The OAuth
   usage endpoint is free and lists every limit, Fable included. The broker uses that. Codex usage also lists
   `model_usage[model].available`, so a model can be unavailable while the account has room.
4. Keychain reads (`security find-generic-password`) can block on an unlock prompt. Every usage read runs
   under a timeout; a failed read makes the account "unknown", not "down".
5. `AgentId` is a closed union (`'claude' | 'codex'`) baked into shared/types, config validation, the store and the
   UI. Old runs (42 in data/runs) carry `agent` on every step record; they must stay readable.
6. Round 6 (settings, system steps) is planned, not built. System steps will ask the broker like any step; nothing
   in this round blocks that.
7. The repo is on GitLab, not GitHub: "draft PR" means a draft merge request made with `glab`.
8. `pi` is installed (1.2.0) with the openai-codex provider ready and the anthropic provider not logged in. Its
   `--mode json` output is not yet known, so the pi harness gets a config shape now and an adapter in a later round.
9. Security: usage responses carry the user's email and account id (codex); the broker never returns or logs a
   credential, an email or an account id, binds to 127.0.0.1 only, and refuses a `CODEX_USAGE_URL`-style override
   that points off the machine. Model ids keep the `MODEL_ID` character rule before they reach a command line.

### Rails contracts: before and after

| Area | Before | After |
|---|---|---|
| Vocabulary | `Effort`, `Driver` in shared/types | owned by `shared/broker.ts`; shared/types re-exports them |
| Step | `agent: AgentId`, `model?`, `effort?`, `driver?` | `model: string` (required for agent steps), `effort?`, `personal?: boolean`, `needs?: Capability[]`; no `agent`, no `driver` |
| Bindable fields | agent, model, effort, dispatch, script | model, effort, dispatch, script |
| VariableType | string, agent, model, effort | string, model, effort |
| StepRecord | `preferredAgent`, `agent`, `allocationReason`, `model`, `effort`, `driver` | `runner?: RunnerRecord` = Pick<Runner, assignmentId, harness, kind, account, model, harnessModel, effort, driver, reason>; absent for script steps |
| Validation | `validateWorkflow(input, agents: Agent[], values?)` | `validateWorkflow(input, catalog: Catalog, values?)`: the model exists; the effort is one the model has; every need is offered by a harness that runs the model; a personal step has an account that serves personal for the model's provider |
| Config | `agents`, `fallback`, `weeklyQuota` | `broker: { url: string }` (default `http://127.0.0.1:3002/broker`) |
| Server ports | `AgentCatalog`, `AgentAllocator`, `AgentRegistry`, `AgentAdapter` | `BrokerClient`, `HarnessAdapters`, `HarnessAdapter` (keyed by `HarnessKind`) |
| API | `GET /agents`, `GET /agents/usage` | removed; the web reads the broker through the Vite proxy `/broker` |
| Engine dispatch | allocate, settingsFor, adapter by agent, recordUsage | `requestRunner({ key: runId/index, model, effort, personal, needs, pin? })`; `none` fails the step; after the step: `report(assignmentId, { status, exitCode, failure, tokens, finishedAt })`, best effort |
| Continuation, retry | pin agent + settings from the record | `pin: { harness, account }` + model and effort from `record.runner`; a fresh runner is requested, so the templates are current |
| Migration (read time) | — | step `agent` → `model` when the step had none: claude → `opus`, codex → `gpt-6-astra` (keeps old claude steps off the scoped Fable week); `driver: interactive` → `needs: ['interactive']`; an `agent` variable → a `model` variable with the mapped default, and its bindings follow; record `agent` → `runner` with account claude → `claude-work`, codex → `chatgpt`, reason = old `allocationReason` |
| Web | `useAgents()`, `AgentUsageLine`, Agent and Driver selects | `BrokerPort` input port (`web/src/ports/broker.ts`), one HTTP adapter, `useCatalog()`, `useAvailability()`; Model select grouped by provider, Effort from the model, Personal and Interactive checkboxes; `AvailabilityPanel` with one bar per window per account; the run page shows harness, account and model per attempt |

New server interfaces (server/interfaces.ts):

```ts
export interface BrokerClient {
  /** Cached for 60 s; a failed read throws with the broker's error text. */
  catalog(): Promise<Catalog>;
  requestRunner(request: RunnerRequest): Promise<Assignment>;
  /** Never throws: a failed report is logged. */
  report(assignmentId: string, report: AttemptReport): Promise<void>;
}
export interface HarnessAdapter {
  kind: HarnessKind;
  /** Renders runner.command.run with the invocation, runner.modelArgs and runner.env; wraps it for the kind. */
  command(inv: AgentInvocation, runner: Runner): string;
  /** Undefined when the runner has no resume template or `session` is not /^[A-Za-z0-9_-]+$/. */
  resumeCommand(inv: AgentInvocation, runner: Runner, session: string): string | undefined;
  readSession(inv: AgentInvocation): Promise<string | undefined>;
  readLastMessage(inv: AgentInvocation): Promise<string | undefined>;
  readFailure?(inv: AgentInvocation): Promise<AgentFailure | undefined>;
  /** The attempt's token counts from the log, when the log has them. The token branch fills this in. */
  readTokenUsage?(inv: AgentInvocation): Promise<TokenUsage | undefined>;
}
export interface HarnessAdapters { get(kind: HarnessKind): HarnessAdapter }
```

### The broker

Layout (`broker/`):

```
broker/README.md
broker/index.ts                   composition root: broker.json -> modules -> HTTP on 127.0.0.1:3002
broker/config.ts                  loads and validates broker.json; every problem reported at once
broker/domain/catalog.ts          builds the Catalog from config; which harness runs which model with which needs
broker/domain/availability.ts     windows -> is this account exhausted for this model?
broker/domain/selection.ts        the policy: request + catalog + availability -> decision (pure)
broker/domain/events.ts           RunnerDecided | NoRunnerAvailable (what selection returns)
broker/application/ports.ts       BrokerService (input), UsageSource, AssignmentStore, Clock, Ids (output)
broker/application/broker.ts      BrokerService: validate, serialize, decide, attach command + env, store
broker/application/commands.ts    per HarnessKind: model and effort flags for {model_args} (pure)
broker/infra/usage/claudeOauth.ts GET api.anthropic.com/api/oauth/usage with the keychain token -> windows
broker/infra/usage/codex.ts       GET chatgpt.com/backend-api/wham/usage with ~/.codex/auth.json -> windows
broker/infra/usage/keychain.ts    `security find-generic-password -s <service> -w` under a timeout; service name
                                  for a CLAUDE_CONFIG_DIR login = "Claude Code-credentials-" + sha256(dir)[0:8]
broker/infra/usage/cache.ts       per-account TTL cache; one refresh in flight per account
broker/infra/assignments.ts       sqlite (node:sqlite) at data/broker/broker.sqlite; one table of assignments
broker/config.types.ts            the loaded shape of broker.json (coordinator)
broker/infra/http.ts              express router for the contract in shared/broker.ts
broker/testing/fakes.ts           FakeUsageReader, FakeUsageSource, MemoryAssignmentStore, FixedClock, SequenceIds
broker.json                       the catalog and the accounts (no secrets)
```

`broker.json` shape:

```json
{
  "port": 3002,
  "usageTtlMs": 300000,
  "usageTimeoutMs": 5000,
  "models": [
    { "id": "fable",  "provider": "anthropic", "label": "Fable" },
    { "id": "opus",   "provider": "anthropic", "label": "Opus" },
    { "id": "sonnet", "provider": "anthropic", "label": "Sonnet" },
    { "id": "gpt-6-astra", "provider": "openai", "label": "GPT-6 Astra" },
    { "id": "gpt-6-luna",  "provider": "openai", "label": "GPT-6 Luna" },
    { "id": "gpt-6.1-sol", "provider": "openai", "label": "GPT-6.1 Sol" },
    { "id": "gpt-5.6-sol", "provider": "openai", "label": "GPT-5.6 Sol" }
  ],
  "harnesses": {
    "claude": {
      "kind": "claude", "label": "Claude Code",
      "drivers": { "batch": { "command": "...", "resume": "..." }, "interactive": { "command": "...", "resume": "..." } },
      "defaultDriver": "batch",
      "capabilities": ["interactive", "resume"],
      "models": { "fable": { "id": "fable", "efforts": ["low", "medium", "high", "xhigh", "max"] }, "opus": { "..." : "..." } }
    },
    "codex": {
      "kind": "codex", "label": "Codex",
      "drivers": { "batch": { "command": "...", "resume": "..." } },
      "defaultDriver": "batch",
      "capabilities": ["resume"],
      "models": { "gpt-6-astra": { "id": "gpt-6-astra", "efforts": ["low", "medium", "high", "xhigh"] } }
    }
  },
  "accounts": [
    { "id": "claude-work",     "label": "Claude (work)",     "provider": "anthropic", "serves": ["work"],
      "harnesses": ["claude"], "env": {}, "usage": { "kind": "claude-oauth" } },
    { "id": "claude-personal", "label": "Claude (personal)", "provider": "anthropic", "serves": ["personal"],
      "harnesses": ["claude"], "env": { "CLAUDE_CONFIG_DIR": "~/.claude-personal" },
      "usage": { "kind": "claude-oauth", "configDir": "~/.claude-personal" } },
    { "id": "chatgpt", "label": "ChatGPT", "provider": "openai", "serves": ["work", "personal"],
      "harnesses": ["codex"], "env": {}, "usage": { "kind": "codex" } }
  ]
}
```

The command templates are today's `config.json` templates, moved. `Model.efforts` is computed (the union over
harnesses). `~` in `env` values and `configDir` is the home directory; the broker expands it before it hands
out `env`, and the keychain service name is hashed on the expanded path, as Claude Code does.

#### The rules (domain, pure, tested in business terms)

Exhausted (`availability.ts`): an account is exhausted **for a model** when any window with `exhausted: true`
applies to it: an unscoped window applies to every model; a scoped window applies when `scopeModel` equals the
model's label (case-insensitive). A model listed in `unavailableModels` is exhausted on that account. An account
with `error` (usage unknown) is not exhausted. Claude: a limit is exhausted when `percent >= 100` (`is_active` marks the leading window, not a reached limit;
live data showed 28% windows with it true); `severity` maps as given. Codex: the weekly window is exhausted when `limit_reached` is true, `allowed` is false or
`used_percent >= 100`; `model_usage[model].available === false` puts the model in `unavailableModels`.

Selection (`selection.ts`), in order; the first runner wins; every skip has a reason that ends up in `reason`
or in the `none` text:

1. Harnesses that run the model, accept the effort for it (absent effort always fits) and have every need.
   `pin` narrows to that harness. None → `none: no harness runs <model> with <needs/effort>`.
2. Candidates are (harness, account) pairs: for each fitting harness in catalog order, the accounts of the model's
   provider that list the harness, in catalog order. A personal request keeps only accounts serving `personal`.
   A work request orders the pairs in two groups: first every pair whose account serves `work` (harness order
   inside the group), then every pair whose account serves only `personal`. So a work account on a later harness
   beats a personal account on an earlier one: the personal account is the last resort, as decided. A personal
   pick carries the reason `work accounts exhausted; using personal account <id>` (or `no work account runs
   <model>; ...`). `pin` narrows to that harness and account; a pin never lifts the personal rule.
3. Skip accounts exhausted for the model. The first left is the runner: driver = `interactive` when needed, else
   the harness default; `harnessModel` from the harness; `reason` says which rule picked it.
4. Nothing left → `none`, listing each account and why. `retryAt` is the earliest time some account has room again:
   an account blocked by several windows has room when the last of them resets; an account blocked by a window
   without `resetsAt`, or by `unavailableModels`, gives no time.

The application service (`broker.ts`) adds `env` (expanded), the driver's `command` templates, `modelArgs` from
`commands.ts`, an id and a time; stores the record; returns it. Request handling is serialized in one queue so
requests are decided one after the other and a key is never stored twice. The broker has no local quota, so the
queue does not stop two steps from landing on the same account; the provider's usage decides. A known `key`
returns the stored assignment before anything else, even validation: a replay after a config change must get
the same answer. The `resume` capability means every driver of the harness has a resume template (the loader
refuses otherwise), so a need is a truth about the harness, whatever driver is picked.

Business tests (each one a named test):

- a personal step never runs on the work account, even when the personal account is exhausted (then `none`)
- a work step runs on the work account while it has room, and on the personal account when the work account is
  exhausted, with the reason recorded
- a fable step gets `none` when only the Fable week is exhausted, while an opus step on the same account runs
- a step that needs the Artifact tool gets claude with the interactive driver; one that needs a skill no harness
  has gets `none`
- codex says gpt-6-astra is unavailable: an astra step gets `none`; a luna step runs
- the same key asked twice returns the same runner, even after the account became exhausted in between
- a pinned continuation keeps its harness and account, and gets `none` when that account is exhausted
- usage that cannot be read counts as available, and the availability lists the error
- two requests in flight for the last available account are decided one after the other
- the catalog never contains command templates, env values, emails or tokens
- a report with tokens is kept with its assignment and listed; a repeat replaces it

### Phases and waves

Every wave: one branch off the previous wave, one **draft merge request** on GitLab (`glab mr create --draft`)
targeting the integration branch `feat/rearch`; commit at each step of the wave; push at the end; a codex review
(`codex exec -m gpt-6-astra -c model_reasoning_effort=xhigh`) on the MR diff; blockers go back to the implementer;
no blocker → mark ready. The goal above is repeated at the top of every wave brief. `npm run typecheck` and
`npm test` are green at the end of every wave. The final MR is `feat/rearch` → `main`.

Implementation by Opus subagents, one per module, disjoint files. The coordinator writes contracts, briefs,
integrates and runs the end-to-end checks.

**Phase 1: the broker service (no rails change)**

Wave 1.1, contract and domain (~16 files):
`shared/broker.ts` (coordinator), `broker/application/ports.ts` (coordinator), `broker/config.ts` + test,
`broker.json`, `broker/domain/{catalog,availability,selection,events}.ts` + tests (agent A),
`broker/application/{broker,commands}.ts` + tests, `broker/testing/fakes.ts` (agent B),
`package.json` (`dev:broker`, test globs), `tsconfig.json` include, `broker/README.md` (coordinator).
Done when: the business tests above pass against fakes; `node --import tsx broker/index.ts` is not needed yet.

Wave 1.2, usage sources and HTTP (~16 files):
`broker/infra/usage/{claudeOauth,codex,keychain,cache}.ts` + tests + `testdata/` fixtures (agent C),
`broker/infra/{assignments,http}.ts` + tests, `broker/index.ts` (agent D),
`web/vite.config.ts` proxy `/broker` → `BROKER_PORT ?? 3002`, `package.json` `dev` runs api, broker and web (coordinator).
Done when: `npm run dev:broker` answers `/broker/availability` with the three accounts and real windows,
`/broker/catalog`, and a `POST /broker/runners` for fable returns the personal account while the work account is
at its 5h limit (as it is today), with the reason.

**Phase 2: rails asks the broker**

Wave 2.1, harness adapters and the broker client (server additions, nothing switched; MR !5):
`server/interfaces.ts` (+ BrokerClient, HarnessAdapter(s), AppConfig.broker), `server/harness/{index,shell,claude,codex}.ts` + tests
(agent G1), `server/brokerClient.ts` + test, `server/config.ts` + test, `config.json`, `server/testing/fakes.ts`
(FakeBrokerClient, FakeHarnessAdapters) (agent G2). Review found and fixed: inherited login and credential variables
(CLAUDE_CONFIG_DIR, ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN, CLAUDE_CODE_OAUTH_TOKEN; CODEX_HOME, OPENAI_API_KEY,
CODEX_API_KEY) are cleared before a runner's env; path values with a quote or a shell character are refused and
templates must quote their path placeholders; config errors never echo the url.

Wave 2.2, the step-shape switch (one larger MR, ~40 files, so that every wave compiles): removing `agent` and `driver`
from Step ripples into the server and the web at once, and a green build was preferred over two ~20-file MRs with a
red web build between them. Coordinator: `shared/types.ts`, `shared/api.ts`. Agent "shared": `shared/validate.ts`,
`shared/variables.ts`, `server/migrations.ts`, `server/store.ts` + tests. Agent "server": `server/engine.ts`,
`server/continuation.ts`, `server/retries.ts`, `server/api.ts`, `server/index.ts`, `server/config.ts`, fakes, journeys;
deletes `server/allocator.ts` and `server/agents/*` (script runner moves to `server/harness/`). Agent "web":
`web/src/ports/broker.ts`, `web/src/adapters/brokerHttp.ts`, `web/src/BrokerContext.tsx`, `useCatalog`, `useAvailability`,
the step picker (`StepPanel`, `convert`, `bindings`, `VariableValueInput`, `StartRunForm`, `WorkflowEditorPage`,
`StepNodeView`), `HistoryItem` showing the runner, removal of `useAgents` and `AgentUsageLine`, journeys.
Done when: a real run with a fable step and a codex step goes through the broker; records show harness, account, model
and reason; the broker lists the reports; a step asking for an exhausted model takes its error edge; old workflows
and runs load.

**Phase 3: availability and cleanup**

Wave 3.1 (~14 files): `web/src/components/AvailabilityPanel.tsx` + test on the Runs page (one bar per window per
account, reset time, unknown when the read failed, Refresh), `RunDetailPage` attempt details, `README.md` (Agents and
models section rewritten around the broker), `PLAN.md` verified notes, `project.org` untouched.
Done when: the Runs page shows the three logins' windows; the run page shows which account ran each attempt.

**Phase 4 (later, not in this round):** the pi harness (adapter for `pi -p --mode json`), the tmux status line
reading `/broker/availability`, a cool-down for a model after a capacity failure report.

### Verified (2026-11-02)

- **A real run through the broker.** Run `69407d97` ("broker smoke") ran one sonnet step (effort low) on harness
  `claude`, account `claude-work`, batch driver, reason "preferred: claude on work account claude-work, the first
  with room for sonnet". It succeeded. Its tokens (30793 in, 11 out, 12077 cached) are on the step record and in the
  broker's report for that assignment.
- **Live availability of the three logins.** `GET /broker/availability` answers with real windows: `claude-work` and
  `claude-personal` with Session, Week and Week (Fable); `chatgpt` with Week. No read error.
- **Migrated stored workflows.** The three stored workflows read as model steps (opus, sonnet, fable, gpt-6-astra)
  with `model` and `effort` variables and no `agent` or `driver`. The 42 older runs load; 40 carry `legacy`
  runners, the other two never ran an agent step.
- **Codex review rounds per wave:** 1.1: 2, 1.2: 4, 2.1: 5, 2.2: 7. What they caught:
  - 1.1: a replayed key must get its stored answer before validation; `resume` must hold for every driver; the
    candidate order (a work account on a later harness beats a personal one) and `retryAt` were settled.
  - 1.2: a refused Codex limit could be lost before it reached the availability (lost Codex exhaustion); usage
    reads followed redirects.
  - 2.1: steps inherited the server's login and credential variables; path placeholders were not quoted and a
    path with a quote or shell character could reach the command.
  - 2.2: migration edge cases: unbound agent variables, a blank model variable shared across old agents, a
    run's live values against its start values, a pinned continuation that ran on another driver.

### Factories (exact export names)

```ts
// broker/config.ts
export function loadBrokerConfig(path: string): BrokerConfig
// broker/domain/catalog.ts
export function buildCatalog(config: BrokerConfig): Catalog
export function harnessesFor(catalog: Catalog, request: Pick<RunnerRequest, 'model' | 'effort' | 'needs' | 'pin'>): { fit: Harness[]; skipped: string[] }
// broker/domain/availability.ts
export function exhaustedFor(availability: AccountAvailability, model: Model): string | undefined   // the reason, or undefined
// broker/domain/selection.ts
export function decideRunner(input: { request: RunnerRequest; catalog: Catalog; availability: AccountAvailability[] }): RunnerDecision
// broker/domain/events.ts
export type RunnerDecision =
  | { kind: 'runner'; harness: Harness; account: Account; model: Model; driver: Driver; effort?: Effort; reason: string }
  | { kind: 'none'; reason: string; retryAt?: string }
// broker/application/commands.ts
export function modelArgs(kind: HarnessKind, harnessModel: string, effort: Effort | undefined): string
// broker/application/broker.ts
export function createBroker(deps: {
  config: BrokerConfig; usage: UsageReader; assignments: AssignmentStore; clock: Clock; ids: Ids;
}): BrokerService
// broker/infra/usage/claudeOauth.ts
export function createClaudeOauthUsage(options: { configDir?: string; keychain: Keychain; fetch?: typeof fetch; now?: () => Date }): UsageSource
// broker/infra/usage/codex.ts
export function createCodexUsage(options: { authFile?: string; fetch?: typeof fetch; now?: () => Date }): UsageSource
// broker/infra/usage/keychain.ts
export interface Keychain { read(service: string, signal: AbortSignal): Promise<string> }
export function createKeychain(): Keychain
export function keychainServiceFor(configDir: string | undefined): string
// broker/infra/usage/cache.ts
export function createUsageReader(sources: Record<string, UsageSource>, options: { ttlMs: number; timeoutMs: number; clock: Clock }): UsageReader   // the cache
// broker/infra/assignments.ts
export function createAssignmentStore(file: string): AssignmentStore   // sqlite file; ':memory:' in tests
// broker/infra/http.ts
export function createBrokerRouter(service: BrokerService): Router
// server/brokerClient.ts
export function createBrokerClient(url: string, options?: { fetch?: typeof fetch; catalogTtlMs?: number }): BrokerClient
// server/harness/index.ts
export function createHarnessAdapters(): HarnessAdapters
export function renderCommand(template: string, inv: AgentInvocation, modelArgs: string, env: Record<string, string>, session?: string): string
// server/migrations.ts
export const LEGACY_AGENT_MODEL: Record<'claude' | 'codex', string>   // { claude: 'opus', codex: 'gpt-6-astra' }
export const LEGACY_AGENT_ACCOUNT: Record<'claude' | 'codex', string> // { claude: 'claude-work', codex: 'chatgpt' }
// server/engine.ts
export function createEngine(deps: { store: Store; broker: BrokerClient; harnesses: HarnessAdapters; scripts: ScriptRunner; executor: Executor; fsm: Fsm; config: AppConfig }): RunService
// server/api.ts
export function createApi(deps: { store: Store; broker: BrokerClient; runs: RunService }): Router
// shared/validate.ts
export function validateWorkflow(input: WorkflowInput, catalog: Catalog, values?: Vars): string[]
export function validateStep(step: Step, catalog: Catalog): string[]
// web/src/ports/broker.ts
export interface BrokerPort { catalog(): Promise<Catalog>; availability(refresh?: boolean): Promise<AccountAvailability[]>; assignments(limit: number): Promise<AssignmentRecord[]> }
// web/src/adapters/brokerHttp.ts
export function createBrokerHttp(base?: string): BrokerPort   // default '/broker'
```

### Confirmed before wave 1.1 (2026-11-02)

1. The ChatGPT login serves both work and personal steps (`serves: ["work", "personal"]`).
2. Migration defaults for old steps without a model: claude → `opus`, codex → `gpt-6-astra`.
3. The pi harness is not in `broker.json` in this round (its adapter comes in Phase 4).
4. Broker port 3002; data in sqlite (`node:sqlite`, built into Node 22) at `data/broker/broker.sqlite`.

## Round 8: the usage sidebar

**Goal (repeat it at every wave):** every page except the workflow editor has one right sidebar, owned by
the app layout. A page that has a form (start a run, new context) puts it at the top of the sidebar; under
it, always, the usage of every account (the Account usage panel of round 7). The web keeps **one** copy of
the usage for the whole session and asks the broker on a slow clock, never because a page rendered. The
broker reads the providers only when asked and its answer is older than `usageTtlMs`; nothing in this
round changes the broker.

Decisions taken with the user on 2026-11-03:

- **App-level sidebar, editor excluded.** `Layout` in `web/src/App.tsx` renders the sidebar; the workflow
  editor keeps its own step/edge/variables panel and shows no usage.
- The Runs page's usage panel moves from the main column into the sidebar, under the start-run form. The
  Contexts form moves into the sidebar; the usage sits under it. Workflows, Inbox and Run detail show the
  usage alone.
- **One app-wide store** (`web/src/hooks/availabilityStore.ts`), one per broker port. It reads when the first
  listener arrives, then every **120 s** while someone listens, and stops when nobody does ("it should not read
  if no one is reading it"; "at least 120s cache for now", the user). A listener that comes back while the last
  answer is younger than the interval gets it with no read: moving between pages never asks the broker. The
  broker's `usageTtlMs` stays **300000** (5 minutes; "your existing 5m ttl was better", the user): the broker
  answers most of the web's asks from its cache and never reads the providers on a schedule, only when asked and
  stale, so they are read at most every 5 minutes while the app is open. Only the Refresh button forces a read
  (`availability(true)`).
- Reset times ("resets in 2h") keep counting down locally between reads.
- Work happens in a treehouse worktree (`~/.treehouse/rails-862350/2/rails`), never in the main checkout.
  Integration branch `feat/usage-sidebar`; wave branches `feat/usage-sidebar-8-1` and `-8-2`; draft MRs target
  the integration branch; codex review per MR; final MR `feat/usage-sidebar` → `main`.

### Contracts

Written by the coordinator before the waves; the agents fill the bodies and keep the signatures.

- `web/src/hooks/availabilityStore.ts`: `AvailabilitySnapshot`, `AvailabilityStore`, `StoreOptions`,
  `createAvailabilityStore(broker, options)`, `availabilityStore(broker)` (one per port). Clock and timers are
  injected (`now`, `setTimeout`, `clearTimeout`) so the tests never wait.
- `web/src/hooks/useAvailability.ts` keeps its return shape (`AvailabilityState`: `availability`, `error`,
  `refresh`) and gains `reading: boolean`; it is a thin `useSyncExternalStore` over the store of the current port.
- `web/src/layout/PageSidebar.tsx`: `SidebarSlotContext` (undefined: no layout above; null: slot not mounted
  yet; element: the slot) and `<PageSidebar>` (portal into the slot; in place when there is no layout).
- `web/src/components/AccountUsage.tsx`: the container that reads `useAvailability` and `useCatalog` and
  renders `AvailabilityPanel` (unchanged presenter). The layout renders it; pages never do.
- `web/src/testing/fakeBroker.ts` gains `availabilityReads(): { total: number; refreshes: number }`.

### Business tests

Store (wave 8.1, `availabilityStore.test.ts`):
- the first listener starts a read; a second listener joining during it starts none and gets the same answer
- a listener that leaves and comes back within the interval gets the last answer and starts no read
- a listener that comes back after the interval gets a read at once
- while someone listens the store reads again one interval after each answer; after the last listener leaves, no read happens
- `refresh()` asks with `refresh = true` and the next scheduled read is one interval after its answer
- `refresh()` during a read does not overlap: it waits for the answer and then reads fresh
- a failed read keeps the last answer and sets the error; the next good read clears it; a failure before any answer leaves `availability` undefined
- the snapshot object is the same between changes and new after each change
- two ports have two stores; the same port has one

Layout (wave 8.2, `App.test.tsx`, `PageSidebar.test.tsx`, page tests):
- on Runs the start-run form is in the sidebar and the account usage is under it; the main column has no usage panel any more
- on Contexts the form is in the sidebar above the usage
- Workflows, Inbox and Run detail show the usage alone in the sidebar
- the workflow editor shows no app sidebar
- a page rendered without the layout shows its sidebar content in place
- moving Runs → Workflows → Runs asks the broker for availability once (fake broker counts)
- Refresh in the sidebar asks the broker with `refresh = true`

### Waves

Two agents, disjoint files, in parallel: wave 8.2 builds against the unchanged `useAvailability` shape and gets
the store for free at integration. Each wave: branch, draft MR to `feat/usage-sidebar`, commit per step, push,
codex review, fix blockers, mark ready. `npm run typecheck` and `npm test` green at the end.

Wave 8.1, the store (~5 files, agent "store"): `web/src/hooks/availabilityStore.ts` (+ test),
`web/src/hooks/useAvailability.ts`, `web/src/testing/fakeBroker.ts` (reads counter), `broker/README.md` (the TTL
sentence; `usageTtlMs` was lowered to 120000 in the wave and put back to 300000 at integration).
Done when: the store tests above pass with injected timers; `useAvailability` keeps its shape and the Runs page
still shows usage.

Wave 8.2, the layout (~12 files, agent "layout"): `web/src/layout/PageSidebar.tsx` (+ test), `web/src/App.tsx`
(Layout with the sidebar; the editor route without it) + `App.test.tsx`, `web/src/components/AccountUsage.tsx`,
`web/src/pages/RunsPage.tsx`, `web/src/pages/ContextsPage.tsx`, `web/src/styles.css` (`.main` becomes a grid:
`minmax(0, 1fr) 320px`; the sidebar scrolls on its own; stacked under 900px; `.two-col` and `.runs-layout` go
when nothing uses them), `README.md` (the layout, one paragraph).
Done when: the layout tests above pass; the dev app shows the sidebar on every page but the editor.

Integration (coordinator): merge both into `feat/usage-sidebar`, run the suite, check in the dev app that
opening five pages in a row makes one availability request, open the final MR to `main`.

## Round 9: token cost

**Goal (repeat it at every wave):** every agent attempt keeps the tokens it added, nothing else. Prices live in
`broker.json`, one row per model, and every cost is computed from today's prices at the moment it is shown or
listed, never stored. A run's total counts only attempts that succeeded. The cost is a list-price equivalent
(all accounts are subscriptions), labelled as such.

Decisions taken with the user on 2026-11-03:

- **Store tokens, never money.** The step record, the broker's report and the run summaries carry token counts.
  `broker.json` carries a price per model; the catalog exposes it; a pure function in `shared/cost.ts` turns
  tokens plus a price into USD wherever the UI or the broker needs a number. Changing a price changes every
  shown cost, past runs included ("not what the price was back then", the user).
- **Failed attempts do not count.** A run's total and the broker's sums add only attempts whose report says
  `succeeded`. A failed or cancelled attempt keeps its counts on its record when they could be read, so a later
  resume can subtract them, but no total includes them.
- **Session totals in, deltas out.** Both CLIs report the cumulative total of the session or thread at the end
  of an attempt (verified: Claude `modelUsage` since 2.1.277, Codex `turn.completed.usage` is the thread
  total). The adapter reads that total; the engine subtracts the total the latest earlier attempt of the same
  session saved, per count, floored at 0; the difference is what the attempt added. No transcript parsing, no
  message-id dedupe, no three-field choice, no partial/pending state machine: an attempt has counts or it has
  none.
- **Interactive Claude** counts from the transcript the step wrapper appends to `log.txt`: the assistant
  records' `message.usage`, once per `message.id`. Verified exact against `result.usage` of the same session.
  The sum is the session total, so the same subtraction applies. No OpenTelemetry receiver.
- **Known imprecision, accepted:** a Codex attempt that fails before any `turn.completed` saves no total, so the
  next successful attempt of that thread reports the burn of the failed one as its own. The README says so.
- **Where cost shows:** the run page (per attempt in the history, and the run total in the facts), the runs
  table (one column), and the sidebar under the usage (last 7 days per account and per model, from the broker).
- Work happens in a fresh treehouse worktree. Integration branch `feat/token-cost`; wave branches
  `feat/token-cost-9-1`, `-9-2`, `-9-3`; draft MRs target the integration branch; codex review per MR; final MR
  `feat/token-cost` → `main`. `/simplify` before every commit; commits gated on the suite's real exit code.

### What was measured (2026-11-03, claude 2.1.317, codex-cli 0.166.0, 687 real step logs)

- Claude `result.usage` is the main loop only (one step: 34763 output there, 261836 in `modelUsage`, which
  includes the four subagents). `modelUsage` per model has `inputTokens, outputTokens, cacheReadInputTokens,
  cacheCreationInputTokens, thinkingTokens, costUSD`; it is cumulative over a resumed session. Output already
  includes thinking.
- One `claude -p` invocation can emit several `result` events (background subagents wake the main loop); on
  2.1.316 the later ones carry an empty `model_usage_since_last_result`. So the delta field is not used; the
  last `result`'s `modelUsage` is.
- Claude transcript records carry real usage; the stream-json assistant events carry placeholders. A limit or
  auth crash leaves one synthetic zero record: nothing to count.
- Codex `turn.completed.usage` has `input_tokens, cached_input_tokens, cache_write_input_tokens,
  output_tokens, reasoning_output_tokens`; input includes cached; it is the thread total (a resumed step
  reported 3.2M input that belonged mostly to two failed earlier attempts). A failed turn has no usage.
- Prices (USD per million, official pages, 2026-11-03): Fable 10 in, 0.25 cache read, 12.50 cache write (5m)
  or 20 (1h, what Claude Code uses on subscriptions), 50 out. Terra 1 in, 0.05 cached, 5 out. Codex reports
  `cache_write_input_tokens: 0`.

### Contracts

Written by the coordinator before the waves; the agents fill the bodies and keep the signatures.

- `shared/broker.ts`: `TokenUsage` gains `cacheWrite?: number` (cache writes, part of `input`; Claude only).
  New `ModelPrice { input: number; cached: number; cacheWrite: number; output: number }` in USD per million
  tokens. `Model` gains `price?: ModelPrice` (absent: the model has no price in `broker.json`; its cost is
  unknown). New `CostReport { since: string; until: string; accounts: CostLine[]; models: CostLine[] }`,
  `CostLine { id: string; label: string; attempts: number; tokens: TokenUsage; usd?: number }` (`usd` absent
  when any model in the line has no price).
- `shared/cost.ts` (pure, coordinator-written): `sumTokens`, `costUsd(tokens, price)` (fresh = input − cached −
  cacheWrite, each part at its rate), `counts(attempt)` (the one rule: succeeded with counts), `countedTokens`,
  `countedByModel(attempts, modelOf): ModelTokens[]`, `totalOf(lines)`, `priceLookup(models)` and
  `pricedUsd(lines, priceOf)` (undefined when a model has no price). `formatUsd` ("≈ $1.23", "≈ $0.004" below a
  cent, "≈ $0") lives in `web/src/format.ts`, since only the web shows money. `ModelTokens { model, attempts,
  tokens }` is in `shared/broker.ts`. (As integrated; the first draft had `countedTokens(history)` and `formatUsd` here.)
- `shared/types.ts`: `StepRecord.tokens` is what the attempt added; new `sessionTokens?: TokenUsage`, the
  harness's cumulative total at the end of the attempt, never shown, subtracted by the next resumed attempt.
- `shared/api.ts`: `RunSummary` (the runs list) gains `counted?: ModelTokens[]`, the run's counted tokens per model, so
  the runs table prices a run like the run page does (integration; the first draft had one `tokens` sum, which the
  wave 9.3 review found unpriceable).
- `server/interfaces.ts`: `HarnessAdapter.readTokenUsage` becomes `readSessionTokens(inv): Promise<TokenUsage |
  undefined>`: the session's cumulative total at the end of this attempt. The engine owns the subtraction.
- `broker/config.types.ts`: `ModelConfig.price?: ModelPrice`. `broker/application/ports.ts`: `BrokerService.costs(range:
  { since: string; until: string }): Promise<CostReport>`; `AssignmentStore.reportedBetween(since, until):
  Promise<AssignmentRecord[]>` (reports with `finishedAt` in the range). HTTP: `GET /broker/costs?since=<iso>&until=<iso>`
  (400 on a bad range; `until` defaults to now).
- `web/src/ports/broker.ts`: `costs(range: { since: string; until: string }): Promise<CostReport>`, the same shape as
  the broker's; the fake broker gets a `costs` answer and `costReads(): number`.

### Business tests

Rails counting (wave 9.1, adapter and engine tests on real log shapes from `data/runs`):
- a Claude batch log counts the last `result`'s `modelUsage` over all models: subagents are in, cache reads and
  writes are in `input` and also in `cached` / `cacheWrite`
- a Claude batch log without `modelUsage` falls back to `result.usage`; a log with only a synthetic zero
  result has no counts
- an interactive Claude log counts each `message.id` once across its thinking, text and tool_use records
- a Codex log counts the last `turn.completed`; a Codex log with no `turn.completed` has no counts
- a resumed attempt records only what it added: its session total minus the latest earlier record of the same
  session, per count, never below 0; the first attempt of a session records the whole total
- a failed attempt keeps its counts and its session total; `countedTokens` leaves it out
- the runs list carries each run's counted total; a run with no counted attempt carries none

Broker prices (wave 9.2):
- a model with a price in `broker.json` shows it in the catalog; one without shows none
- `costs` sums only succeeded reports whose `finishedAt` is in the range, per account and per model; a line with
  an unpriced model has tokens and no `usd`; changing the price in the config and restarting changes the `usd`
  of old reports
- a bad range answers 400 with the problem

Web (wave 9.3):
- the history item shows the attempt's tokens and "≈ $x" from the catalog price; an unpriced model shows the
  tokens alone; a failed attempt's line says it is not counted
- the run page facts show the counted total and its cost; the runs table has a cost column, blank without counts
- the sidebar shows the last 7 days per account and per model under the usage; it asks the broker once per
  availability read, never per render

### Waves

Three agents, disjoint files, in parallel against the contracts. Each wave: branch, draft MR to
`feat/token-cost`, commit per step, push, codex review (gpt-6-astra, xhigh), fix blockers, mark ready.
`npm run typecheck` and `npm test` green at the end.

Wave 9.1, rails counting (~10 files, agent "counting"): `server/harness/claude.ts`, `server/harness/codex.ts`
(+ tests with fixtures cut from real logs), `server/engine.ts` (the subtraction; the report sends the delta),
`server/testing/fakes.ts`, `server/api.ts` (run summary tokens), `README.md` "Token usage" section rewritten
around the rules above.
Done when: the counting tests pass and a real resumed run in `data/runs` shows the delta on the resumed record.

Wave 9.2, broker prices and costs (~9 files, agent "prices"): `broker/config.ts` (+ types, validation: four
non-negative numbers), `broker/domain/catalog.ts`, `broker/application/broker.ts`, `broker/infra/assignments.ts`
(the range query), `broker/infra/http.ts`, `broker.json` (prices for the eight models from the official pages;
Claude cache write at the 1h rate), `broker/README.md`, `broker/config.test.ts`.
Done when: the broker tests above pass and `curl localhost:3002/broker/costs?since=...` answers for real reports.

Wave 9.3, web (~10 files, agent "web"): `web/src/components/HistoryItem.tsx`, `web/src/pages/RunDetailPage.tsx`,
`web/src/components/RunsTable.tsx`, new `web/src/components/CostPanel.tsx` (presenter) rendered by
`AccountUsage.tsx` under the usage, `web/src/adapters/brokerHttp.ts`, `web/src/testing/fakeBroker.ts`,
`web/src/format.ts`, `web/src/styles.css`, tests.
Done when: the web tests above pass against the fake broker and the dev app shows costs on a real run.

Integration (coordinator): merge the three into `feat/token-cost`, run the suite, check in the dev app that a
resumed run shows a delta and that a price change in `broker.json` moves every shown cost, open the final MR.

## Round 10: parallel steps (split and join gateways)

**Goal (repeat it at every wave):** a run may have several steps in flight. Two new step kinds express it:
a **split** takes every one of its outgoing edges at once, and a **join** fires once every one of its
incoming edges has arrived, writing one message that holds the branch messages. Everything else stays:
the state machine, the four edge rules, loops, the prompt sections, the `OUTCOME:` / `VARS:` / `ASK:`
protocol, tmux (one window per step), the broker, the harness adapters. The reference workflow is
GVS5H team-solve: Plan -> split -> Ideate A and Ideate B in parallel -> join -> Solve -> Test.

Work rules: branch `feat/parallel-steps` from `main` (leased worktree `~/.treehouse/rails-862350/2/rails`).
GitLab: a "PR" is a draft merge request made with `glab`. Small PRs: one wave branch
`feat/parallel-steps-10-<n>` per wave, a draft MR to `feat/parallel-steps`, the final MR
`feat/parallel-steps` -> `main`. Run the `simplify` skill on a change before committing it. Gate every
commit on the real exit code: `npm test; echo $?` must print 0, and `npm run typecheck` must exit 0.
Never grep the test output to decide. Baseline on `main` (2026-11-04): 878 tests pass, typecheck exits 0.

### Decisions taken (2026-11-04)

1. Gateways are steps. `StepKind` gains `split` and `join`. A gateway has no model, no dispatch, no script,
   no process and no tmux window. It never asks the broker.
2. A gateway leaves a step record in the history like any step: succeeded, exit 0, started = finished,
   no runner, no prompt. It counts toward `maxStepsPerRun`. The run page and the flow show it.
3. The run holds a **list** of pending dispatches, `run.pending`, in place of `pendingStepId`,
   `pendingAnswer` and `pendingRetry`. A pending entry carries what those three held, per entry.
4. A step record and a pending entry remember `from`: the index of the record whose transition led here.
   The prompt's "Previous step" section comes from `from`, never from history order. For a continuation,
   `from` is the asking record. For a retry, `from` is the failed attempt's `from`.
5. The join's message is one markdown file, `<index>-<slug(join name)>.md`, in the artifacts directory:
   for each incoming edge in edge order, a heading `## <branch step name> (#<index>, outcome <label or none>)`
   followed by that record's message text. The step after the join sees the join as its previous step and
   reads that file; the branch files are still in the artifacts list.
6. A branch that **fails** (non-zero exit with no error edge, no runner with no error edge, an invalid
   step at dispatch) fails the run at once: the session is killed, every running record is marked failed
   with error `run failed: <reason>`, the pending list is cleared. Same as cancel, with another reason.
7. A branch that **asks** keeps the siblings running. Any number of requests may be open. The run is
   `waiting` only while nothing runs and nothing is pending and at least one request is open. Answering
   pushes a continuation entry for the asking step and the run runs again; declining fails the run.
8. A branch that ends (a step with no outgoing edges) ends only that branch. The run is `done` when
   nothing runs, nothing is pending, no request is open and no join is waiting. When nothing runs,
   nothing is pending, no request is open and a join still waits, the run fails:
   `stuck: join "<name>" waits for <the steps of the edges that never arrived>`.
9. Variables from parallel steps merge in finish order; the last writer wins. A `cwd` set by a step
   applies to every later dispatch, siblings included, as today. Document it in the step panel help.
10. Artifact ownership stays as today: a step claims every file it does not know when it finishes.
    With two steps writing at once, a file may be labelled with the sibling as producer. Accepted and
    noted in the `Artifact.producedBy` comment. No per-branch folders.
11. `maxParallel` in config.json caps the running steps of one run; default 4. Pending entries wait
    their turn in order.
12. Pause: dispatch nothing while `pauseRequested`; the run becomes `paused` once nothing runs (pending
    entries stay). Resume dispatches them. Cancel is unchanged apart from cancelling every open request.

#### Choices this plan makes where the brief is silent or inconsistent

Each choice is marked **[decided]** when the owner settled it on 2026-11-04 (C1, C2: they diverged from the
brief's text or from its reference), or **[gap]** when the brief is silent and the choice keeps today's
behaviour.

- **C1 [decided 2026-11-04] Every run failure kills the session, as cancel does.** This holds for a serial
  run too, so a failed run no longer keeps its tmux windows for scrollback. The output stays in each step's
  `log.txt` (the Log button). A **done** run still keeps its session (engine.test.ts:1031 stays). The owner
  chose this over killing only while another step runs.
- **C2 [decided 2026-11-04, as planned] After a split, the prompt's previous step is the record before the
  split.** Decision 4 sets `from` = the split record. The brief's `previousOf` contract ("the record at `from`
  when it has a message artifact, else undefined") would give Ideate A and B **no** previous section, because
  a split writes no message. So `from` stays the split (decision 4 holds) and `previousOf` walks through split
  records to their own `from`: Ideate A and B see Plan, and the step after the join sees the join.
- **C3 [gap] A capacity retry of a continuation keeps the answer.** The brief's retry entry is
  `{ stepId, from: rec.from, retry }`. Today `finishStep` also keeps `pendingAnswer = rec.continues?.request`
  for it (engine.ts:442), so the retried continuation still gets the answer. The entry carries
  `answer: rec.continues.request` when the failed record was a continuation.
- **C4 [gap] Status order when nothing runs.** pending not empty: `paused` if `pauseRequested`, else
  `running`. Pending empty and a request open: `waiting`, even with `pauseRequested` (today's rule: a
  requested pause is kept and takes effect after the answer, requests.ts:21-23). Otherwise done or stuck.
- **C5 [gap] Finish first, then act.** A tick first finishes every finished record (message, artifacts,
  report, status, broker report), then applies each one's consequence in history order. So when A fails
  and B finished in the same tick, B keeps its real result; only records still running get
  `run failed: <reason>`.
- **C6 [gap] Siblings stopped by a run failure are reported to the broker as `cancelled`**, as cancel does
  (engine.ts:823). The record status is `failed` with `run failed: <reason>`.
- **C7 [gap] Decline while a sibling runs** fails the run through the decision 6 path (sibling killed and
  marked `run failed: request declined: <title>`). Today decline only happens on a waiting run.
- **C8 [gap] `RunSummary.openRequest` keeps its shape** and becomes the oldest open request. The runs table
  shows the "Waiting: <title>" link and the current step names next to each other.
- **C9 [gap] `announce` runs once per request raised in the tick.** Today it fires for the open request
  after any changed tick, which is once only because a waiting run is not ticked. With siblings running,
  it would fire on every tick.
- **C10 [gap] The join reads each branch message file.** A record without a message (a `none` record that
  took an error edge into the join) or a missing file gives an empty body under its heading. Any other read
  or write error fails the run with `join "<name>": could not write its message: <error>`.
- **Owner note (2026-11-04): branches share work through files.** The planner writes a ledger file into the
  artifacts directory, the parallel steps append to it, and later steps find it in the artifacts list. That is
  workflow authoring, not engine work; the join's combined message is on top of it. The engine registers a
  file name once, so the list keeps the ledger's first producer, size and time; steps read the file itself.
  The README says so next to decision 10.
- **C11 [gap] Every run failure writes one log line**, `[engine] run <id>: run failed: <reason>`, with
  `; marked <n> running step(s) failed` added when it stopped siblings, and `; could not kill the run's session: <error>, their processes may still run` when the kill failed. Today a failed run leaves only `run.error`.

### Gaps found in the code

1. One pointer, one runner. `Run.pendingStepId`, `pendingAnswer`, `pendingRetry` (shared/types.ts:313-322);
   `lastRunning` (engine.ts:135) and `advance` (engine.ts:605-640) finish at most one step and dispatch at
   most one; `noRunner` (577) and `endRun` (336) write the pointer; `currentStepName` (api.ts:456);
   `runStepStates` (web/src/flow/convert.ts:286-301); `currentStep` (RunDetailPage.tsx:270-280, looks only
   at the **last** record) and the retry banner (RunDetailPage.tsx:175-182); requests.ts sets
   `pendingStepId` in `raiseRequest` (42) and `answerRequest` (88).
2. `previousOf` (engine.ts:346-358) takes the last finished record of the history.
3. The `done` transition ends the run (engine.ts:457, 598).
4. A failing step ends the run while siblings still run (`endRun` at 458, 465, 566, 599, 859). `cancel`
   (808-834) has the loop that kills the session and marks running records. `failFromError` (642-657)
   marks running records but never kills the session.
5. Requests assume one at a time: `raiseRequest` throws 409 on a second open request (requests.ts:26-27);
   `openRequest` (48-54) requires status `waiting`; `pause` / `resume` throw 409 on `waiting`
   (engine.ts:785, 799); `announce` fires for one open request (675-689); `cancelOpenRequest` cancels one
   (requests.ts:102-106). Web: `openRequest` in web/src/answer.ts:35-38 is keyed on status `waiting`; the run
   page shows one waiting banner (RunDetailPage.tsx:183-195). The inbox (InboxPage.tsx:14-23) and the nav
   badge (App.tsx:40, 59-63) already list every open request.
6. `Fsm.transition` returns one target (interfaces.ts:142-145, fsm.ts:401-436). Only two callers read it
   (engine.ts:455, 596), and neither reads `edgeId`.
7. The kind is closed to agent|script in `stepProblems` (validate.ts:181-198, message at 195, asserted in
   validate.test.ts:164-169), `bindableFields` (variables.ts:37-39: any non-script kind gets the agent
   fields), `isStepKind` (migrations.ts:99-101), the web step panel (StepPanel.tsx:76-84: a two-way ternary,
   so a gateway would get the script textarea). `SINGLE_RULE_KINDS` (validate.ts:25) and the "always must
   be the only edge" rule (validate.ts:336-340) forbid a split. There is no rule over incoming edges.
8. Read-time migration: `isLegacyRun` (migrations.ts:392-401) is true when `!('pendingAnswer' in run)`,
   and the rebuild re-inserts `pendingAnswer` (migrations.ts:631). A new-shape run would count as legacy on
   every read, be rebuilt and written back on every tick, and get a stray `pendingAnswer: null`.
   `isStepKind` false relabels a gateway record as `agent` (`kindFor`, 446-452) and writes it back.
9. engine.test.ts `finishCurrent` (79-87) asserts the **last** record is running. `FakeFsm.transition`
   (fakes.ts:330-345) is a separate copy with the old shape, and it differs from the real one: it does not
   drop `error` edges before rules 2 and 3.
10. Web edit points: StepPanel kind select and field visibility; StepNodeView badges; `connectionToEdge`
    (convert.ts:240-251: a second edge becomes `outcome` with label `''`); EdgePanel `RULE_HELP.always`
    (EdgePanel.tsx:14-19: "Only valid as the step's single non-error edge."); RunDetailPage banners and
    current step; HistoryItem buttons (HistoryItem.tsx:53-69: Log shows when `!isAgent || runner`, so a
    gateway would get a Log button); RunsTable `currentStepName` (RunsTable.tsx:47-53); styles.css has
    only `.badge.kind-agent` (527) and `.badge.kind-script` (532).
11. `newArtifacts` claims every unknown file at finish (engine.ts:373-381, 407-409) (decision 10).
12. `stepPrompt` 404s only for `kind === 'script'`, both in the route (api.ts:668) and in the engine
    (engine.ts:901). `stepLog` returns '' for a missing log (engine.ts:160), which is right for a gateway.
13. The executor, the script runner, the harness adapters and the broker need no change. Two interactive
    claude windows work on their own; each Stop hook targets its own `$TMUX_PANE`. Two runner requests in
    one tick are sequential under the run lock. Lost-session detection stays per session
    (`isSessionAlive(runId)`); windows stay after exit (remain-on-exit, executor.ts:154-171), so the session
    dies only when it is killed. That is the same as today.
14. **Web test files are not type-checked.** web/tsconfig.json excludes `src/**/*.test.ts(x)`, and the root
    tsconfig includes only `server/**` and `broker/**`. Stale `Run` fixtures in web tests do not fail
    `npm run typecheck`; find them with grep (list in wave 10.1). Server test files are type-checked.
15. **Live runs on disk.** `/Users/cubicme/work/rails/data/runs` holds 61 runs, all in the current shape
    (they all have `pendingStepId` and `pendingAnswer`): done 30, failed 16, cancelled 12, running 2
    (`63d564e6`, this run; `ec3c783c`), paused 1 (`bafe0777`, `pendingStepId` = "Reviewer"). None waits,
    none has `pendingRetry` or a non-null `pendingAnswer`. On-disk key order: `... current, status,
    pendingStepId, pauseRequested, history, requests, pendingAnswer, createdAt, updatedAt`. The 5 stored
    workflows have kinds agent 34 / script 12, rules always 33 / outcome 16, and no gateways.
16. **Rollback is not free.** The store writes back a migrated run (store.ts:125-139). Once the new server
    has read a run, the old server reads it as legacy (no `pendingAnswer`) and sees no `pendingStepId`.
    A paused run, or a run waiting on a retry, then fails with "run has no pending or running step".
    Before pulling the final merge into `/Users/cubicme/work/rails` (its `tsx watch` restarts the live
    server, which drives this run), copy `data/runs` aside.

### Contracts: before and after

| Area | Before | After |
|---|---|---|
| `StepKind` | `'agent' \| 'script'` | `'agent' \| 'script' \| 'split' \| 'join'` |
| `Step` | — | unchanged fields; a gateway carries `model: ''`, `dispatch: ''`, `script: ''` and no effort, personal, needs or bindings (the editor writes it so; validation refuses bindings on a gateway) |
| `Run` | `pendingStepId`, `pendingAnswer`, `pendingRetry` | `pending: PendingStep[]`, `joins: Record<joinStepId, Record<edgeId, recordIndex>>` |
| `StepRecord` | — | `from?: number`, `joined?: number[]` (join records) |
| `RunStatus` doc | `waiting`: a step asked; no process alive | `waiting`: nothing runs or is pending and a request is open |
| Requests | at most one open | any number open; each answered on its own |
| `Transition` | `{ kind: 'next'; stepId; edgeId }` | `{ kind: 'next'; targets: { stepId; edgeId }[] }` |
| `RunSummary` | `currentStepName: string \| null` | `currentStepNames: string[]` (running steps in history order, then pending ones); `openRequest` = the oldest open request (C8) |
| `AppConfig` | — | `maxParallel: number` (config.json, default 4, integer >= 1) |
| Validation | kinds agent, script | + split: 2+ outgoing edges, all `always`; join: incoming edges from 2+ distinct steps, exactly one outgoing edge and it is `always`; the initial step is never a join; a gateway binds nothing |
| Migration | — | `pendingStepId` null -> `pending: []`, else one entry `{ stepId, answer?, retry? }` from `pendingAnswer` / `pendingRetry`; the three keys dropped; `joins: {}` added; records untouched |

#### Types (shared/types.ts)

```ts
export type StepKind = 'agent' | 'script' | 'split' | 'join';

/**
 * A step waiting for a tick to dispatch it. The entry carries what used to live on the run:
 * the answered request a continuation follows, the capacity retry a failed attempt waits on.
 */
export interface PendingStep {
  stepId: string;
  /** Index of the record whose transition led here: the prompt's previous step. Absent for the initial step and for entries migrated from before round 10. */
  from?: number;
  /** Id of the answered request this dispatch continues; the asking record is run.history[request.stepIndex]. */
  answer?: string;
  /** Present while a capacity retry waits for its deadline. */
  retry?: PendingRetry;
  /** Join steps only: the records that arrived, one per incoming edge, in the join's incoming-edge order. */
  joined?: number[];
}

export interface StepRecord {
  // ...as today, plus:
  /** The record whose transition dispatched this one. Absent for the initial step and for records from before round 10. */
  from?: number;
  /** Join records only: the branch records whose messages the join combined, in incoming-edge order. */
  joined?: number[];
}

export interface Run {
  // ...as today, minus pendingStepId, pendingAnswer, pendingRetry, plus (placed where pendingStepId was):
  /** Steps waiting to be dispatched, in arrival order. Empty when nothing waits or the run has ended. */
  pending: PendingStep[];
  /** Arrivals at joins that have not fired: join step id -> incoming edge id -> index of the record that arrived. */
  joins: Record<string, Record<string, number>>;
}
```

`PendingRetry`, `Request` and `Answer` keep their shape. Doc of `Run.requests`: every request raised in this
run, oldest first; any number may be open. Doc of `Artifact.producedBy`: decision 10.

#### Interfaces (server/interfaces.ts)

```ts
export type Transition =
  /** One target for an agent, script or join step; every `always` edge for a split, in edge order. */
  | { kind: 'next'; targets: { stepId: string; edgeId: string }[] }
  /** The branch ends: the step has no outgoing edge apart from `error`. */
  | { kind: 'done' }
  | { kind: 'fail'; reason: string };

export interface AppConfig {
  // ...as today, plus:
  /** Steps of one run that may run at the same time. Pending entries wait their turn. Default 4. */
  maxParallel: number;
}
```

`Fsm.transition`: a split step answers `next` with every outgoing edge in edge order (they are all `always`;
a gateway's exit code is 0). Every other step follows the six rules as today, with `next` carrying one
target. `protocolFor`, `composePrompt`, `renderPrompt`, `parseReport`, `applyReport` are unchanged.

#### The tick (RunService doc, replaces the pendingStepId paragraphs)

1. **Finish.** Every running record whose exit file exists, or whose session is dead (exit 137), in history
   order. Check `isSessionAlive` at most once per run per tick, and only when a record has no exit file.
   Finishing = today's `finishStep` up to the broker report: message artifact, new artifacts, report,
   `applyReport` (variables merge in finish order), status, exit code.
2. **Act**, per finished record in history order, while the run has not ended:
   - a capacity failure with retries left and `history.length < maxStepsPerRun`: push
     `{ stepId, from: rec.from, retry, answer: rec.continues?.request }` (C3);
   - exit 0 and an `ask`: raise a request (`rec.asked`; no entry; the siblings go on);
   - otherwise `transition`:
     - `next`: `arrive(run, rec, targets)`. For each target: when the target step is a **join**,
       `joins[join][edgeId] = rec.index`; when every incoming edge of the join now has an arrival, push
       `{ stepId: join, from: rec.index, joined: [arrivals in incoming-edge order] }` and delete
       `joins[join]`. Any other target: push `{ stepId, from: rec.index }`.
     - `done`: nothing; the branch ended.
     - `fail`: `failRun(run, reason)` (decision 6, C1, C6, C11). The reason is as today
       (`${t.reason}: ${rec.error}` for a provider failure).
3. **Dispatch** pending entries in order while `!pauseRequested`, the run has not ended, and fewer than
   `maxParallel` records are running. An entry whose `retry.notBefore` is in the future is skipped and does
   not block the others. The entry leaves `run.pending` when its dispatch starts. `maxStepsPerRun` is
   checked per dispatch: over the limit, `failRun(run, 'step limit reached')`. A `none` record takes no
   running slot, so one tick's attempts are bounded by the remaining `maxStepsPerRun`, not by `maxParallel`.
   - **agent or script entry:** today's `dispatch`, reading `answer` and `retry` from the entry. The record
     gets `from: entry.from`. The prompt's previous step is `previousOf(run, entry)`. A `none` answer
     pushes the failed record (with `from`) and goes through step 2 like any finished record (the error
     edge, else `failRun`). A start failure (`could not start step: ...`) goes to `failRun`.
   - **gateway entry:** the record is made at once (decision 2): `{ index, stepId, stepName, kind, from,
     context: clone(current), protocol: protocolFor(...), startedAt = finishedAt = now, exitCode: 0,
     status: 'succeeded', report: { vars: {} }, artifactsOut: [] }`. A join first writes and registers its
     message (decision 5, C10): `joined`, `messageArtifact`, and an artifact with `producedBy` = the join
     record. Then step 2 runs for it (a split fans out; a join takes its one edge). No step directory, no
     broker, no tmux. A gateway never counts as running. Gateways that chain into gateways are bounded by
     `maxStepsPerRun`.
4. **Settle** when the run has not ended (C4): anything running: `running`. Else pending not empty:
   `paused` if `pauseRequested`, else `running` (a retry waiting for its deadline counts). Else a request
   is open: `waiting`. Else `joins` empty: `done`. Else
   `failRun(run, 'stuck: join "<name>" waits for "<step>", "<step>"')`: one clause per waiting join, in
   workflow step order, joined by `; `. The steps are the `from` steps of the incoming edges with no arrival.
5. Save when anything changed. After the save, `announce` once per request raised in this tick (C9).

`failRun(run, reason)`: kill the session, always, as cancel does (C1; a kill error goes to `run.error` as
in cancel); mark every running record `failed`, `finishedAt`, error `run failed: <reason>`, and report it to the
broker as `cancelled`; cancel every open request; `endRun(run, 'failed', reason)`; log one line (C11).
`failFromError` (the tick's catch) calls it. `endRun` clears `pending` and `joins` and `pauseRequested`.

`previousOf(run, entry)`: `entry.from` defined: the record at `from`; while it is a split with a `from`,
step to its `from` (C2); return it when it has a message artifact, else undefined. `entry.from` undefined
(the initial step, its retries, and entries migrated from before round 10): today's rule, the last finished
record before `retry ? (failed.retry?.of ?? failed.index) : history.length`.

**Requests and controls:**

- `raiseRequest` never throws for an open sibling request and does not change the status (step 4 does).
- `answer`: the request must be open and the run not terminal (running, waiting or paused); 409 otherwise.
  It pushes `{ stepId: asking.stepId, from: asking.index, answer: request.id }`; a waiting run becomes
  running; a paused run stays paused; a running run stays running.
- `decline`: same 404/409 as answer; `failRun(run, 'request declined: <title>')` (C7).
- `pause`: refused only while waiting (409 as today) or when not running. `resume`: as today.
- `cancel`: as today, plus every open request cancelled, `pending = []`, `joins = {}`.
- `withRequestRun` takes an async function (decline now awaits `failRun`).

### Edit points

| File | Change | Wave |
|---|---|---|
| shared/types.ts | PendingStep, StepRecord.from/joined, Run.pending/joins, docs (Run.requests, RunStatus, Artifact.producedBy); StepKind | 10.1; kinds 10.2; docs 10.4 |
| shared/api.ts | RunSummary.currentStepNames, openRequest doc | 10.1 |
| shared/validate.ts | gateway rules (outgoing for split, incoming for join, initial not a join), kind message, bindings on a gateway | 10.2 |
| shared/variables.ts | `bindableFields` split/join -> [] | 10.2 |
| server/interfaces.ts | RunService docs (start, answer, pending); Transition and Fsm.transition doc; tick doc, AppConfig.maxParallel | 10.1, 10.2, 10.4 |
| server/config.ts, config.json | `maxParallel`, `intField(raw, 'maxParallel', 1, Infinity)`, default 4 | 10.4 |
| server/fsm.ts | transition for split; targets array | 10.2 |
| server/engine.ts | pending list, `from`, previousOf by from (10.1); gateway dispatch, arrivals, join message, previousOf through splits, stepPrompt 404 (10.2); running list, dispatch loop, settle, failRun, announce per request, answer/pause rules (10.4) | 10.1, 10.2, 10.4 |
| server/requests.ts | pending list (10.1); several open requests, raise/answer/decline/cancel (10.4) | 10.1, 10.4 |
| server/continuation.ts | unchanged API; `Continuation` built from the entry (`continuationOf(run, entry)` stays in requests.ts) | 10.1 (comment only) |
| server/retries.ts | unchanged | — |
| server/migrations.ts | run migration (decision 3), `isLegacyRun`, the round-5 `pendingAnswer` step retired; `isStepKind` (10.2) | 10.1, 10.2 |
| server/api.ts | `currentStepNames` (10.1); prompt route 404 for `kind !== 'agent'` (10.2) | 10.1, 10.2 |
| server/names.ts | unchanged (the join message uses `messageArtifactName`) | — |
| server/testing/fakes.ts | `FakeFsm.transition` new shape, split rule, error edges dropped like the real one | 10.2 |
| web/src/flow/convert.ts | `runStepStates` over `run.pending` (10.1); `connectionToEdge` for a split source, `nodeToStep` clears gateway fields (10.3) | 10.1, 10.3 |
| web/src/flow/StepNodeView.tsx | gateway node style and badge | 10.3 |
| web/src/components/StepPanel.tsx | kinds split/join, gateway fields hidden, help (gateways; decision 9) | 10.3 |
| web/src/components/EdgePanel.tsx | `RULE_HELP.always` mentions splits | 10.3 |
| web/src/pages/WorkflowEditorPage.tsx | `onConnect` passes the source kind to `connectionToEdge` | 10.3 |
| web/src/pages/RunDetailPage.tsx | current steps list, one retry banner per retry entry, one waiting banner per open request, comment at 80 | 10.1 |
| web/src/components/HistoryItem.tsx | no Prompt or Log for a gateway; Message for a join (already by `messageArtifact`) | 10.3 |
| web/src/components/RunsTable.tsx | `currentStepNames`, waiting link next to names | 10.1 |
| web/src/answer.ts | `openRequests(run): Request[]`, keyed on request status only | 10.1 |
| web/src/styles.css | `.badge.kind-split`, `.badge.kind-join`, `.step-node.gateway` | 10.3 |
| README.md | the two kinds, the join message, the parallel rules (decisions 6 to 12), `maxParallel`, the requests paragraph ("at most one open request" goes), a failed run's session is killed (C1), shared ledger files | 10.4 |
| PLAN.md | this section | 10.0 |

### Source map

| Value shown or sent | Comes from today | After | Read by |
|---|---|---|---|
| Run page "Current" fact | last record if running, else `pendingStepId`, else the open request; GET /api/runs/:id, polled every 2 s (`usePoll`, RunDetailPage.tsx:26) | every running record, then every `run.pending` entry "(pending)", then each open request "(waiting for an answer)"; same route | RunDetailPage.tsx `currentStep` |
| Retry banner(s) | `run.pendingRetry`; GET /api/runs/:id | one banner per `run.pending` entry with `retry` (attempt, maxAttempts, notBefore, step name) | RunDetailPage.tsx |
| Waiting banner(s) and answer form | first open request (`openRequest`, answer.ts:35, only when status `waiting`); asking message via GET /api/runs/:id/artifacts/:name | one banner per open request whatever the run status; POST /api/requests/:id/answer, /decline (AnswerForm.tsx:36-40) | RunDetailPage.tsx, answer.ts |
| Flow node states (running / pending / visits / failed) | `run.history` + `pendingStepId` | `run.history` + every `run.pending[].stepId` | convert.ts `runStepStates` <- RunFlow.tsx:15 (useMemo, every poll) |
| Runs table "Current step" | `RunSummary.currentStepName`, server-made (api.ts:456-465); GET /api/runs, polled every 3 s (RunsPage.tsx:19) | `RunSummary.currentStepNames` (running records in history order, then pending entries' step names; an unknown step id shows as the id) | RunsTable.tsx |
| Runs table "Waiting: <title>" | `RunSummary.openRequest` (first open) | the oldest open request (C8), shown with the names | RunsTable.tsx |
| Inbox and nav badge | GET /api/requests?status=all (3 s), ?status=open (5 s) | unchanged; the list already handles several open requests per run | InboxPage.tsx, App.tsx |
| History item of a gateway | — | `record.kind`, `record.messageArtifact` (join) from GET /api/runs/:id; Message -> GET /api/runs/:id/artifacts/<index>-<slug>.md | HistoryItem.tsx |
| Editor kind, fields, edge rule | local editor state; saved by POST/PUT /api/workflows (validated, 400 with problems) | + split/join; a second edge from a split is `always` | StepPanel.tsx, convert.ts, WorkflowEditorPage.tsx |
| Editor warnings | shared `validateWorkflow`, local, after the catalog loads (WorkflowEditorPage.tsx:287-291) | + gateway rules, no web change | WorkflowEditorPage.tsx |
| Prompt "Previous step" | `previousOf`: last finished record (engine.ts:346) | `previousOf(run, entry)`: the record at `from`, through splits (C2) | engine dispatch -> fsm.composePrompt -> `<stepDir>/prompt.md` |
| Join message | — | branch records' message files in `<runDir>/artifacts` (disk), written to `<index>-<slug>.md` there | engine gateway dispatch |
| `maxParallel` | — | config.json via `loadConfig` at server start | engine |
| Runner requests | POST to the broker, one per dispatch, key `<runId>/<index>` | unchanged route and key; one per agent dispatch, one after another; per tick up to the remaining `maxStepsPerRun` (see the tick budget) | brokerClient |
| tmux windows | `executor.runStep`, one per dispatch | unchanged; several per tick in the run's one session | executor |
| `onRequest` hook | once for the open request after a changed tick | once per request raised in the tick | engine `announce` |
| Stored run shape | `data/runs/<id>/run.json`, migrated at read (store.ts:125-139) | + the round-10 migration; written back once per old run | store, migrations.ts |

Every value has a source; nothing needs a new route.

### References

1. **"Same as cancel, with another reason"** (decision 6, gap 4): `cancel` (engine.ts:808-834) kills the
   session (a kill failure is saved as `run.error = "could not kill the run's session: ..."`), marks each
   running record failed with error `cancelled`, reports each to the broker as `cancelled`, cancels the
   open request, sets status `cancelled`, clears `pendingStepId`, `pauseRequested` and `pendingRetry`.
   `failRun` divergences: status `failed`, record error `run failed: <reason>`, run error `<reason>`; cancels
   **every** open request; clears `pending` and `joins`. It kills the session always, like cancel (C1, decided).
2. **"`stepPrompt` must answer 404 for a gateway record like it does for a script"**: the route (api.ts:668)
   and the engine (engine.ts:901) both 404 for `kind === 'script'` with "is a script step and has no
   prompt". After: both 404 for any kind but `agent`, "is a <kind> step and has no prompt". No divergence.
3. **"the join message uses messageArtifactName"**: names.ts `messageArtifactName(index, stepName)` =
   `<index>-<slug(stepName)>.md`, `slug` lower-cases and collapses non `[a-z0-9]` to `-`, 'step' when
   empty. No divergence.
4. **"as today" for dispatch, continuation and retry pinning**: continuation.ts `pinStep`, `runnerRequest`,
   `commandForSession`, `promptAnswer`, `continuationEnv` keep their behaviour; they take the asking or
   failed record found from the entry. Divergence: none, apart from C3 (kept answer, which is today's).
5. **The reference workflow GVS5H team-solve**: not found on this machine. No stored workflow
   (`data/workflows/*.json`: "Fix an issue", "Orbit task", "Task", "[DEPRECATED] Simple task", "Mobile
   task") and no file under `~/work`, `~/.claude`, `~/.local/share`, `~/aljazeera` names it. The plan uses
   the shape the brief gives (Plan script -> split -> Ideate A, Ideate B agents on different models ->
   join -> Solve agent -> Test script); the journey test builds it. Unverified against the original.

### Callers

| Function, route or hook (changed) | Callers | How it fires |
|---|---|---|
| `advance` / `tickRun` / `tickAll` / `tick` (engine.ts:605-719) | server/index.ts:43 (`setInterval(tick, tickMs)`, plus one tick at listen); tests | **timer, every 2000 ms** (`tickMs`, config.json:3); an overlapping engine call joins the pass in flight; server/index.ts skips a timer tick while a pass runs |
| `finishStep`, `dispatch`, `noRunner`, `endRun`, `previousOf`, `lastRunning`, `announce`, `failFromError` | inside the tick (above); `endRun` also from `decline` | timer; decline: user action |
| `start` (POST /runs, api.ts:622-633) | StartRunForm, Re-run | user action |
| `pause` / `resume` / `cancel` (POST /runs/:id/pause\|resume\|cancel, api.ts:635-648) | RunDetailPage buttons (`act`, RunDetailPage.tsx:66-77) | user action |
| `answer` / `decline` (POST /requests/:id/answer\|decline, api.ts:694-700) | AnswerForm on the run page and the inbox; any external responder | user action |
| `raiseRequest`, `answerRequest`, `declineRequest`, `cancelOpenRequest`, `openRequestOf`, `continuationOf` (requests.ts) | engine finishStep / answer / decline / cancel / announce / dispatch | timer or user action |
| `fsm.transition` | engine.ts:455 (finishStep), 596 (noRunner); fsm.test.ts | timer |
| `validateWorkflow` | api.ts `workflowInput` (POST/PUT /workflows, 516-569), POST /runs (627), engine `start` (749), `startVariables` (736); web WorkflowEditorPage.tsx:287-291 | user action (save, start); web: render after each edit |
| `validateStep`, `resolveStep`, `bindableFields` | engine `stepToDispatch` (257-260); `bindingProblems` (validate.ts:145); web flow/bindings.ts | timer (per dispatch); user action |
| `migrateRun`, `isLegacyRun`, `isStepKind` | store `load` <- every `runs.get` / `runs.list` | **timer** (the tick lists all 61 runs every 2 s and gets each active one again) and **web polls**: GET /runs (3 s), GET /runs/:id (2 s), GET /requests (3 s and 5 s), the log route (2 s while open), pause/resume/cancel/answer |
| `toRunSummary` / `currentStepName` (api.ts:456-484) | GET /runs (api.ts:610-616) | web poll every 3 s (RunsPage) |
| `stepPrompt` (engine.ts:899) and its route | PromptView (`useLoad`, once per open) | user action |
| `loadConfig` | server/index.ts:17 | server start |
| web `runStepStates` | RunFlow.tsx:15 (useMemo on `run`) | every 2 s poll and every action's `setData` |
| web `connectionToEdge` | WorkflowEditorPage.tsx:162-174 `onConnect` | user drags a connection |
| web `nodeToStep` | WorkflowEditorPage.tsx:292 (useMemo on nodes), convert.ts:180 (save body) | every edit; user save |
| web `openRequest` (answer.ts) and `currentStep` | RunDetailPage.tsx:84, 271, 85 | render on every 2 s poll |
| web `RunsTable` | RunsPage | render on every 3 s poll |

**Hottest path and its budget: the tick.** It fires every 2000 ms, lists and migrates every run file, and
runs under each run's lock. Today it does, per active run, one exit-file read and at most one
`tmux has-session` per pass, plus at most one dispatch. After: per active run, one exit-file read per running
record (at most `maxParallel` = 4), still at most one `has-session`, and dispatches until `maxParallel`
records run; attempts are bounded by the remaining `maxStepsPerRun` (tick step 3). Each
dispatch costs what it costs today: a cached catalog, one runner request (10 s timeout,
brokerClient.ts:14), file writes, one `tmux new-window`. A gateway costs a record and, for a join, one small
file read per branch and one write. The extra work comes from the brief's own tick rules ("within one
tick"); the alternative is at most one dispatch per run per tick, which starts B one tick (2 s) after A and
breaks the first acceptance scenario. The 10 s timeout is per request, and a run's dispatches in one pass
are awaited one after the other: a broker that answers each request just inside the timeout holds a run for
up to (remaining step budget) x 10 s in one pass. From an empty history at the defaults (`maxStepsPerRun` 30)
that is about 300 s in the worst case (estimated, not measured). It needs an error-edge loop of agent steps the
broker answers `none`; without `none` answers the bound is `maxParallel` x 10 s (about 40 s). Other runs in
the pass and user actions under the run lock wait; timer ticks during the pass are skipped. A broker timeout
fails the run at the first timeout. Before this round the same loop asked once per tick and reached the same
step limit over 30 ticks; the Parallel scenario "an error-edge loop A <-> B" pins the one-tick bound. The migration predicate is a few key checks per run.
An old run is written back once, on the first read after deploy (61 writes, once). The web polls read the same
routes with the same cost: `currentStepNames` walks the history like `currentStepName` did.

### Boundaries

- Touched: **server** (engine, requests, fsm, migrations, config, api, interfaces, fakes), **shared**
  (types, api, validate, variables), **web** (React app), **config.json**, **README.md**, **PLAN.md**, and
  the stored run shape under `data/runs` (migrated at read, as every earlier round did). All are named in the
  brief.
- Not touched: **broker** (same requests, more of them at once, keys stay unique per record), **bin/**,
  **harness adapters**, **executor**, **script runner**. No new route, no auth plane, no new process.

### New reads and writes across a boundary

| Read or write | When it fails | When it is slow | Log record | Next attempt |
|---|---|---|---|---|
| Several runner requests to the broker in one tick (network, loopback) | a refusal: run failed `broker refused step "X": ...`; unreachable: run failed with the client's error. Siblings stop (`run failed: <reason>`), the session is killed (C1); the run page shows the error banner | the run's lock is held up to 10 s per request, up to the remaining `maxStepsPerRun` requests (tick budget); the run's other dispatches and the next runs in the pass wait; the UI shows the run as running | `[engine] run <id>: run failed: <reason>; marked <n> running step(s) failed` (C11); the client's own timeout text in `run.error` | none automatic; Re-run from the Runs tab |
| Broker attempt reports for stopped siblings (`cancelled`) | nothing visible; best effort as today | not awaited | `[engine] run <id>: report for step <i> failed:` (engine.ts:332) | none (as today) |
| tmux `new-window` for each parallel dispatch | run failed `could not start step: <tmux error>`; siblings stopped, session killed | each call has the executor's timeout; holds the run lock | the C11 line | Re-run |
| tmux `kill-session` on a branch failure | records still marked failed; `run.error` gets `could not kill the run's session: ...` as cancel does; windows may keep running | holds the lock for the kill | the C11 line | kill by hand: `tmux kill-session -t wf-<id>` (shown by the attach command); the tick ignores failed runs |
| Join: read each branch message file, write `<index>-<join>.md` (disk) | missing file or no message: empty body under its heading (C10); other errors: run failed `join "<name>": could not write its message: <error>` | negligible, small files, under the lock | the C11 line | Re-run |
| `run.json` migration write-back (disk) | the run is still served; the next read migrates again | once per old run | `[store] could not write back migrated run <id>: <message>` (store.ts:134, existing) | the next read retries |
| `config.json` `maxParallel` | server refuses to start: `Invalid config file ...: maxParallel must be an integer >= 1 (got X)` | — | the thrown startup error | fix config.json and restart |
| `onRequest` hook per raised request | logged, never fails the run | detached | `[engine] run <id>: onRequest hook failed:` (existing) | none; the inbox lists the request |
| Web polls of GET /runs and GET /runs/:id (new fields) | the page shows its poll error as today | as today | — | the next poll |

### Waves

Sequential where a wave changes a shared type, parallel when the files are disjoint. Each wave: branch from
`feat/parallel-steps`, commits each green (`npm test; echo $?` prints 0; `npm run typecheck` exits 0;
`simplify` before each commit), push, draft MR to `feat/parallel-steps` with `glab mr create --draft
--target-branch feat/parallel-steps`, merge when reviewed. Never start or restart the server in
`/Users/cubicme/work/rails` (it drives this run); tests use temp dirs.

```
10.0 PLAN.md -> 10.1 run shape -> 10.2 gateways (server) -> 10.3 gateways (web)   } in parallel
                                                         -> 10.4 parallel engine   }
                                                         -> integration, final MR to main
```

#### Wave 10.0, the plan (coordinator, 1 file)

PLAN.md: this section at the end. Commit `docs: plan round 10, parallel steps` on `feat/parallel-steps`.

#### Wave 10.1, the run shape (no behaviour change; ~26 files)

The run keeps one step in flight; only the shape changes. The engine dispatches the head entry when nothing
runs, as `pendingStepId` did; `from` is recorded and the previous step comes from it.

- shared/types.ts: `PendingStep`; `StepRecord.from`, `joined`; `Run.pending`, `Run.joins` (both always
  present); the three old fields removed.
- shared/api.ts: `currentStepNames: string[]`; `openRequest` doc (C8).
- server/migrations.ts: `isLegacyRun` true when `!Array.isArray(run.pending)` or any of `pendingStepId`,
  `pendingAnswer`, `pendingRetry` is a key, or `joins` is not an object; drop the `'pendingAnswer' in run`
  test (398) and the re-insert (631). The round-10 step runs last: `pending` from the three keys (null ->
  `[]`; else `[{ stepId, answer?: pendingAnswer, retry?: pendingRetry }]`), `joins: {}`, both placed after
  `status` with `withKeyAfter`; the three keys deleted. A new-shape run returns the same reference.
- server/engine.ts: `start` writes `pending: [{ stepId: initial }]`, `joins: {}`; `finishStep` / `noRunner` /
  `endRun` / `dispatch` / `advance` / `cancel` over `run.pending` (head entry); records get `from`;
  `previousOf(run, entry)` with the fallback; retry entry keeps `answer` (C3).
- server/requests.ts: `answerRequest` pushes `{ stepId, from: asking.index, answer }`; `declineRequest`,
  `cancelOpenRequest` drop the entry's answer; `continuationOf(run, entry)`; one-open rules kept for now.
- server/continuation.ts: header comment only.
- server/interfaces.ts: docs of `start`, `answer`, the tick's pending paragraphs.
- server/api.ts: `currentStepNames(run)`.
- web/src/pages/RunDetailPage.tsx, web/src/answer.ts (`openRequests`), web/src/flow/convert.ts
  (`runStepStates`), web/src/components/RunsTable.tsx.
- Tests: server/migrations.test.ts (335, 364-392, 920-938 and the new cases), server/engine.test.ts (27
  tests touch the old fields), server/requests.test.ts, server/api.test.ts (81, 105, 207, 211, 663, 799,
  996), server/store.test.ts (55, 59, 221, 368; 382 "reading new-shape items never writes" must stay
  green), server/journeys.test.ts (280, 407, 751); web/src/flow/convert.test.ts (197-210),
  web/src/components/RunsTable.test.tsx, web/src/answer.test.ts, web/src/pages/RunDetailPage.test.tsx
  (55, 59), web/src/App.test.tsx (35, 39), web/src/rerun.test.ts (35, 39), web/src/rerun.journey.test.tsx
  (47, 51, `summary()` 55-65), web/src/artifacts.journey.test.tsx (45, 49). Web fixtures are not
  type-checked (gap 14): grep `pendingStepId|pendingAnswer|pendingRetry|currentStepName` until it is empty.

Done when: the suite is green with the same number of tests or more; the migration cases below pass; a copy
of the paused run `bafe0777` read through `migrateRun` has `pending: [{ stepId: <Reviewer> }]`.

#### Wave 10.2, gateways in the server (serial; ~14 files)

Splits and joins work, one step at a time: a split pushes every target, the head entry runs, the join waits
for every arrival.

- shared/types.ts: `StepKind` + `split`, `join`.
- shared/validate.ts: `stepProblems` accepts gateways (no model, dispatch or script checks) and the kind
  message becomes `it must be agent, script, split or join`; split: `"X" is a split and needs at least two
  outgoing edges.` and `"X" is a split; every edge from it must be "always".`; the single-`always` and
  "always must be the only edge" rules skip splits; join (new incoming check): `"X" is a join and needs
  incoming edges from at least two steps.` and `"X" is a join and needs exactly one outgoing edge, and it
  must be "always".`; initial: `"X" is a join and cannot be the initial step.`; bindings:
  `"X" is a <kind> and binds nothing; remove its bindings.`
- shared/variables.ts: `bindableFields('split' | 'join')` -> `[]`.
- server/migrations.ts: `isStepKind` accepts the four kinds.
- server/interfaces.ts: `Transition`, `Fsm.transition` doc.
- server/fsm.ts: `next` returns `targets: [one]`; a split returns every outgoing edge in edge order.
- server/testing/fakes.ts: `FakeFsm.transition` with the new shape and the split rule; drop `error` edges
  before rules 2 and 3 like the real one (gap 9).
- server/engine.ts: `arrive` (joins), gateway dispatch, the join message (decision 5, C10), `previousOf`
  through splits (C2), `stepPrompt` 404 for gateways. Decision 8 lands here too, because a split makes a
  branch end while its sibling is pending: `done` ends only the branch; when nothing runs, nothing is pending
  and no request is open, the run is done (`joins` empty) or failed `stuck: ...`. The old fallback "run has
  no pending or running step" goes.
- server/api.ts: prompt route 404 for `kind !== 'agent'`.
- Tests: shared/validate.test.ts (164-169 message and one test per rule; a valid split/join workflow ->
  []), shared/variables.test.ts, server/fsm.test.ts (the 8 `to(...)` assertions become `targets`),
  server/engine.test.ts, server/api.test.ts, server/migrations.test.ts (a gateway record is not legacy).

Done when: the serial gateway tests below pass.

#### Wave 10.3, gateways in the web (parallel with 10.4; ~12 files, web only)

- web/src/components/StepPanel.tsx: kind select `agent`, `script`, `split`, `join`; a gateway shows no
  model, effort, personal, interactive, dispatch or script field and no bindings; help lines: "A split
  starts every outgoing step at once." / "A join waits until every incoming step has arrived, then writes
  one message with all of theirs." For agent and script steps, decision 9: "Variables from parallel steps
  merge in the order they finish; the last one wins. A `cwd` a step sets applies to every later step, its
  parallel siblings too."
- web/src/flow/convert.ts: `connectionToEdge(connection, id, existing, sourceKind)`: a split source always
  gets `always`; `nodeToStep` writes `model: ''`, `dispatch: ''`, `script: ''` and no effort, personal, needs
  or bindings for a gateway (the node keeps its data while editing).
- web/src/pages/WorkflowEditorPage.tsx: `onConnect` passes the source node's kind.
- web/src/flow/StepNodeView.tsx: `.step-node.gateway` class; kind badge only.
- web/src/components/EdgePanel.tsx: `always` help: "The step's only edge apart from error. Every edge of a
  split is always."
- web/src/components/HistoryItem.tsx: Prompt and Log only for agent (with a runner) and script records; a
  join record shows Message (by `messageArtifact`).
- web/src/styles.css: `.badge.kind-split`, `.badge.kind-join`, `.step-node.gateway`.
- Tests: web/src/flow/convert.test.ts, web/src/components/StepPanel.test.tsx (105-108 keeps the script case),
  web/src/components/HistoryItem.test.tsx.

Done when: the web gateway tests below pass.

#### Wave 10.4, the parallel engine (parallel with 10.3; ~12 files, server, shared docs, README)

- server/engine.ts: `running(run)`; the tick of the contract (finish, act, dispatch, settle, announce);
  `failRun`; `answer`, `decline`, `pause` rules; `withRequestRun` async.
- server/requests.ts: several open requests; `raiseRequest` keeps the status; `openRequest` checks
  "not terminal" instead of "waiting"; `cancelOpenRequests` cancels every one; `openRequestsOf`.
- server/config.ts, config.json: `maxParallel` (default 4).
- server/interfaces.ts: the tick doc, `AppConfig.maxParallel`, the requests doc.
- shared/types.ts: docs of `RunStatus`, `Run.requests`, `Artifact.producedBy`.
- server/engine.test.ts: `finishAt(runId, index, code, output?)` beside `finishCurrent`; the `AppConfig`
  literal (33-39) gains `maxParallel`.
- server/requests.test.ts, server/config.test.ts (36, 123 compare the whole config), server/api.test.ts
  (currentStepNames with two running), server/journeys.test.ts (team-solve).
- server/executor.test.ts: one test against real tmux, two steps of one run at once (added after the first
  review; the executor itself is unchanged, gap 13). It proves at the process boundary what the engine tests
  prove with the fake executor.
- README.md: the two kinds, the join message, decisions 6 to 12, `maxParallel` in the settings list (235),
  a failed run's session is killed like a cancelled one (line 109; C1), shared ledger files (owner note),
  the requests paragraph (189, 207: "at most one open request" goes; a waiting run is one with nothing left
  to run).

Done when: the parallel tests and the journey below pass.

#### Integration (coordinator)

Merge 10.3 and 10.4 into `feat/parallel-steps`; `npm test; echo $?` prints 0; `npm run typecheck` exits 0;
open the final draft MR `feat/parallel-steps` -> `main`. Before the merge is pulled into
`/Users/cubicme/work/rails`, copy its `data/runs` aside (gap 16).

### Acceptance scenarios (the tests cover each one)

#### Validation (shared/validate.test.ts; api.test.ts)

- Given a split with one outgoing edge, when validated, then the problem says it needs at least two.
- Given a split with an `outcome`, `fallback` or `error` edge, then the problem says every edge must be `always`.
- Given a split with two `always` edges, then no "at most one always" and no "only edge" problem.
- Given a join with incoming edges from one step (one or two edges), then the problem says it needs two steps.
- Given a join with zero, two, or one non-`always` outgoing edge, then the problem says exactly one `always`.
- Given a join as the initial step, then the problem says it cannot be the initial step.
- Given a gateway with a binding, then the problem says it binds nothing.
- Given a gateway with blank model, dispatch and script, then no model, dispatch or script problem.
- Given an unknown kind, then the message lists agent, script, split or join.
- Given Plan -> split -> A, B -> join -> Solve -> Test, then `validateWorkflow` returns [].
- Given that workflow, when POST /api/workflows, then 201 and it reads back with the kinds; given a split
  with an outcome edge, then 400 with the split problem.

#### Fsm (server/fsm.test.ts)

- Given a split with edges e1, e2, e3, when it transitions, then `next` with three targets in edge order.
- Given an agent step and each of the six rules, then `next` carries exactly one target (today's cases).
- Given a join with one `always` edge, then `next` with that one target.

#### Migration (server/migrations.test.ts, store.test.ts)

- Given an old run with `pendingStepId` and `pendingAnswer`, when read, then `pending: [{ stepId, answer }]`,
  `joins: {}`, the three keys gone, records untouched, and `pending` and `joins` follow `status`.
- Given an old run with `pendingStepId` and `pendingRetry`, then `pending: [{ stepId, retry }]`.
- Given an ended old run (`pendingStepId: null`), then `pending: []`.
- Given a pre-round-5 run (no `pendingAnswer`), then the same new shape and no `pendingAnswer` key.
- Given a new-shape run, then the same reference, and the store writes nothing.
- Given a record of kind `split` or `join`, then it is not legacy and keeps its kind.
- Given a run saved before this round with `pendingStepId` set (status paused), when it is read and
  resumed, then it has one pending entry and `joins: {}`, and the next tick dispatches that step.

#### Run shape, serial (server/engine.test.ts, 10.1)

- Given a new run, then `pending` is `[{ stepId: initial }]` and the first record has no `from`.
- Given A -> B, when A finishes, then B's record has `from` = A's index and its prompt names A as previous.
- Given a continuation, then its record's `from` is the asking record and its previous step is the asking record.
- Given a capacity retry, then the entry carries `retry` and the failed record's `from`, and the retry
  record's previous step is the failed attempt's previous step.
- Given a capacity failure of a continuation, then the retry entry keeps `answer` and the retry prompt has
  the answer (C3).
- Given a run read from before this round with an entry without `from`, then the previous step is the last
  finished record (today's rule).
- Given any run, then GET /api/runs gives `currentStepNames` with the running step, or the pending step, or [].

#### Gateways, serial (server/engine.test.ts, 10.2)

- Given Plan -> split -> A, B, when Plan succeeds, then the split's record is succeeded, exit 0, started =
  finished, no runner, no prompt, `from` = Plan, and A and B are pending in edge order.
- Given A's and B's prompts, then each names Plan as previous step (C2).
- Given the split's record, then GET .../prompt answers 404 and GET .../log answers ''.
- Given A finished and B not yet, then `joins[join]` has one arrival and the join is not pending.
- Given both arrived, then the join record has `joined` [A, B] in incoming-edge order and `messageArtifact`
  `<index>-<slug(join)>.md`, whose text is `## A (#i, outcome none)` + A's message, then the same for B;
  Solve is pending with `from` = the join.
- Given Solve's prompt, then the previous step is the join, and the artifacts list holds A's, B's and the
  join's message files.
- Given a branch that reaches the join with an outcome, then the heading says `outcome <label>`.
- Given a branch whose `none` record took an error edge into the join, then its heading has an empty body.
- Given gateways count toward `maxStepsPerRun`, when a gateway would pass the limit, then the run fails
  `step limit reached`.

#### Parallel (server/engine.test.ts, requests.test.ts, api.test.ts, 10.4)

- Given Plan -> split -> A, B -> join -> Solve, when Plan succeeds, then within one tick A and B are running
  in two windows of the run's session, with two broker requests (keys `<run>/<i>`), each with Plan as previous.
- Given A finished and B still runs, when the tick runs, then the join has one arrival, Solve is not pending,
  the run is running.
- Given both finished, when the tick runs, then the join record is in the history, its message lists A then B
  with their outcomes, and Solve is dispatched with the join as previous step.
- Given A and B finished in the same tick, then both are finished before any consequence (C5), and the join
  fires in that tick.
- Given A failed and B succeeded in the same tick, then B keeps `succeeded`, exit 0 and its `succeeded` broker
  report, and only then the run fails on A (C5).
- Given a join whose message cannot be read (a branch message is not a readable file) or written, then the run
  fails `join "Join": could not write its message: <error>`, a running sibling is failed `run failed: ...`,
  the session is killed, no join record and no step after it, and one log line is written.
- Given A fails with no error edge while B runs, then the run is failed, B's record is failed with
  `run failed: step exited 1`, B is reported to the broker as `cancelled`, the session is killed, `pending`
  and `joins` are empty, and one log line is written (C11).
- Given a serial step fails with nothing else running, then the session is killed too (C1); its `log.txt`
  is still served by the log route. Given a run ends done, then the session is kept.
- Given A's broker answer is `none` and A has an error edge, then the error edge is taken and B keeps running;
  without an error edge, the run fails and B stops.
- Given A asks while B runs, then a request is open and the run is running; when B finishes and nothing is
  pending, the run is waiting; when the request is answered, A continues on its session (`from` = the asking
  record) and the run is running.
- Given A and B both ask, then two requests are open and the `onRequest` hook ran once for each; answering
  one leaves the run running with the other still open; answering both continues both.
- Given a request is open and B still runs, when the request is answered, then the continuation is pending
  and dispatches next tick while B runs (answer while running).
- Given a request is open while B runs, when it is declined, then the run fails `request declined: <title>`,
  B stops, the session is killed (C7).
- Given two open requests, when the run is cancelled, then both are cancelled, `pending` and `joins` are empty.
- Given B ends on a step with no outgoing edges and never reaches the join, when nothing is left, then the run
  is failed `stuck: join "Join" waits for "B"`.
- Given a branch ends on a step with no outgoing edges and no join waits, then the run is done once the other
  branch ends.
- Given `maxParallel` is 1, then B is dispatched only after A finishes.
- Given an error-edge loop A <-> B whose broker answer is always `none`, `maxParallel` 2 and `maxStepsPerRun` 7,
  when one tick runs, then 7 runner requests and 7 failed records are made and the run fails `step limit reached`.
- Given `maxParallel` is 1 and A sets `VARS: {"cwd": "<dir>"}`, then B runs in `<dir>` (decision 9).
- Given A and B both set `x`, B finishing first, then `x` holds A's value (last writer wins).
- Given A and B running and pause requested, then nothing new is dispatched; the run stays running until both
  finish, then is paused with Join pending (a gateway does not fire during a pause either); resume fires Join
  and dispatches Solve.
- Given pause is requested and a request opens with nothing else left, then the run is waiting; pause answers
  409; the answer makes it running and the next tick makes it paused (C4).
- Given A waits on a capacity retry with a future deadline and B is pending, then B dispatches and the run is
  running; after the deadline the retry dispatches.
- Given A and B running, then GET /api/runs gives `currentStepNames` ["A", "B"]; with B finished and Solve
  pending, ["A", "Solve"].
- Given `maxParallel` absent, then the config has 4; given 0 or 1.5, then the server refuses to start with
  the `maxParallel` problem.

#### Executor, real tmux (server/executor.test.ts, 10.4)

- Given two steps of one run dispatched at once, then both run in their own live window of the run's session
  at the same time; when A ends, only A's exit file exists and B still runs; killing the session stops B, which
  writes no output and no exit file.

#### Journey (server/journeys.test.ts, 10.4)

- Given the team-solve workflow (Plan script -> split -> Ideate A on one model and Ideate B on another ->
  join -> Solve agent -> Test script) through the real store, fsm, API and broker, when the run goes to the
  end, then both ideator prompts name Plan as previous; the join message holds both ideator messages in edge
  order; Solve's prompt names the join as previous and lists both ideator messages as artifacts; the run
  ends done.

#### Web (10.1 and 10.3)

- Given a run with two pending entries, then `runStepStates` marks both steps pending.
- Given a split source with one edge, when a second connection is made, then the new edge is `always`; an
  agent source still gets `outcome` with label ''.
- Given a gateway node, when saved, then the step has blank model, dispatch and script and no bindings.
- Given the step panel on a split or a join, then no model, effort, personal, interactive, dispatch or script
  field shows, and the gateway help shows; on an agent step the decision 9 help shows.
- Given a split record in the history, then no Prompt and no Log button; given a join record, then a Message
  button.
- Given a run summary with `currentStepNames` ["A", "B"], then the runs table shows both; with an open
  request too, the "Waiting: <title>" link and the names.
- Given a running run with two open requests, then `openRequests` returns both and the run page shows two
  waiting banners with an answer form each.
- Given two retry entries, then the run page shows two retry banners.

### Out of scope

Nested fan-out is allowed at runtime but not validated. No rework or resume-at-step. No done checks
(targets). No per-branch artifact folders. No auto layout in the editor. No per-window kill in the executor. No
re-registration of an artifact a later step appends to (a shared ledger keeps its first entry in the list).

## Tools and calls

A step can call a tool: a workflow its run's context lists. The call starts a child run; the step
continues with its result.

- `shared/calls.ts` (pure, server and web): `MAX_CALL_DEPTH`, `findTool`, `lineage`, `callableTools`,
  `toolView`, `openCalls`, `workingCalls`, `openCallViews`.
- `server/calls.ts` (pure over Run, like requests.ts): `makeCall`, `answerCall`, `deliver`, `childOutcome`,
  `releaseCalls`, `callerAction`.
- `server/continuation.ts` owns `continuationOf`; the continuation is a union of an answer and a call result.
- `server/engine.ts`: `syncCalls` (calling side, in `advance`), `syncCaller` (child side, in `tickRun`),
  `endRun` releases open calls. Each run writes only its own record.
- `server/fsm.ts`: `CALL` and `ANSWER` lines; the `# Tools`, `# Open calls`, `# Call result` and
  `# Your caller` prompt sections.

