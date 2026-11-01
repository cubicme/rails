# rails workflows

Local runner for agent workflows. A workflow is a finite state machine drawn in a
React Flow editor. Each step is either an agent step (a plain-text dispatch given to an
agent such as Claude Code or Codex) or a script step (bash). A run walks the machine inside
its own tmux session, one window per step, so you can attach and watch.

## Run

```
npm install
npm run dev        # API on :3001, UI on :5173
```

Open http://localhost:5173. To run a second checkout beside the first one:
`PORT=3191 npm run dev:api` and `API_PORT=3191 WEB_PORT=5191 npm run dev:web`.

1. **Contexts**: name, working directory, and free text about the project.
2. **Workflows**: draw steps and edges, pick the initial step, save.
3. **Runs**: choose workflow + context, write the request, start.
4. **Inbox**: answer the steps that asked for something. See [Inbox and requests](#inbox-and-requests).

Inspect a live run with the attach command shown on the run page:

```
tmux attach -t wf-<run id>
```

## Domain

- **Agent**: a harness that runs steps (claude, codex). Each agent lists the drivers, the efforts
  and the models it provides in `config.json`. A model belongs to exactly one agent.
- **Driver**: how an agent's CLI runs a step. `batch` runs it to completion (`claude -p`,
  `codex exec`); `interactive` runs it in the step's tmux pane (claude only).
- **Context**: the stored seed of a run: a working directory and project text.
- **Workflow**: steps and edges. An edge has a rule: `always` (the step's only edge),
  `outcome` with a label, `fallback` when no outcome matched, or `error` when the step exited
  non-zero. Saving validates the workflow against the agent catalog, so a step cannot name a
  model or effort its agent does not provide.
- **Run variable**: an input a workflow declares (name, type, default). A step field can be
  bound to one. See [Run variables](#run-variables).
- **Run**: snapshots of the workflow and context, the request, the variable values it started
  with, and the live run context: variables and artifacts. Each step record keeps the context it was dispatched with, the
  protocol it was given, the prompt (agent steps) and the report it answered with.
- **Request**: what a step asked for when it ended with an `ASK:` line. It lives on its run. While it
  is open the run is `waiting`. The answer goes back to the step that asked.

## How steps talk to each other

Every step gets the project text, the working directory, the run request, the previous step's
name, outcome and message, the variables, the artifacts so far, and the reporting rules. Agent
steps get all of this as a prompt; script steps get it as environment variables
(`WF_REQUEST`, `WF_CWD`, `WF_VAR_<KEY>`, `WF_VARS_JSON`, `WF_ARTIFACTS_DIR`, `WF_ARTIFACTS_JSON`).

A step answers with up to three lines at the very end of its output:

```
OUTCOME: <label>          # which outcome edge to take; required when a step has 2+ outcome edges
VARS: {"pr": "431"}       # variables for later steps
ASK: <question>           # instead of OUTCOME: wait for an answer, then continue this step
```

- If a line occurs more than once, the last one counts. A blank line value means the line is absent.
- `ASK: <one-line question>` asks for a free-text answer.
  `ASK: {"title": "<question>", "options": ["works", "broken"], "to": "user"}` offers choices.
  `options` and `to` are optional; `to` defaults to `user`. Invalid JSON after `ASK:` becomes the question.
- With `ASK`, the engine ignores `OUTCOME` but applies `VARS`. The step's final message is the body of
  the request: write what to check above the lines.

- The reserved variable `cwd` moves all later steps into that directory, for example a worktree.
- Run variables are in the same list, so a step can change one with `VARS:` and a later step
  bound to it uses the new value.
- **Artifacts are files.** Every run has an artifacts directory. A step saves files there and they
  are registered and listed for every later step. Each step's final message is saved there too,
  as `<index>-<step>.md`, so a reviewer can read a plan written three steps earlier.
- Pause takes effect at the next step boundary. Cancel kills the tmux session and cancels an open request.
- A failed run has a Re-run button, on its row and on its page. It opens the Runs tab with
  Start a run filled from that run: workflow, context, request and start variables. Nothing starts
  until you press Start. Start uses the workflow as stored now; the form shows its current version.
  Start variables the workflow no longer declares are left out, and new ones take their default.
  When the run's workflow or context was deleted, the form says so and picks the first one.
  The failed run is not changed.
- `maxStepsPerRun` in config.json stops runaway loops.

### Model capacity retries

When Codex exits with a terminal model-capacity error, the engine retries the step up to three times.
The delays are 30, 60 and 120 seconds. Each retry keeps the same agent, model, effort and driver.
If the failed session can resume, the retry continues that session. Otherwise, it starts a new session with the task context.
The prompt tells the agent to inspect existing work and avoid repeated external actions. Retries cannot guarantee exactly-once external actions.

The run stores the retry count and deadline, so a server restart keeps the schedule.
Pause and Cancel work during the delay. Resume keeps the original deadline.
Each attempt has separate logs and a history record. The run page shows the pending retry and its earliest start time.
Retries count toward usage and `maxStepsPerRun`.

The Codex adapter detects the terminal `turn.failed` event in the step log.
It accepts the exact capacity message, or `server_overloaded` when the event includes that code.
Warnings, failed tool commands, ordinary errors and lost sessions do not trigger retries.
After the last retry fails, the engine takes the workflow's error edge. Without an error edge, the run fails with the capacity message.
The engine preserves artifacts from capacity failures but ignores their partial `VARS`, `ASK` and `OUTCOME` reports.

The policy lives in `server/retries.ts`. The engine schedules and dispatches retries through its normal tick loop.
Existing failed runs stay failed; this policy applies when a running step finishes.

## Run variables

A workflow declares the variables a run exposes. Each one has a name, a type and a default:

| Type     | Values                                   | Binds          |
|----------|------------------------------------------|----------------|
| `string` | any text                                 | dispatch, script |
| `agent`  | a configured agent id                    | agent          |
| `model`  | a model of some agent, or empty (default) | model          |
| `effort` | an effort level, or empty (default)      | effort         |

- The start form asks for each variable, prefilled with its default. The run records the values
  as `run.variables` and adds them to its variables next to `cwd`.
- A step field bound to a variable ignores its own value. At dispatch it takes the variable's
  current value. The editor and the step nodes show a bound field as `$name`.
- Saving checks bound steps with the defaults. Starting a run checks them with the given values,
  and refuses an unknown variable or a value its type does not allow (400 with problems).
- At dispatch the engine checks the resolved step again. If a step set a value that the bound
  step cannot use, the run fails with `step "X" cannot be dispatched with the current variables`.
- Names use letters, digits and `_`, are unique ignoring case, and `cwd` is reserved. The editor
  renames a variable when you press Enter or leave its name field, and moves the steps bound to it
  along. It refuses a name that breaks these rules and keeps the old one.
- When a step's agent is bound, its model and effort menus offer what the variable's default agent
  offers. Text variables are edited in a multi-line field, so a bound script keeps its lines.
- **Extract to variable**, next to each literal field in the step panel, declares a variable from that
  field in one click: the field's type, its current value as the default, and the name
  `<step>_<field>` (the step name lowered, other characters turned into `_`, a counter when taken:
  `planning_effort`, `code_review_dispatch`, `planning_effort_2`). The field is bound to it right away.

Example: "easy task - orbit" and "Simple task - orbit" differ only in Planning's effort. As one
workflow, press "Extract to variable" next to Planning's effort: that declares `planning_effort`
(type `effort`, default `medium`) and binds Planning's effort to it. A hard task picks `xhigh` in the start form. A reviewer can also report
`VARS: {"planning_effort": "max"}` before it sends the run back to Planning.

## Inbox and requests

A step that cannot finish without you (a test on a device, a decision, a review) ends with `ASK:`
instead of `OUTCOME:`. Then:

1. The run goes to `waiting`. No process stays alive and no transition is taken.
2. The **Inbox** page (open count in the nav) lists every open request across runs, newest first:
   workflow, context, step, question, age, and the asking step's message. The run page shows the
   same form in a "Waiting for you" banner.
3. **Answer** picks an option (when the step offered some) and optionally adds text, or gives the
   free text. The run dispatches the asking step again as a *continuation*. It reports as usual, or asks again.
4. **Decline** fails the run with `request declined: <question>`. Cancelling the run cancels the request.

A continuation keeps the asking step's agent, driver, model and effort. It does not go through the
allocator, but usage is still counted. It **resumes** the agent's session when the adapter captured a
session id, the driver has a `resume` template, and the run's `cwd` did not change. Then its prompt has
only the answer and the reporting rules. Otherwise it starts **fresh** with the full prompt, the previous
step's message and the answer. A script step runs its script again with `WF_ANSWER`, `WF_ANSWER_OPTION`,
`WF_REQUEST_TITLE` and `WF_REQUEST_JSON`.

A run has at most one open request. Pause and resume answer 409 while a run waits; answer the request.
There are no timeouts.

The message a step writes above its `ASK:` line is read by someone with ADHD. The `How to finish`
section of the prompt tells every agent to shape it after the i-have-adhd rules: the one thing to do
first, numbered steps of one bounded action each (at most five), exactly what to report back, a time
estimate in concrete units, one line on what works and one on what is unverified, and no preamble,
recap or tangent.

**Other responders and notifications.** `POST /api/requests/:id/answer` with `{ "option": "works", "text": "" }`
answers from anywhere. `GET /api/requests?status=open|answered|all` lists requests. The optional top-level
`onRequest` in config.json is a bash line that runs detached each time a step asks, with `WF_RUN_ID`,
`WF_REQUEST_ID`, `WF_REQUEST_TITLE`, `WF_STEP_NAME` and `WF_WORKFLOW_NAME`. It runs after the run is
saved, so it can read the request through the API. A failing hook is logged and never fails the run.

```json
"onRequest": "terminal-notifier -title \"$WF_WORKFLOW_NAME\" -message \"$WF_REQUEST_TITLE\" -open http://localhost:5173/inbox"
```

## Agents and models

`config.json` holds, per agent, the label, the drivers with their command templates, the default
driver, the efforts it accepts and the models it provides. No permission flags are passed, so each
CLI runs with your own defaults (`~/.claude/settings.json`, `~/.codex/config.toml`).

```json
"claude": {
  "drivers": {
    "batch":       { "command": "claude -p ... {model_args} < \"{prompt_file}\" | tee \"{log_file}\"",
                     "resume":  "claude -p ... {model_args} --resume \"{session}\" < \"{prompt_file}\" | tee \"{log_file}\"" },
    "interactive": { "command": "claude-step ...", "resume": "claude-step ... --resume \"{session}\"" }
  },
  "defaultDriver": "batch",
  ...
}
```

- `drivers` is keyed by `batch` and `interactive`. `command` runs a step; the optional `resume`
  continues a session and must contain `{session}`. `defaultDriver` names one of the drivers. The
  round-4 `command` key is refused with a message that points at `drivers`.
- Placeholders: `{prompt_file}`, `{log_file}`, `{last_message_file}`, `{cwd}`, `{model_args}`, and
  `{session}` in resume templates. A session id that is not `[A-Za-z0-9_-]+` is never put in a command.
- A step picks a driver from its agent's drivers, or leaves it on the agent's default. When a
  fallback agent serves the step and does not offer that driver, it uses its own default.
- The claude batch driver reads its session id from the stream-json log; codex runs with `--json` and
  reads `thread_id` from `thread.started`. `codex exec resume <id> -` continues a codex thread.
- A step picks a model and an effort from its agent's lists, or leaves them on the agent's default.
- The adapter renders them into the `{model_args}` placeholder: claude gets `--model` and
  `--effort`; codex gets `-m` and `-c model_reasoning_effort=...`.
- When the allocator substitutes a fallback agent, the model is dropped (it belongs to the other
  agent) and the effort is kept only if the fallback lists it.
- Weekly quota and fallback live in the same file; usage is counted per dispatch in `data/usage.json`.

### The interactive claude driver

A claude step with `driver: interactive` runs the interactive `claude` CLI in the step's tmux window,
not `claude -p`, so the agent gets the interactive tool set (the `Artifact` tool above all, which
`claude -p` never has). It is opt-in per step; the default is `batch`.

- The command template in config.json names `claude-step`, the wrapper in `bin/`, with no path.
  The adapter puts the repo's `bin/` first on `PATH` and gives the wrapper the server's node binary.
  So the template must start with a simple command, not with `(`, `{` or `if`.
- The wrapper installs two hooks (`bin/claude-stop-hook.mjs`) through `--settings`. When claude
  finishes its turn, the Stop hook writes the final message to the step's `last.md`, the session id
  to the step's `session` file, and types `/exit` into the pane. The step log is the session
  transcript (JSON lines), added when claude exits.
- A PreToolUse hook denies `AskUserQuestion`: nobody watches the pane, so the model is told to end
  its turn with an `ASK:` line instead.
- If claude exits without a final message (a crash, an interrupt), the step fails.
- The wrapper removes the variables of a Claude Code session it was started from
  (`CLAUDECODE`, `CLAUDE_CODE_ENTRYPOINT`, ...). Otherwise claude starts as that session's SDK
  child, without `Artifact`.

Requirements and limits:

- The step's cwd must be under a folder that claude trusts. Otherwise the trust dialog stops the
  step until someone attaches and answers it.
- Permission prompts stop the step until someone attaches
  (`tmux attach -t wf-<run id>`, or the attach command in the UI) and answers.
- Cancel kills the tmux session, so the hook does not run and no message is written.

## Layout

```
shared/types.ts        domain model
shared/api.ts          HTTP contract
shared/validate.ts     workflow and context validation, used by API, engine and UI
shared/variables.ts    run variables: start values, step bindings, value checks and choices
server/interfaces.ts   module contracts
server/store.ts        JSON files under data/, with read-time migration of old shapes
server/allocator.ts    agent quota + fallback
server/agents/         catalog, claude, codex, script adapters
bin/                   claude-step wrapper and its hooks (interactive claude steps)
server/executor.ts     tmux
server/fsm.ts          prompt, protocol, report parsing, transitions
server/engine.ts       run lifecycle, artifacts, tick
server/requests.ts     the request rules of a run that asks (raise, answer, decline, cancel)
server/continuation.ts how an answered step runs again: pinned settings, resumed or fresh
server/hooks.ts        onRequest, run detached
server/api.ts          Express routes
web/                   React + React Flow UI
```

Tests: `npm test` (component tests, `*.test.tsx`, compile with `tsconfig.test.json`). Typecheck: `npm run typecheck`. Module plan and ownership: `PLAN.md`.
