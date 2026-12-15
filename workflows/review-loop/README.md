# pstack · Review loop

Run `npm run workflow:install` with the local Rails API and broker running. The installer creates
a workflow beside the existing definitions. An identical installation is a no-op. To replace a
changed definition, pass its ID explicitly with `npm run workflow:install -- <workflow-id>`.
Set `RAILS_URL` for a different local port. Generate a portable API payload with
`node workflows/review-loop/build.mjs`. It embeds the scripts so agents need no access to this
source checkout.

Select **pstack · Review loop** in Runs and choose a Git project as the context. The default
models are Opus, GPT-6.3 Astra and Fable. Choose a different model for an independent opinion
than for the reviewer. The project needs Git, Bash, Node 22 and the project's own test tools.
Allow enough run steps for retries and multiple batches. A contested change with two batches
and a panel can exceed a 30-step limit. The installer never changes that limit.

| Mode | What to supply | Result |
|---|---|---|
| feature | Requested behavior and optional starting revision | A local branch with verified commits |
| fixes | The review text, report path or readable review link and the PR or branch | A local branch based on the reviewed head and a disposition for each finding |
| review | Head and target revisions, optionally a prior review | An independent engineering verdict in `engineering.md`, followed by `guide.md` if requested |

Frame pins the revisions. Setup creates a Git worktree at `data/runs/<id>/checkout` under
the Rails data directory. It leaves the project checkout alone. The branch for changes is
`rails-loop-<run-id>`. Review mode uses a detached checkout. Each independent reviewer works
in a separate temporary worktree. Review output is local. No automatic push, PR creation or
external posting occurs. Preserve the checkout until the work has been collected.

## Decisions and rework

The planner writes one design with short cards, numbered from 1. Adjacent low-risk units
can share a batch. Plans involving uncertain external observations, shared state or recovery
get an independent challenge. Settlement changes only affected decisions. A simple plan
can go straight to implementation. `fix_level` defaults to blocking and important findings.

- The builder can submit `concerns-N.json` with a stable issue ID, observable consequence
  and evidence. It records the implementation summary in `handoff-N.md`.
- The reviewer owns the plan, including necessary changes to earlier units. A verdict must
  explicitly address raised concerns, open issues and the latest external repair directive.
  A reviewer can reject a claim with evidence. A required change cannot be silently deferred.
- The controller keeps unresolved risks in `review-ledger.json`. The second unresolved exchange
  on one issue, or a second external rejection even across accepted fixes, triggers an
  independent opinion. Matching uses the stable ID or the same outcome after normalizing
  whitespace and case. The reviewer gives the binding decision. A binding fix gets one pass.
  The workflow stops for owner resolution if that decision still fails.
- A plan adjustment or dispute activates the automatic panel. `interrogate` selects whether
  to run the panel once for contested changes, for every change, or never. Standalone review
  always uses both seats. Cleanup and final integrated verification follow panel repairs.
  The final check requires a clean checkout, the verified commit and the current round's report.

## Interrupted work

Use Resume for an interrupted run. The agent inspects prior files and commits. Replaying
a controller step returns its recorded result without incrementing the dispute counter.

For a fresh run after cancellation or failure, enter the earlier run ID in `resume_plan` and
repeat the same request. Only this workflow's completed planning checkpoints are supported.
The importer requires the same project context, owner decisions, workflow version, source
commit, merge base, mode, fix level, request and review bytes. A changed input stops the
import. Start without `resume_plan` to plan afresh. The snapshot holds the draft, challenge
or settled cards and flat `repro-*` files. A new run builds in a new checkout. It never imports
old commits, task execution history or proof results.

## Reusing checks

Setup saves the proof helper in the run's artifacts. On a clean commit an agent can run

```sh
node "$WF_ARTIFACTS_DIR/rails-proof.mjs" --base "$WF_VAR_DIFF_BASE" \
  --profile "node $(node -v), npm $(npm -v), locked install" -- npm test
```

Use `--input path` for each external harness file. The helper checks the repository,
commit, baseline, command, profile, environment passed to the child, script and input
digests, and the stored log. It removes workflow and tmux variables from the child
environment. An interrupted or failed check does not produce a passing receipt.
Use `--fresh` to force another run. Run checks that depend on mutable services,
untracked dependencies, external state or timing directly. Only cache deterministic
checks. Reviewers still challenge test assumptions and verify integrated behavior
independently.

`npm test` exercises the scripts and the workflow through Rails with scripted agent
responses, temporary Git repositories and local fixtures. The executor tests use
isolated tmux sockets when tmux is available.
