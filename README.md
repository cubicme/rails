# rails workflows

Local runner for agent workflows. A workflow is a finite state machine drawn in a
React Flow editor. Each step is either an agent step (a plain-text dispatch run by a model such as
Opus or GPT-6 Astra, through a CLI such as Claude Code or Codex) or a script step (bash). A run walks
the machine inside its own tmux session, one window per step, so you can attach and watch.

A separate service, the [broker](broker/README.md), owns every model, CLI and login. For each agent
step it picks the CLI and the login, and rails runs what it hands back.

## Run

**Upgrading to supervised execution?** Finish any active, paused or waiting runs and their tools
before switching versions. Runs that already failed will lose **Resume**. Review
[how older runs are handled](#runs-from-before-supervised-execution) before upgrading.

```
npm install
npm run dev        # API on :3001, broker on :3002, UI on :5173
```

Open http://localhost:5173. `npm run dev` starts three processes: the API (`dev:api`), the broker
(`dev:broker`) and the UI (`dev:web`). The UI reaches the API through `/api` and the broker through `/broker`.

To run a second checkout beside the first one:

```
PORT=3191 npm run dev:api
BROKER_PORT=3192 npm run dev:broker
API_PORT=3191 BROKER_PORT=3192 WEB_PORT=5191 npm run dev:web
```

The API finds the broker through `broker.url` in that checkout's config.json, not through `BROKER_PORT`,
so point it at `http://127.0.0.1:3192/broker`. To share the first checkout's broker instead, skip
`dev:broker` and leave out `BROKER_PORT`. A shared broker must run code at least as new as each server
that uses it, so update the first checkout too, and restart its broker after the update.

1. **Contexts**: name, working directory, and free text about the project.
2. **Workflows**: draw steps and edges, pick the initial step, save.
3. **Runs**: choose workflow + context, write the request, start.
4. **Inbox**: answer the steps that asked for something. See [Inbox and requests](#inbox-and-requests).

To add [pstack · Review loop](workflows/review-loop/README.md) to a running local instance,
run `npm run workflow:install`. It supports building a feature, applying review fixes, and
reviewing a change independently.

For parallel testing and review, install [Master Loop I](workflows/master-loop/README.md)
with `npm run master-loop:install`. [Master Loop II](workflows/master-loop-ii/README.md)
adds an architect for contested plans, rework and plan revisions. Install it separately
with `npm run master-loop-ii:install`.
[Master Loop III](workflows/master-loop-iii/README.md) lets reviewers and verifiers
ask the owner directly and apply the answer in the same step. Install it with
`npm run master-loop-iii:install`.

Every page but the workflow editor has a sidebar on the right. A page with a form puts it on top (start a
run on Runs, the context form on Contexts); under it is always the account usage. The editor keeps its own
panels and full height.

Runs live on a tmux server of Rails' own, not on yours: `tmux ls` in your own terminal does not list
them. The server is named `rails-<port>`, so a second instance on another port gets its own. `tmuxSocket`
in config.json sets another name. Each new run saves the server that it uses. Restart Rails under the same
user with the same tmux socket directory (`TMUX_TMPDIR`).

While Rails can reach the run's terminal, the run page shows an attach command. Copy it from the page.
It has this shape:

```
tmux -N -S <socket path> if-shell -F "<is this the same server, in this boot?>" "attach-session -t '<session id>'" \
  "display-message -p 'This terminal is gone: its server ended, or another one has its place.'"
```

It attaches only to the server and the session that Rails started, also when you run it much later.
When that server ended or another server has its place, it says so and attaches to nothing.

Steps do not depend on the terminal. Rails asks the step's own files and processes whether it runs, never
tmux. When the terminal cannot be reached, steps go on, end and are stopped as usual. See
[Execution and recovery](#execution-and-recovery) and [Terminals](#terminals-reconnect-and-rename).

## Execution and recovery

Rails runs steps on **macOS only**. The supervisor and the checks use the boot session of the Mac
(`kern.bootsessionuuid`), `ps` and file locks as macOS has them.

### How a step runs

- Rails saves each attempt of a step before it launches it. In the step's window,
  `bin/attempt-supervisor.mjs` claims the attempt, runs the command, and writes its result.
- A launch can arrive twice or late. The claim lets the work start once at most, and an attempt that
  Rails withdrew never starts. A launch that no supervisor claims is sent again after 5, 10, 20 and 40 s.
  When 40 s more pass without a claim, Rails withdraws it: it ends as never started, or it is found running.
  The run page says how many more launches Rails sends. A step that never started fails its run, and Rails
  does not try it again by itself: Resume of the failed run launches it again.
- The command runs only in the step's working directory, however late its launch arrives. The supervisor
  checks the directory once it holds the claim and starts the command in it. When it is gone, nothing runs,
  and the step fails with `could not start step: working directory does not exist: <dir>`. Restore the
  directory, then Resume. A window opens in the home directory when its own is gone; the command never does.
- Work time for usage limits counts from the claim, not from the launch.
- The run page and the Runs tab show each step that runs as **launching** (no supervisor claimed it
  yet), running or **stopping**. A step that ended without a result shows as **lost** or **never started**.
- Rails cannot make an effect happen only once. It starts each attempt once at most, but a step that runs
  again repeats its work and its outside effects, such as a push or a message.

### Stop and Cancel

- Cancel saves the stop first. The run then shows **stopping** with the steps that are still being stopped,
  until the process of each one is gone. Pause and Resume are disabled while the run stops. Cancel stays
  available, but not while a failure ends the run: that ending stops the same steps.
- The supervisor sends TERM, and KILL only to work that provably belongs to the step. When the supervisor is
  gone, or 10 s pass, Rails stops the step's proven processes itself, and checks again.
- Cancel answers within about 2.5 s with the run as it is then. The run is cancelled when every step ended.
- A saved stop does not by itself decide how a step ended. What counts is whether a stop signal reached it
  before it exited:
  - No signal was sent before it exited: it ended by itself and keeps its result, also when the stop was
    saved already. Exit 0 counts as done work, and Resume does not run it again.
  - A stop signal that Rails or the supervisor sent was taken before it exited: it was stopped. Resume runs
    it again.
  - A signal was sent in the same moment as the exit, or Rails began to send one and did not learn whether
    it arrived: it stays open whether the stop ended it. Rails keeps its real exit code, but does not count
    it as done work, so Resume runs it again. It may have done its work already: check its effects before
    Resume.
- Rails keeps the run's tmux session and its windows after Cancel, a failure or the end of the run, for a
  look at what happened. Rails never ends a session. A kept window holds its output in the server's memory
  until the server ends. Close the windows that you do not need yourself.

### Lost steps

A step is **lost** when it ended without a result. It has no exit code. A real exit 137 (a kill) is not a
loss: it keeps its code. The run page says how Rails knows that the main command of the step ended:

- `released`: its supervisor is gone, and no process with the step's mark is left.
- `reboot`: the step was claimed in an earlier boot of the Mac.
- `operator`: you confirmed that it ended.
- `no-process`: a run from before supervised execution, and no process names its step.

A lost step follows its `error` edge when it has one. Otherwise the run fails with a recovery point, and only
your Resume runs the step again.

**What a loss cannot exclude.** `released` and `no-process` say that the main command of the step ended,
and all of its work that Rails can see. A tool that an agent started in a process group of its own can
still run. macOS hides the environment of its own programs, such as `/bin/zsh`, from `ps`, so Rails cannot
see that such a tool came from the step. Before you press Resume on a lost step, or Re-run the workflow:

1. Look for processes that still work in the step's directory, for example with `lsof +D <directory>`.
2. End the ones that belong to the step.
3. Check what outside effects the step already had.

The run page reminds you of this before Resume and before its Re-run. Start a run shows the same caution
for as long as it is filled from such a run, also when it was opened from the Runs tab or a direct link.

### When Rails cannot tell

A step is **unknown** when Rails cannot tell whether it still runs. For example, its lock file was removed,
or a process listing failed. Then Rails changes nothing: no end, no transition, no replay. It checks again,
from every 2 s up to every 60 s. The run page shows the reason, since when, and the next check. To recover:

- When the reason names a cause, fix it. The next check then finds the step.
- When the last look found no process of the step, the page offers **Confirm it ended**. Before you use it,
  make sure that no process of the step runs anywhere. If one still runs, a second process can do the same
  work. The page sends the attempt and the version of the run that it showed
  (`POST /api/runs/:id/steps/:index/confirm-ended` with `{ "attemptId", "expectedUpdatedAt" }`).
- The offer comes from the last look. The request itself does not rely on it: Rails looks at the step
  again first, and decides on that fresh look. It answers 409 when the attempt or the version changed,
  while a launch may still arrive, when the fresh look finds the step alive, and when the fresh look cannot
  tell either (with its reason). When the fresh look proves how the step ended, that proof decides and your
  word adds nothing: a real exit such as 137 keeps its code, and a step whose supervisor is gone is lost by
  `released`. When the fresh look finds no process of the step but proves nothing more, a result that was
  already read stays, with its stop left open if that could not be settled. Only without any result is the
  step lost by `operator`.
  So a request can succeed when the page showed no offer, if the fresh look is clear, and it can be refused
  when the page showed one.
- Cancel still works. It stops what Rails can prove belongs to the step.

A step whose supervisor was killed while its command runs stays running, marked as orphaned, with the
reason. No result can be recorded for it any more. Cancel ends it.

### Terminals: reconnect and rename

The run page reads the terminal apart from the run (`GET /api/runs/:id/terminal`). A terminal that fails
to answer leaves the rest of the page working. The terminal is in one of these states:

- **connected**: the page shows the attach command.
- **disconnected**: Rails cannot reach the server now. The page shows the reason, since when, the next check,
  and **Reconnect** when that is safe. Reconnect (`POST /api/runs/:id/terminal/reconnect`) looks at once.
  When the socket file was removed but Rails' own server still runs, it makes that server listen again.
- **replaced**: another server listens at the socket path. Rails never types into it, opens nothing there,
  and repairs nothing. Reconnect answers 409. That other server is not Rails' and not this run's: leave it
  alone. A terminal of yours that was attached before the replacement still shows Rails' own server, if
  that still runs.
- **ended**: the server ended. Steps that ran there end by their own records.

**A launch that waits for the socket.** A tmux server that Rails did not make can answer at the run's socket
path, for example one that was made at another spelling of that path or moved there. Rails does not launch
into it, and its step waits with the reason on the run page. That server is not Rails': leave it alone. Do not
end it or touch its socket: ending it can leave its socket file in the way. Rails sends the launch again by itself
while it has launches left (five in all, see [How a step runs](#how-a-step-runs)), and the run page says how many.
A later one launches in Rails' own server once whoever runs the other server takes it away from that path.
After the last one Rails sends no more: unless one already sent starts the step, Rails withdraws it, the step never
starts and the run fails, also when the path is clear by then. Resume of the failed run then launches it again.
While the step waits, Cancel the run if it should not wait. After Cancel, the run page keeps the reason but no longer shows
a send count or time: Rails sends no more and withdraws the launch. One sent before can still start the step first, and Rails then stops it.

**Rename.** The run page header has **Rename**. The name is saved at once, and the Runs tab shows it in place
of the workflow name. Rails gives it to the tmux session once the terminal can be reached. Until then the
page says "saved; not in the terminal yet". The latest name wins: a late answer for an older name changes
nothing. A poll of the page does not overwrite a name that you are typing. Each saved change of the run's
terminal record (`terminal.json`) has a higher `revision` in the view, also after a restart. So the page keeps
the newer view when a reply of Reconnect or Rename arrives after a poll: a late reply does not bring back an
older name, a "not in the terminal yet" badge, a cleared problem or an older connection.

Rename and Reconnect never change the run, its version or its steps.

### Runs from before supervised execution

This upgrade is not backward compatible for failed runs. **Before you upgrade, finish all runs**, including
paused and waiting runs and their tools.

- A run that failed before the upgrade stays available for inspection: its page, logs and artifacts. Resume
  and Confirm it ended answer 409 on it, also when it has a recovery point. Use **Re-run** to start a new run
  after you checked for surviving processes and for the effects already performed.
- A run that still runs at the upgrade is watched through its old process tree. Its real exit is applied
  with its real time, also late. Cancel stops only its verified `run.sh` tree. A legacy loss
  (`no-process`, or an exit 137 that was inferred and not seen) never enables Resume.

## Domain

- **Model**: what an agent step names, such as `fable`, `opus`, `sonnet` or `gpt-6-astra`. The id is the
  same everywhere. Each model has a provider (`anthropic`, `openai`) and the efforts it accepts.
- **Harness**: the CLI that runs an agent step (`claude`, `codex`). It runs some models, offers drivers
  (`batch` runs to the end; `interactive` runs claude in the step's tmux pane) and has capabilities
  (`interactive`, `resume`).
- **Account**: one login of a provider (`claude-work`, `claude-personal`, `chatgpt`). Some harnesses can
  use it. It serves work steps, personal steps, or both.
- **Window**: one usage limit of an account, as the provider reports it: a session, a week, or a week
  for one model only (the Fable week).
- **Runner**: the broker's answer for one attempt of a step: harness, account, model, effort and driver,
  with the account's environment and the command templates. Rails renders it and runs it.

A step names a **model**, an **effort** (how hard the model thinks, `low` to `max`; none means the
harness default) and two flags: **interactive** and **ask for feedback**. Whether a step is personal is
not the step's: it comes from the run's context. The broker picks the harness and the account; rails
alone uses the ask-for-feedback flag (see
[Inbox and requests](#inbox-and-requests)). See [Models, harnesses and accounts](#models-harnesses-and-accounts).

- **Context**: the stored seed of a run: a working directory, project text, and whether it is
  **personal**. Every agent step of a run in a personal context runs only on accounts that serve
  personal steps, never on a work-only account. Starting a run in a personal context checks that each
  agent step has such an account for its model and needs, and refuses the run (409) when one has not.
  A run keeps the context it started with, so changing the flag later does not change a started run.
  A context also lists the **tools** it offers its steps. See [Tools and calls](#tools-and-calls).
- **Step kinds**: an `agent` step hands its dispatch to a model; a `script` step runs bash. A `split` and
  a `join` are **gateways**: they run nothing. See [Parallel steps](#parallel-steps-split-and-join).
- **Workflow**: steps and edges. An edge has a rule: `always` (the step's only edge),
  `outcome` with a label, `fallback` when no outcome matched, or `error` when the step exited
  non-zero. Saving validates the workflow against the broker's catalog: the model exists, the effort
  is one the model accepts, and one harness that runs the model has every need. A workflow that is used
  as a tool also has a description, outputs and a release answer.
- **Run variable**: an input a workflow declares (name, type, default). A step field can be
  bound to one. See [Run variables](#run-variables).
- **Run**: snapshots of the workflow and context, the request, the variable values it started
  with, and the live run context: variables and artifacts. Each step record keeps the context it was
  dispatched with, the protocol it was given, the prompt and the runner (agent steps), and the report
  it answered with.
- **Request**: what a step asked for when it ended with an `ASK:` line. It lives on its run. The run is
  `waiting` while nothing else runs or is pending and a request is open. The answer goes back to the
  step that asked.
- **Call**: what a step did when it ended with a `CALL:` line: it used a tool of the run's context. The
  call starts a **child run** of the tool's workflow, and lives on the calling run. A call and a request
  are separate records that continue a step in the same way.

## How steps talk to each other

Every step gets the project text, the working directory, the run request, the previous step's
name, outcome and message, the variables, the artifacts so far, and the reporting rules. Agent
steps get all of this as a prompt; script steps get it as environment variables
(`WF_REQUEST`, `WF_CWD`, `WF_VAR_<KEY>`, `WF_VARS_JSON`, `WF_ARTIFACTS_DIR`, `WF_ARTIFACTS_JSON`).

A step answers with lines at the very end of its output:

```
OUTCOME: <label>          # which outcome edge to take; required when a step has 2+ outcome edges
VARS: {"pr": "431"}       # variables for later steps
ASK: <question>           # instead of OUTCOME: wait for an answer, then continue this step
CALL: {"tool": "run app", "input": {}}            # instead of OUTCOME: call a tool, then continue
ANSWER: {"call": "<id>", "request": "<id>", "option": "stop"}  # instead of OUTCOME: answer an open call
```

`CALL` and `ANSWER` are in [Tools and calls](#tools-and-calls). Of `ASK`, `CALL` and `ANSWER`, only the
last one in the closing block counts. A blank one is absent, so it does not cancel the line before it.
Before upgrading to a version with tools, check stored scripts and dispatch texts for a closing `CALL:` or
`ANSWER:` line: every step reads these lines now, so a step that ends with `ANSWER: 42` gets a `failed`
result and runs again instead of taking its outcome edge.

`ASK` is only for steps that may ask for feedback (the default). An agent step with the flag off is
not told about `ASK`, and an `ASK:` line in its message is ignored.

- If a line occurs more than once, the last one counts. A blank line value means the line is absent.
- `ASK` counts only in the closing block of the message: the reporting lines at its end, with blank
  lines and code fences between them. A line of prose that starts with `ASK:` is text, so a report
  about the protocol itself does not park the run. Write nothing after the reporting lines.
- `ASK: <one-line question>` asks for a free-text answer.
  `ASK: {"title": "<question>", "options": ["works", "broken"], "to": "user"}` offers choices.
  `options` and `to` are optional; `to` defaults to `user`. Invalid JSON after `ASK:` becomes the question.
- With `ASK`, the engine ignores `OUTCOME` but applies `VARS`. The step's final message is the body of
  the request: write what to check above the lines.

- The reserved variable `cwd` moves all later steps into that directory, for example a worktree. A step
  with a working directory of its own runs there instead (see [Parallel steps](#parallel-steps-split-and-join)).
- Run variables are in the same list, so a step can change one with `VARS:` and a later step
  bound to it uses the new value. A model variable takes a model id, an effort variable an effort.
- **Artifacts are files.** Every run has an artifacts directory. A step saves files there and they
  are registered and listed for every later step. Each step's final message is saved there too,
  as `<index>-<step>.md`, so a reviewer can read a plan written three steps earlier.
- Pause takes effect at the next step boundary: nothing more starts, and the run is paused once no step
  runs. A tool's run that a step called and that has not started does not start until Resume; one that
  already runs goes on. Cancel stops every step and cancels every open request (see
  [Stop and Cancel](#stop-and-cancel)).
- A failed or cancelled run keeps its tmux session, so its windows stay for a look. Each step's output
  also stays in its log (the Log button).
- A failed run's page has **Resume** when its failure can be resumed: the run goes on in place, from
  where it failed. See [Resume a failed run](#resume-a-failed-run).
- Every row of the Runs tab has a Re-run button, whatever the run's status. A failed run also has
  one on its page. It opens the Runs tab with Start a run filled from that run: workflow, context,
  request and start variables. The start variables are the values the run started with, not values
  its steps changed later. Nothing starts until you press Start; then a new run starts.
  Start uses the workflow as stored now; the form shows its current version.
  Start variables the workflow no longer declares are left out, and new ones take their default.
  When the run's workflow or context was deleted, the form says so and picks the first one.
  The source run is not changed, even when it is still running or waiting.
- `maxStepsPerRun` in config.json stops runaway loops.

### Processes that a step starts

A step says that it is done by ending. Before that, it must do one of these for every process it started:

- wait for it,
- end it, or
- hand it over.

Agent steps are told this in `How to finish`. Scripts must do it themselves.

Work that a step leaves behind without handing it over keeps the step open, also when its command has
already ended. Rails keeps the real exit code and time, names the process, and counts them once it has
ended. A stop ends what is still in the step's own process group. It spares what left that group, because
other work may use it, such as a tmux server.

To hand a process over, start it in a process group of its own, without file descriptor 3, `WF_ATTEMPT`
and `WF_STEP_DIR`:

```bash
env -u WF_ATTEMPT -u WF_STEP_DIR /bin/bash -c 'set -m; my-service < /dev/null > service.log 2>&1 &' 3>&-
```

From then on it is not work of the step. Rails does not wait for it, stop it or report it, and a step that
runs again can meet it. A process that closes the descriptor and hides its identity in some other way
breaks this rule. Rails does not promise to find it.

### Parallel steps: split and join

A run may have several steps in flight. Two step kinds express it. They have no model, dispatch,
script, working directory or bindings, open no tmux window and never ask the broker; each leaves a
record in the history (succeeded, no prompt, no log) that counts toward `maxStepsPerRun`.

- A **split** takes every one of its outgoing edges at once. It needs two or more edges, all `always`.
- A **join** waits until every one of its incoming edges has arrived, then writes one message,
  `<index>-<join name>.md` in the artifacts directory: per incoming edge, in edge order, a heading
  `## <step> (#<index>, outcome <label or none>)` and that step's message. It needs incoming edges from
  two or more steps and exactly one `always` edge out, and it cannot be the initial step.

The steps after a split see the step before the split as their previous step. The step after a join
sees the join; the branch messages are still in the artifacts list.

The rules while steps run in parallel:

- **An unhandled branch failure ends the run.** Rails saves the failure before stopping the session.
  If two writes to `run.json` fail while siblings run, Rails records the decision in
  `.pending-failure.json` for that exact run version. The next tick can finish cleanup even after a
  restart. If neither file can be written, Rails warns and retries with the session still live.
- **Steps may finish during cleanup.** With a recovery point, Rails keeps each late success and applies
  [Usage limits](#usage-limits) to a late refusal the provider confirms. A late model-capacity failure
  gets its [capacity retry](#model-capacity-retries) in the recovery point, so Resume starts it at its
  deadline. Rails marks remaining siblings failed with `run failed: <reason>` and skips their error
  edges. Each one keeps its real exit code and provider failure, in the history, the API and the
  broker report. The broker hears `succeeded` or `failed` when the step exited by itself, and `cancelled` otherwise,
  also for a step whose provider refusal Rails applies after it sent the stop. After Cancel, a step
  that ended by itself keeps the same facts, but Rails retries nothing and takes no transition. If Rails
  cannot confirm that the session stopped, processes may still run and Resume is disabled.
- **A branch that asks keeps its siblings running.** Any number of requests may be open. The run is
  `waiting` only while nothing runs, nothing is pending and a request is open. Answering continues the
  asking step, even while others run; declining fails the run.
- **A branch that ends** (a step with no outgoing edges) ends only that branch. The run is `done` when
  nothing is left. When nothing is left but a join still waits, the run fails with
  `stuck: join "<name>" waits for "<step>"`.
- **Variables merge in finish order; the last writer wins.** A `cwd` a step reports moves every step
  dispatched after it, its parallel siblings too, but not a step with a working directory of its own.
  A sibling that already runs stays where it is.
- **A step can run in a working directory of its own**, so the branches of a split can each work in a
  different git worktree with the same prompt. Agent and script steps have it ("Working directory" in the
  step panel, `cwd` on the step); gateways do not.
  - Empty means the run's `cwd`. A relative path resolves against the run's `cwd` at dispatch. The
    directory must exist; if not, the run fails with `working directory of step "<name>" does not exist: <dir>`.
    The path rules of [Rendering the command](#how-an-agent-step-runs) apply to it as to the run's `cwd`.
  - Bind it to a `string` variable to take the directory at dispatch. For example, a setup script
    reports `VARS: {"wt_1": "/path/a", "wt_2": "/path/b"}`, and each branch binds its working directory to
    one of them (`"bindings": {"cwd": "wt_1"}`). A variable that is empty at dispatch means the run's `cwd`.
  - It belongs to that step only: it never changes the run's `cwd`. The prompt's working directory,
    `WF_CWD`, the tmux window, the command's `{cwd}` and the step record (Ran in) show it.
    `WF_VAR_CWD` and `cwd` in `WF_VARS_JSON` stay the run's `cwd`.
  - Such a step can still report `VARS: {"cwd": ...}` to move later steps. A relative path resolves
    against the step's own directory, where it ran.
  - A continuation after `ASK` and a capacity retry run in the directory of the attempt they continue,
    even when the bound variable changed in the meantime. So the session can resume there.
- **Artifacts:** a step claims every file it does not know when it finishes, so with two steps writing
  at once a file may be listed with the sibling as its producer. To share work across branches, write a
  file such as a ledger in the artifacts directory and let the branches append to it; later steps find
  it in the list. The list keeps the file's first producer, size and time, so read the file itself.
- **`maxParallel`** in config.json (default 4) caps the steps of one run that run at the same time.
  Pending steps wait their turn in order. A capacity retry waiting for its deadline does not hold back
  the others.
- **Pause** starts nothing new; the run is paused once no step runs, and its pending steps start on
  Resume.

### Model capacity retries

When Codex exits with a terminal model-capacity error, the engine retries the step up to three times.
The delays are 30, 60 and 120 seconds. Each retry asks the broker again, pinned to the failed attempt's
harness and account, with the same model and effort. The broker still answers none when that account is
exhausted; then the step fails as in [When the broker has no runner](#when-the-broker-has-no-runner).
If the failed session can resume, the retry continues that session. Otherwise, it starts a new session with the task context.
The prompt tells the agent to inspect existing work and avoid repeated external actions. Retries cannot guarantee exactly-once external actions.

The run stores the retry count and deadline, so a server restart keeps the schedule. This also applies
to a capacity failure that arrives while the run ends after another step failed.
Pause and Cancel work during the delay. Resume keeps the original deadline.
Each attempt has separate logs and a history record, and is reported to the broker on its own.
The run page shows the pending retry and its earliest start time. Retries count toward `maxStepsPerRun`.

The Codex adapter detects the terminal `turn.failed` event in the step log.
It accepts the exact capacity message, or `server_overloaded` when the event includes that code.
Rails reads the step log once for each decision about that exit, and uses that one reading for the
retry, the history, the API and the broker report. When the log cannot be read, Rails tries twice more,
50 ms apart. If it still cannot read it, it never assumes a refusal: the step counts as an exit without
a provider failure, and its error says `could not read the provider's failure` with the reason.
Warnings, failed tool commands, ordinary errors and lost sessions do not trigger retries.
After the last retry fails, the engine takes the workflow's error edge. Without an error edge, the run fails with the capacity message.
The engine preserves artifacts from capacity failures but ignores their partial `VARS`, `ASK` and `OUTCOME` reports.

The policy lives in `server/retries.ts`. The engine schedules and dispatches retries through its normal tick loop.
This policy applies when a running step finishes. A failed run stays failed until you resume it
(see [Resume a failed run](#resume-a-failed-run)).

### Usage limits

When the provider refuses a login because it is out of usage, the step fails with a `usage_limit` failure.
Today the Claude harness reads it from the step's log, with the time the login resets when the log gives it.
A Codex step that runs out fails as any other step. After a usage limit the engine does not fail the run.
Rails adds up the time worked across attempts in that session. It uses the agent's exit file
timestamp when it lies between launch and observation. This excludes time Rails spent offline
after the command finished. If the file time is unavailable or inconsistent, Rails uses the
observation time.

- **Less than `quotaAskAfterMs`** (config.json, default 600000: ten minutes): the engine starts a **fresh**
  attempt by itself. It asks for the model and effort the step first ran with. It blocks each login that ran
  out until that login resets. So the broker picks another login for the same model first. It uses the
  model's fallback only when no login has room (see [broker/README.md](broker/README.md#how-a-runner-is-picked)).
- **`quotaAskAfterMs` or more, or a time Rails cannot tell:** the engine asks you before it discards the
  session. The question goes to `user` and names the step, the model, the login and the time worked. It has
  three options and no Decline:
  - **Wait**: run again on the same login, model and effort when the login resets, and resume the session
    when it can. When the provider gave no reset time, Rails checks again 5 minutes after the failure. That
    time is an estimate.
  - **Switch now**: start a fresh attempt now, as above. When no other login and no fallback has room before
    this login resets, the attempt waits for it and then resumes the session there, as Wait does.
  - **Stop**: cancel the whole run.

  A note is optional. It stays with the answer and never reaches the step. In the Plannotator Inbox, the reply
  must pick exactly one option. Any other reply leaves the question open, and the Rails form shows the reason.
  Set `quotaAskAfterMs` to 0 to always ask.

A fresh or Wait attempt may find no runner yet. When the broker says when to try again (`retryAt`), the
attempt waits in place. A step with an error edge does not wait unless you chose Wait or Switch now on its
quota question: it takes the edge (see [When the broker has no runner](#when-the-broker-has-no-runner)). A wait
writes no record and does not count toward `maxStepsPerRun`. The run page shows each wait with its step, the
broker's reason and the local time. It says "when the login resets" only when the time is the reset the provider
gave for the source's login. It marks the check 5 minutes after a limit with no reset time as an estimate. Any
other time the broker named makes no claim.
Pause holds every wait. Cancel clears them. The history record of each new attempt
shows the login, the model and the broker's reason. The reason of a fallback starts with `fallback to <model>:`.

### Resume a failed run

**Before upgrading to supervised execution**, finish all runs, including paused and waiting runs
and their tools. Rails keeps earlier failures available for inspection. Resume on those failures
returns 409, even if they have a recovery point. Check for surviving processes and review any
effects already performed before using **Re-run** to start a new run.

When a step fails the run, Rails saves a **recovery point** with the run. It holds what the run had not
finished:

- A fresh attempt of the step that failed, and of each step the failure stopped.
- The steps that were queued and not started, with any wait they had.
- The inputs that had arrived at a join that had not fired.
- The questions the failure closed.

Press **Resume** on the run's page to see this list: each step by number and name, and each question. For an agent
that waits for its login, the list says whether it tries to resume its session or starts a fresh one there. It
tries only when the step saved a session token and runs again in the directory it ran in. A step whose runner
lookup was already sent runs in the directory saved with that lookup, also when the run's directory moved since.
The server also needs a resume
command for the login's driver and a token that command accepts. When one is missing, the step starts a fresh
session there. The page cannot see these two, so it says "tries". Nothing is sent until you press **Resume run**. **Not now** closes the list. Resume then restores the point in the
same run. Each failed or stopped step runs again: an agent in a new session, a script from the start. A step that
stopped on a usage limit, whose quota question was never answered, and whose retry had not yet asked the broker
for a login, follows [Usage limits](#usage-limits) again: when its session worked long enough, Resume asks the
quota question instead. This happens, for example, when `maxStepsPerRun` stopped its retry and you raised it. A
retry that had asked the broker keeps its place and sends the same request again, and one that waits for a login
keeps waiting. A join keeps its inputs and fires once the rest arrive. Each closed question is asked again under a new ID. The old
ID answers 409.

**Tool calls.** A retry keeps the tool result the step was using. If the run failed while a tool
was still working or holding a question, the run released that tool. On Resume, a step waiting for
the tool gets a failed result explaining the release. Rails does not start the tool a second time.

A child run retries usage limits just like any other run. Once the child fails, its caller receives
that failure once. If you press **Resume** on the child, it continues independently at the same URL.
Its caller keeps the original result, and questions addressed to the caller now come to you.
Before a failed child resumes, Rails saves a private copy of its failure message and records
the digest. A delayed caller can still read that message after the child replaces the original
file. Older returned results without a digest still depend on their original file.

A step that runs again repeats its work. A script runs again from the start, and an agent may repeat outside
effects such as a push or a message. The prompt of an agent's new attempt tells it to inspect the existing work
and not to repeat completed actions. Rails cannot make an effect happen only once.

Resume is disabled, and the page says why, in these cases:

- The failure was saved as not safe to resume: the run's session could not be killed, a question was declined,
  an error came while Rails applied a step's result, the broker gave a runner that does not fit or never starts,
  a join could not fire, or the run used all `maxStepsPerRun` steps. An error before a step starts (the broker
  cannot be reached, its answer is lost, the working directory is missing) keeps a recovery point, also when it
  comes right after Resume or at the end of a wait you chose. Resume then starts that step again. A runner whose
  only misfit is a login the request blocked keeps a recovery point too: a broker older than the server ignores
  the block. Resume then sends the same request again, with its blocks, under a new key.
- The run still has live work, or the owner chose Stop on a quota question.
- The run predates supervised execution or has no recovery point.

Rails checks again when you press Resume run. It answers 409 if the run used all its steps or
Rails cannot establish that every earlier attempt ended. Terminal connectivity is separate.

The page sends the version of the run it showed
(`POST /api/runs/:id/resume` with `{ "expectedUpdatedAt": "<updatedAt>" }`). When the run changed since, for
example because another tab resumed it, the answer is 409 and nothing changes. The page shows the reason and
reads the run again. When the run changes while the list is open, the page asks you to press Resume again.
A failed run is resumed only by a request that sends its version. A request with no version, such as one from a
page drawn before the run failed that meant to lift a pause, answers 409 and changes nothing. Resume of a paused
run sends its version too, but does not need it. **Re-run** stays available to start a new run instead.

## Run variables

A workflow declares the variables a run exposes. Each one has a name, a type and a default:

| Type     | Values                                          | Binds            |
|----------|-------------------------------------------------|------------------|
| `string` | any text                                        | dispatch, script, cwd |
| `model`  | a model the broker offers, or empty (no model yet) | model         |
| `effort` | an effort level, or empty (the harness default) | effort           |
| `enum`   | one of the options the variable lists           | nothing          |
| `boolean`| `true` or `false`                               | nothing          |

`cwd` is a step's own working directory (agent and script steps), not the reserved run variable `cwd`.
See [Parallel steps](#parallel-steps-split-and-join).

- An `enum` variable lists its options, one on each line in the editor, and the start form offers them
  in a menu. It needs at least one option, and its default is one of them: there is no empty value.
  No step field binds an enum; a step reads it as `WF_VAR_<NAME>` or under `# Variables`.
- A `boolean` variable is a checkbox in the editor and in the start form. Its value is the text `true` or
  `false`, so a script step tests `[ "$WF_VAR_<NAME>" = true ]`. It is never empty: one saved without a
  default starts unticked.

- There is no `agent` type any more: the broker picks the harness. Old `agent` variables are migrated
  (see [Workflows and runs from before round 7](#workflows-and-runs-from-before-round-7)).
- Empty (`''`) means different things per type. For an effort it means the harness default. For a model
  it means no model yet. An agent step needs a model, so saving refuses a step bound to a model variable
  whose default is empty, and starting a run refuses an empty value for it. For a working directory it
  means the run's `cwd`.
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
- A model menu lists every model the broker offers, grouped by provider. When a step's model is bound,
  its effort menu offers the efforts of the variable's default model. An effort variable offers only the
  efforts that every step bound to it can use. Text variables are edited in a multi-line field, so a
  bound script keeps its lines.
- **Extract to variable**, next to each literal field in the step panel, declares a variable from that
  field in one click: the field's type, its current value as the default, and the name
  `<step>_<field>` (the step name lowered, other characters turned into `_`, a counter when taken:
  `planning_effort`, `code_review_dispatch`, `planning_effort_2`). The field is bound to it right away.

Example: "easy task - orbit" and "Simple task - orbit" differ only in Planning's effort. As one
workflow, press "Extract to variable" next to Planning's effort: that declares `planning_effort`
(type `effort`, default `medium`) and binds Planning's effort to it. A hard task picks `xhigh` in the start form. A reviewer can also report
`VARS: {"planning_effort": "max"}` before it sends the run back to Planning. A model works the same way:
`planning_model` (type `model`, default `fable`) lets a run plan with `opus` instead.

## Jira dashboard

`jira/` is a separate local app: a list of your Jira tickets on the left and a **Drop into Rails** panel on
the right that starts a run over `POST /api/runs`. It has its own server, saved views and tests, and it
talks to Rails only over HTTP. Rails never imports it and works the same when it is not running. The
top bar's **Jira** link loads `/jira/`, which the dev server forwards to the dashboard.

```sh
npm --prefix jira run dev          # the dashboard on http://127.0.0.1:3101/jira/
npm run dev:web                    # Rails web on http://localhost:5173, and its /jira/ link works
```

- Both addresses open the dashboard: `http://127.0.0.1:3101/jira/` and `http://localhost:5173/jira/`.
- `JIRA_PORT` moves the dashboard. Give the same value to the dashboard and to `npm run dev:web`.
- The dashboard answers a browser only from its own address or from the Rails web address in
  `RAILS_WEB_URL` (default `http://localhost:5173`). Set it when you change `WEB_PORT`.
- If the dashboard is stopped, only `/jira/` fails. See `jira/README.md` for its settings.

## Inbox and requests

A step that cannot finish without you (a test on a device, a decision, a review) ends with `ASK:`
instead of `OUTCOME:`. Then:

1. The step's branch stops: no transition is taken. When nothing else runs or is pending, the run
   goes to `waiting`; other branches keep running meanwhile.
2. The **Inbox** page (open count in the nav) lists every open request across runs, newest first:
   workflow, context, step, question, age, and the asking step's message. The run page shows the
   same form in a "Waiting for you" banner. A request of a child run is shown under the run a person
   started. A request addressed to a calling run (`"to": "caller"`) never reaches the Inbox: only the
   calling run answers it (see [Tools and calls](#tools-and-calls)).
3. **Answer** picks an option (when the step offered some) and optionally adds text, or gives the
   free text. A step that offered options also takes your own text with no option; in Plannotator,
   that is **Other**. The continuation then gets no chosen option (`WF_ANSWER_OPTION` is empty).
   The run dispatches the asking step again as a *continuation*. It reports as usual, or asks again.
4. **Decline** fails the run with `request declined: <question>`. Cancelling the run cancels every open request.
   A quota question has no Decline: it takes Wait, Switch now or Stop (see [Usage limits](#usage-limits)).

A continuation runs on the asking attempt's runner. Rails asks the broker again with a **pin**: the
earlier runner's harness and account, with its model and effort. So the session can resume on the same
login, and the command templates are the current ones. The broker still refuses when that account is
exhausted; then the step fails as in [When the broker has no runner](#when-the-broker-has-no-runner).
The continuation **resumes** the session when the adapter captured a session id, the new runner has a
`resume` template, it runs on the same harness and account, and it runs in the same directory as the
asking attempt: the run's `cwd` did not change, or the asking attempt ran in a working directory of its
own (the continuation always runs there again). Then its
prompt has only the answer and the reporting rules. Otherwise it starts **fresh** with the full prompt,
the previous step's message and the answer. A script step runs its script again with `WF_ANSWER`,
`WF_ANSWER_OPTION`, `WF_REQUEST_TITLE` and `WF_REQUEST_JSON`.

**Ask for feedback** is a checkbox on every agent step, ticked by default. Untick it for a step that
must finish on its own (the workflow stores `ask: false`; a step without the key may ask). Then:

- The step's `How to finish` section has no `ASK` bullet and none of the message-shape rules below.
- An `ASK:` line in its message is ignored, so the run never waits on that step. It transitions on its
  `OUTCOME` as usual; with two or more outcome edges and no `OUTCOME`, the existing rules apply (the
  fallback edge, or `no edge for outcome (none)`).
- The step is launched with `WF_ASK=0`, which the interactive claude driver reads.
- The step record's protocol keeps `ask: false`, so a re-rendered prompt and the parse use the flag as
  it was at dispatch. The editor shows a `no ask` badge on the node.

Script steps ignore the flag: a script may always print `ASK:`.

A run may have several open requests, one per asking branch, and the run page shows a banner for each.
A request can be answered while other steps still run, or while the run is paused (it stays paused).
Pause and resume answer 409 while a run waits; answer a request. A pause requested before a step asked
takes effect after the answer.
There are no timeouts.

The message a step writes above its `ASK:` line is read by someone with ADHD. The `How to finish`
section of the prompt tells every agent that may ask to shape it after the i-have-adhd rules: the one thing to do
first, numbered steps of one bounded action each (at most five), exactly what to report back, a time
estimate in concrete units, one line on what works and one on what is unverified, and no preamble,
recap or tangent.

**Plan and decision reviews.** With `plannotatorInbox: true` in config.json and the local
`plannotator` CLI installed, Rails sends each user request to a Plannotator Inbox thread.
A plan-review step should finish with an `ASK` and process the answer on continuation.
The Plannotator link in the Rails Inbox and on the run page opens the plan beside its
decision cards. When a step has no plan, the link opens its Markdown decision brief instead.
You can annotate the document, pick answers, and send them together. Sending the answers
returns the decisions and comments to the asking step. A saved choice or a comment on
its own leaves the question open. Later reviews share the run's thread. Each Rails link
opens the document and decisions from that particular step.

Choose **Answer in Rails** to expand the step message and local form. Rails shows them
automatically when the Plannotator review is unavailable.

Use the optional `document` field of a JSON `ASK` to name a Markdown file in the run's
artifacts directory. Otherwise Rails uses the asking step's `plan` variable when it
points to a registered artifact. For independent decisions, add a `questions` array
instead of top-level `options`. Each entry takes a `title` and optional `options`;
the continuation receives the combined answers and annotations as text. For example:

```
ASK: {"title":"Review the player changes","document":"plan.md","questions":[{"title":"Choose the direction of the seek bar","options":["Left to right","Follow the interface language"]},{"title":"Describe any layout changes"}]}
```

The local API checks for replies every five seconds and retries unavailable Inbox
deliveries. Open requests survive a restart. The **Raw** toggle on a step's brief shows
the original output, including the reporting lines.

**Other responders and notifications.** `POST /api/requests/:id/answer` with `{ "option": "works", "text": "" }`
answers from anywhere. `GET /api/requests?status=open|answered|all` lists requests. The optional top-level
`onRequest` in config.json is a bash line that runs detached once for each request a step raises, with
`WF_RUN_ID`, `WF_REQUEST_ID`, `WF_REQUEST_TITLE`, `WF_STEP_NAME` and `WF_WORKFLOW_NAME`. It runs after the
run is saved, so it can read the request through the API, and not for a request that is no longer open by
then. A failing hook is logged and never fails the run.

```json
"onRequest": "terminal-notifier -title \"$WF_WORKFLOW_NAME\" -message \"$WF_REQUEST_TITLE\" -open http://localhost:5173/inbox"
```

## Tools and calls

A **tool** is a workflow that a context offers to every step of its runs. A generic workflow (such as
"pstack - feature") can then ask the project how to run its app, and does not hard-code one project.

**Set up.** On the Contexts page, the Tools section has one row per tool: a name (free text, unique in
the context ignoring case), a workflow, and for each of the workflow's variables either a fixed value or
"left to the caller". In the workflow editor, the "Used as a tool" panel holds what a caller sees: a
description (what it does, when to use it, when not), the **outputs** (the variables a run of it returns)
and the **release answer** (the answer a holding run gets when its caller ends). A save from an older
editor that does not send these fields keeps them; an empty value clears one.

**What a step sees.** Every agent step of a run gets a `# Tools` section in its prompt: each tool's name,
description, the inputs it may set (type, options, default, description; fixed inputs are left out) and
its outputs, then how to call. A script step gets the same as JSON in `WF_TOOLS_JSON`. A step can call
only the tools of its run's context. There is no per-step switch.

**Call.** A step ends its turn with one line:

```
CALL: {"tool": "run app", "input": {"platform": "ios"}}
```

The engine checks the name and the input and starts a child run of the tool's workflow in the same
context, with the same checks as the normal start of a run. The child starts from the calling run's
snapshot of the context (its directory, personal flag and tools), so an edit of the context after the
caller started does not reach it. The child starts in the context's directory, never in the calling step's. It gets only the inputs: no request, no variables, no artifacts of the caller. While only
the child works, the calling run stays `running`; the runs list shows `in tool: <name>`.

**Result.** The calling step continues, in the same way as after `ASK` (same runner, resumed session when
it can), with a `# Call result` section. A script step runs again with `WF_CALL_ID`, `WF_CALL_TOOL`,
`WF_CALL_STATE`, `WF_CALL_JSON` and `WF_CALL_OUT_<NAME>` per output. The result has a state:

- `done`: the child ended done. The step gets its declared outputs and its final message, saved in the
  caller's artifacts as `<index>-<tool>.result.md` with the reporting lines removed (the tool part is cut
  to 60 characters). When the caller already has a file of that name, the copy takes the next free name,
  `<index>-<tool>.result-2.md` and so on, and the result names it. The final message is the message of the child's step that ended last.
- `failed`: the child failed or was cancelled, or the call was refused. For a failed child, the message is
  of the step whose end failed the run. There is none when no step's end did, for example when the broker
  refused a step. A refused call starts no child.
  It is refused for an unknown tool, an unreadable line, an input the tool fixes, an input the workflow
  does not take or a value it refuses, a fourth level of nesting (calls nest at most three levels), a
  tool whose workflow already runs above the caller (it would call itself), a tool whose workflow is
  gone or cannot be read (such a tool is also left out of the tool list, with a line in the log), or a
  tool whose workflow changed after the step was shown it. The step then continues with the current
  listing: a resumed session gets the Tools section again whenever the listing changed since it saw it. A failed result does not fail
  the step: the step continues and decides.
- `ready`: the child **holds** and asks its caller a question. The step gets the question, its options
  (or, for an `ASK` with several `questions`, each question with its options), the outputs so far and the
  child's message.

**Hold and answer.** A step of a child run asks its caller instead of the person with `"to": "caller"`:

```
ASK: {"title": "Stop the app?", "options": ["stop"], "to": "caller"}
```

The call is then **open**: every later step of the calling run lists it under `# Open calls`
(`WF_CALLS_JSON` for scripts). Any step answers it with one line; `option` and `text` follow the Inbox
rules:

```
ANSWER: {"call": "<call id>", "request": "<request id>", "option": "stop", "text": ""}
```

`request` is the id of the question the answer is for, as `# Open calls`, the `# Call result` of a hold
and `WF_CALLS_JSON` give it. An answer to a question the tool no longer asks is refused.

The answering step continues when the child ends or asks its caller again. When the child ends while it
holds (a person cancels it, or another of its branches fails), the call takes that end and is no longer
open. A step that still waits to be given the question (its run is paused, or it waits for a retry)
continues with that end. A refused answer (an unknown
call, a call that does not hold, a request the call no longer asks, an option it does not offer) leaves the call open, and the step continues
with a `failed` result. A call can stay open across steps for as long as the calling run lives. In a run
a person started, `"to": "caller"` goes to the person. A plain `ASK` in a child run goes to the person's
Inbox as usual, shown under the name of the run the person started.

**Release.** When the calling run ends (done, failed or cancelled) with a call still open, a child that
holds gets the workflow's release answer, and a child that has not reached its hold is cancelled. A
workflow without a release answer is cancelled at its hold too. The child decides from its own requests,
not from what the caller last saw: a child that asked its caller and works on the answer goes on, and
gets the release answer when it holds again.

**How it is stored.** The calls are stored on the calling run, and a child run names its caller. Each run
writes only its own record: on every tick the calling run reads its child to get a result, and the child
reads its caller to get an answer or its release. So an open call survives a restart of the API, and no
lock spans two runs. A child run's id is its call's id, and the calling run is saved with the call before
the child starts, so a restart never starts a second child for one call. A child's tokens are not added to its caller's total.

## Models, harnesses and accounts

Rails knows nothing about accounts or usage. The **broker**, a service of its own on port 3002, owns
every model, harness and account. It checks what is left on each account and hands rails a runner.
Its own page, [broker/README.md](broker/README.md), explains its words, `broker.json`, the rules that
pick a runner, and its HTTP routes.

- `broker.json`, at the repo root, holds the models, the harnesses (with their drivers and command
  templates) and the accounts. It holds no secrets: logins stay in the keychain and in each CLI's own files.
- `config.json` holds only rails' own settings: `port`, `tickMs`, `maxStepsPerRun`, `maxParallel`, `quotaAskAfterMs`, `onRequest`, `plannotatorInbox`, `tmuxSocket` and
  `broker.url` (default `http://127.0.0.1:3002/broker`). `quotaAskAfterMs` (default 600000, ten minutes; 0 always asks):
  after a usage limit, a session that worked this long asks Wait, Switch now or Stop instead of switching by itself. The url must point at this machine (`localhost`,
  `127.x.x.x` or `[::1]`): rails sends runner requests only to a local broker. A config.json that still has
  `agents` or `fallback` is refused, with a message that points at broker.json.
- No permission flags are passed, so each CLI runs with the settings of the login it runs as
  (`~/.claude/settings.json`, `~/.codex/config.toml`).

### How an agent step runs

1. Rails resolves the step's variables and checks the step against the broker's catalog, cached
   for a minute. When only catalog information contradicts an assigned runner, Rails refreshes
   once and checks the same assignment again. A failed refresh fails the run. Resume sends the
   same request and gets the same runner.
2. It asks the broker for a runner: the key `<run id>/<step index>`, the model, the effort, `needs`,
   and `personal` when the run's context is personal. A continuation, a capacity retry and a Wait after a
   usage limit add a pin (see [Inbox and requests](#inbox-and-requests)). A fresh attempt after a usage limit
   has no pin: it lists the logins that ran out in `blocked` (see [Usage limits](#usage-limits)).
   The same key always gets the same answer. Rails saves the request first and does not hold up anything
   while it waits: other runs, and the steps of this run that already work, go on. No other step of this run
   starts until the answer is there. **Pause** takes effect at once, and **Resume** sends the same request again.
   A runner that arrives while the run is paused waits for **Resume**. After **Cancel** or a failure, a runner that
   has arrived or still arrives is reported as cancelled and starts nothing. Reports for one runner are sent in
   order, so a resumed step's own result is the one the broker keeps.
3. The broker answers with a **runner**, or with **none**.
4. Rails renders the runner's command and runs it in the step's tmux window.
5. When the step ends, rails reads the token counts from the log and reports the attempt to the broker.
   The report leaves once Rails has saved what it decided about that end, and that decision has let go of
   the run, so a broker that is slow to answer holds up no decision. When the save fails, nothing is
   reported, and the decision and its report are made again from what was saved.

The runner carries the harness, the account, the model (and the name the harness CLI wants for it), the
effort, the driver, the account's environment (such as `CLAUDE_CONFIG_DIR` for the personal Claude login),
the driver's command templates (`run`, and `resume` when the harness can continue a session), the model
and effort flags (`modelArgs`, already quoted for bash) and a reason (why this harness and account). The
step record keeps only who ran it: assignment id, harness, account, model, effort, driver and reason. It
never keeps the environment or the templates.

Rendering the command:

- Placeholders: `{prompt_file}`, `{log_file}`, `{last_message_file}`, `{cwd}`, `{model_args}`, and
  `{session}` in `resume`. A template without `{model_args}` is refused, so a step never runs on the
  CLI's default model.
- A path placeholder must be quoted in the template (`"{x}"` or `'{x}'`). A path with a quote, `$`, a
  backtick, `\`, a newline or a shell character (`; & | < > ( ) { } * ? [ ] ~ ! #`) is refused, so the run's
  `cwd` and a step's own working directory must not contain one. Spaces are fine.
- A session id that is not `[A-Za-z0-9_-]+` is never put in a command.
- The account's environment goes into one `export` line, with single-quoted values.
- The claude batch driver reads its session id from the stream-json log; codex runs with `--json` and
  reads `thread_id` from `thread.started`. `codex exec resume <id> -` continues a codex thread.

### What rails clears before a step

Every agent step runs in a subshell of its own. The subshell first unsets the login and credential
variables the server may have inherited, then exports the runner's environment. So the step runs exactly
the runner's login, never the one rails was started with:

- claude: `CLAUDE_CONFIG_DIR`, `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`, and the
  variables of a Claude Code session the server was started from (`CLAUDECODE`, `CLAUDE_CODE_ENTRYPOINT`,
  ...). Without that, claude starts as that session's SDK child, without `Artifact`.
- codex: `CODEX_HOME`, `OPENAI_API_KEY`, `CODEX_API_KEY`.

A personal Claude runner sets `CLAUDE_CONFIG_DIR` again; the work runner has none, so claude uses `~/.claude`.

A batch agent step and a script step also lose `TMUX` and `TMUX_PANE`. tmux sets them in every pane, and
a tmux command that finds `TMUX` talks to that server, whatever `TMUX_TMPDIR` says. Without them, a step
that starts a tmux server of its own and later stops it (`tmux kill-server`) cannot stop the server that
holds the run. A step should still name its own server (`tmux -L <name>` or `-S <path>`). The interactive
claude driver keeps both variables: its wrapper and Stop hook address the step's pane.

### When the broker has no runner

The broker answers **none** when no account can run the model or its fallback, or when no harness runs the
model with these needs and this effort. The broker has already tried the model's one fallback when the
request has no pin (see [broker/README.md](broker/README.md#how-a-runner-is-picked)).

When the answer says when to try again (`retryAt`), and the step's failure would fail the run, the step waits in
place until then, and the run page shows the wait (see [Usage limits](#usage-limits)). A Wait or a Switch now you
chose on a quota question always waits. A capacity retry does not wait. Otherwise Rails records the attempt as
failed without starting a process, with the error `no runner: <reason>`. The run moves on as after any failed
step: it takes the step's error edge when there is one, else the run fails. So an optional step with an error edge
is skipped at once, as before, and the run does not wait for days. It is never retried as a capacity failure.

### When the broker is down

Saving a workflow and starting a run answer 503 `broker unavailable: ...` when the workflow has an agent
step or a model or effort variable. A workflow of script steps with string variables never asks the
broker, so it saves, starts and runs. In a running run, an agent step that is due fails the run when the
broker cannot be reached; script steps keep running. The failed run keeps a recovery point, so **Resume** starts
that step again once the broker is back (see [Resume a failed run](#resume-a-failed-run)).

### Token usage and the run page

Every agent attempt keeps the tokens it **added** to its session. Rails stores tokens, never money: a cost
is worked out from the tokens and today's prices each time it is shown. The prices come with the broker's
catalog, which a page reads once when it opens: after a price change (and the broker restart it needs),
reload the page to see the new costs on the run page and the runs list; the sidebar follows on its own.

When an attempt ends, rails counts in three moves:

1. The harness adapter reads the **session total** from the step log: all tokens the session has used so far.
   - claude batch (`claude -p`): the `modelUsage` of the last `result` event, added up over its models. It
     covers subagents and, in a resumed session, every earlier attempt. An older claude without
     `modelUsage` gives that event's `usage` (see the gaps below).
   - interactive claude: the transcript that `claude-step` adds to the log. Rails adds up the `usage` of the
     assistant messages, once per message id. Each part of a message (thinking, text, a tool call) is its
     own line with the same usage, so it is counted once.
   - codex: the `usage` of the last `turn.completed` event. It is already the total of the thread.
2. The total goes on the step record as `sessionTokens`. It is never shown.
3. Rails finds the latest earlier attempt in the run with the same session and a saved total, and takes
   that total away from this one, count by count, never below 0. A count the earlier total lacks is taken
   as 0. The result goes on the record as `tokens` and into the report to the broker. The first attempt
   of a session keeps its whole total.

The counts: `input` is all input (fresh, read from cache and written to cache), `output` includes thinking,
`cached` is the part of input read from cache, and `cacheWrite` the part written to cache (codex says 0).

Only attempts that **succeeded** count toward a run's total (`counted` in the runs list, per model) and the broker's
sums. A failed or cancelled attempt keeps its counts on its record, so a later resume can take them away,
but no total includes them.

An attempt has no counts when its log has no total: a `claude -p` that was killed (no `result` event; its
stream lines carry only partial output counts), a limit or login crash (claude leaves one record with all
zeros), a missing log, or a codex turn that failed. In that last case the next attempt of the thread counts
what the failed one used as its own.

Known gaps:

- Interactive claude counts the main conversation only. Its subagents write their own transcripts, which
  rails does not read.
- The `usage` of an older claude covers that attempt only, not the session. So a resumed attempt on such a
  claude counts too little.

Reports are best effort: a failed report is logged and never fails the run.

The run page shows, for each agent attempt, the harness, the account, the model, the effort, the driver,
the reason and the tokens. An attempt the broker refused shows its runner as none. The sidebar shows
what is left on every account: one bar per usage window (session, week, the Fable week), the percent used,
when it resets, and "exhausted" when the provider refuses it; a login whose usage could not be read says
"usage unknown" with the reason. Refresh reads the providers again. The broker also lists this at
`GET /broker/availability`, and every assignment with its report at `GET /broker/assignments`.

### The interactive claude driver

A step asks for it with the **Interactive** box in the step panel (`needs: ['interactive']`). The box
is greyed out when no harness in the catalog runs the step's model (and effort) with the `interactive`
capability; the help line under it names the harness that would run it, or says why none can.
The broker then picks a harness with the `interactive` capability, today only claude, with its
`interactive` driver. The step runs the interactive `claude` CLI in the step's tmux window, not
`claude -p`, so the agent gets the interactive tool set (the `Artifact` tool above all, which `claude -p`
never has). It is opt-in per step; other steps run on the harness's default driver, `batch`. A step that
needs it and names a codex model cannot be saved: no harness that runs the model offers `interactive`.

- The command template in broker.json names `claude-step`, the wrapper in `bin/`, with no path.
  The adapter puts the repo's `bin/` first on `PATH` and gives the wrapper the server's node binary.
- The wrapper installs two hooks (`bin/claude-stop-hook.mjs`) through `--settings`. When claude
  finishes its turn, the Stop hook writes the final message to the step's `last.md`, the session id
  to the step's `session` file, and a close request beside the attempt. Rails then types `/exit`
  into the pane once, after it checked that the pane is on the server where the step was launched.
  The step log is the session transcript (JSON lines), added when claude exits.
- The step ends, and its turn counts, only when the agent really exits. A message alone is no end.
- When Rails cannot reach the terminal to type `/exit`, the agent waits. The run page shows the reason,
  since when, the next try, and Reconnect when that is safe. Once the terminal answers again, Rails closes
  the agent by itself, with its message and transcript.
- When Rails cannot tell whether its `/exit` arrived (a timeout, or a restart of Rails while it typed), it
  types it again, later each time. It does so only for the same close request, in the same pane on the same
  server, and only while that server can be reached: a second `/exit` to the same agent changes nothing.
  When the agent ended another turn since, the new request starts over. Keys that the terminal took are not
  typed again.
- The run page says that the agent's message of this turn is saved only when the Stop hook of this very
  turn saved it. It says nothing about it while the close request cannot be read.
- When another server replaced the agent's own server, Rails never types into it, and refuses the close
  for good. The run page then offers only Cancel, also while the close request cannot be read or still
  waits, and leaves the other server alone. If a terminal of yours is still attached to the agent since
  before the replacement, type `/exit` there: that is the original agent, and Rails takes its real end.
  Do not attach again to type it:
  a new attach reaches the other server. Otherwise Cancel the run: it stops the agent, and the turn can be
  lost. Resume is refused while the agent runs.
- When the step's own terminal is not known (its attempt's `terminal.json` is missing or damaged, or the
  step is older than bindings) and a terminal of the run was replaced, that may have been the step's. The
  run page then offers only Cancel too, and says that Rails cannot tell. It does not say that the step's
  server was replaced, and it offers neither `/exit` in a new attach nor Reconnect. The same `/exit` advice
  holds for a terminal of yours that was attached before the replacement. Rails' own typing is not changed:
  it types only into a pane that it verified.
- A PreToolUse hook denies `AskUserQuestion`: nobody watches the pane, so the model is told to end
  its turn with an `ASK:` line instead. For a step that may not ask (`WF_ASK=0`, which the wrapper
  passes on as `--ask 0`), the reason tells the model to decide with what it knows, finish, and say
  what it assumed.
- If claude exits without a final message (a crash, an interrupt), the step fails.

Requirements and limits:

- The step's cwd must be under a folder that claude trusts. Otherwise the trust dialog stops the
  step until someone attaches and answers it.
- Permission prompts stop the step until someone attaches
  (the attach command in the UI) and answers.
- Cancel stops the agent. When it stops before its turn ends, no message is written.

### Workflows and runs from before round 7

Older workflows and runs are migrated when they are read (`server/migrations.ts`). The store writes a
changed item back once; the workflow version is not bumped.

- A claude step without a model becomes `opus`, a codex step `gpt-6-astra`. This keeps old claude steps
  off the Fable week. A step that named a model keeps it.
- `driver: interactive` becomes the interactive need (`needs: ['interactive']`). Steps lose their `agent`
  and `driver` fields.
- An old `agent` variable becomes a `model` variable (claude → `opus`, codex → `gpt-6-astra`) when a step
  still binds it. Otherwise it is dropped, with its values in a run.
- Old attempts show the account the old agent ran with: claude → `claude-work`, codex → `chatgpt`. Their
  assignment id is `legacy`, so they are never reported to the broker.

## Layout

```
shared/types.ts        domain model
shared/broker.ts       the broker contract: models, harnesses, accounts, windows, runners, reports
shared/api.ts          HTTP contract
shared/validate.ts     workflow and context validation against the broker's catalog, used by API, engine and UI
shared/variables.ts    run variables: start values, step bindings, value checks and choices
shared/calls.ts        which tools a step may call, and how a step is shown tools and open calls
broker/                the broker service (see broker/README.md)
broker.json            the broker's models, harnesses and accounts (no secrets)
server/interfaces.ts   module contracts
server/store.ts        JSON files under data/, with read-time migration of old shapes
server/migrations.ts   what workflows and runs from older versions become when read
server/brokerClient.ts the broker over HTTP: catalog (cached 60 s), runner requests, reports
server/harness/        claude, codex and script adapters: render a runner's command, read logs
bin/                   claude-step wrapper and its hooks (interactive claude steps)
server/domain/         attempt lifecycle, run ending, terminal and close decisions, what the page shows of each step
server/terminal/       the tmux host, terminal records, attach command, and the owner's view of the terminal
bin/attempt-supervisor.mjs  claims an attempt in its window, runs it and writes its result
server/fsm.ts          prompt, protocol, report parsing, transitions
server/engine.ts       run lifecycle, artifacts, tick; asks the broker for every agent step
server/effects.ts      how a decision under a run's lock and the slow work it asks for take turns
server/requests.ts     the request rules of a run that asks (raise, answer, decline, cancel)
server/calls.ts        the call rules of a step that uses a tool (make, answer, child outcome, release, caller action)
server/continuation.ts how an answered or called-back step runs again: pinned runner, resumed or fresh
server/retries.ts      the capacity retry policy
server/workload/       one attempt's claim, lock, result and stop: the files shared with bin/attempt-supervisor.mjs
server/hooks.ts        onRequest, run detached
server/api.ts          Express routes
web/                   React + React Flow UI; reads the broker through the Vite proxy /broker
```

Run `npm test` and `npm run typecheck` for Rails. Component tests (`*.test.tsx`) compile with
`tsconfig.test.json`. The Jira dashboard has separate checks. Run `npm --prefix jira test` and
`npm --prefix jira run typecheck` to cover it as well. See `PLAN.md` for module ownership.
