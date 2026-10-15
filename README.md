# rails workflows

Local runner for agent workflows. A workflow is a finite state machine drawn in a
React Flow editor. Each step is either an agent step (a plain-text dispatch given to
Claude Code or Codex) or a script step (bash). A run walks the machine inside its own
tmux session, one window per step, so you can attach and watch.

## Run

```
npm install
npm run dev        # API on :3001, UI on :5173
```

Open http://localhost:5173.

1. **Contexts**: name, working directory, and free text about the project.
2. **Workflows**: draw steps and edges, pick the initial step, save.
3. **Runs**: choose workflow + context, add an optional run dispatch, start.

Inspect a live run with the attach command shown on the run page:

```
tmux attach -t wf-<run id>
```

## How steps talk to each other

Every step ends its output with up to two lines:

```
OUTCOME: <label>          # which edge to take; required when a step has 2+ labelled edges
VARS: {"pr": "431"}       # variables for later steps
```

- Edge labels are the outcomes. One outgoing edge is always followed. No outgoing edge ends the run.
- Reserved labels: `*` fallback when nothing matches, `error` taken when the process exits non-zero.
- Variables are listed in every later prompt and exported to scripts as `WF_VAR_<KEY>` and `WF_VARS_JSON`.
- The reserved variable `cwd` moves all later steps into that directory, for example a worktree.
- A re-entered step sees the previous step's name, outcome and last message in its prompt.
- Pause takes effect at the next step boundary. Cancel kills the tmux session.
- `maxStepsPerRun` in config.json stops runaway loops.

## Agents

`config.json` holds the command line per agent. No permission flags are passed, so each CLI
runs with your own defaults (`~/.claude/settings.json`, `~/.codex/config.toml`).
Weekly quota and fallback live in the same file; usage is counted per dispatch in `data/usage.json`.

## Layout

```
shared/types.ts        domain model
shared/api.ts          HTTP contract
server/interfaces.ts   module contracts
server/store.ts        JSON files under data/
server/allocator.ts    agent quota + fallback
server/agents/         claude, codex, script adapters
server/executor.ts     tmux
server/fsm.ts          prompt composition, result parsing, transitions
server/engine.ts       run lifecycle and tick
server/api.ts          Express routes
web/                   React + React Flow UI
```

Tests: `npm test`. Typecheck: `npm run typecheck`.
