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
