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
