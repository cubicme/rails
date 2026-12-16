# pstack · Review loop

Run `npm run workflow:install` with the local Rails API and broker running. The installer creates
a workflow beside the existing definitions. An identical installation is a no-op. To replace a
changed definition, pass its ID explicitly with `npm run workflow:install -- <workflow-id>`.
Set `RAILS_URL` for a different local port. Generate a portable API payload with
`node workflows/review-loop/build.mjs`. It embeds the scripts and selected pstack guidance
for each role. Agents need neither this source checkout nor a local pstack installation.

Select **pstack · Review loop** in Runs and choose a Git project as the context.
Each role has its own model selector. Changing `builder` leaves planning and both review
seats unchanged.

| Variable | Default | Work |
|---|---|---|
| `architect` | Opus | Frame the request, triage findings, design the change and plan the units |
| `builder` | Opus | Implement, test, raise concerns, check commits, report results and write the optional guide |
| `reviewer` | GPT-6.3 Astra | Settle and revise the plan, check design, decide disputes and verify the integrated change |
| `independent` | Fable | Challenge assumptions, check behavior and failures, give second opinions and reconcile standalone reviews |

For an independent check, choose a model for `independent` that differs from both
`builder` and `reviewer`. The project needs Git, Bash, Node 22 and the project's own test tools.
Allow enough run steps for retries and multiple batches. A contested change with two batches
and a panel can exceed a 30-step limit. The installer never changes that limit.

| Mode | What to supply | Result |
|---|---|---|
| feature | Requested behavior and any explicit base branch | Verified commits on a new branch and a ready PR or MR targeting the selected base |
| fixes | Review text, report path or readable review link and the existing PR or MR | Verified fixes on the original source branch and one comment covering the findings |
| review | A local `BASE..HEAD` range or head and target revisions, optionally a prior review | An independent engineering verdict in `engineering.md`, followed by `guide.md` if requested |

## Branches and delivery

For a feature, Frame looks for a base in the request, then the ticket, then the project
instructions. Otherwise setup asks `origin` for its live default branch and fetches that tip.
The caller's current branch and cached `origin/HEAD` do not select the base. Setup rejects
an unknown base or an existing topic branch. Frame names the branch using project
conventions, with `rails-loop-<run-id>` as a fallback.

For PR fixes, setup fetches the source and target tips and starts an isolated
`rails-loop-<run-id>` branch at the PR head. For review, use an ancestor as BASE
to review exactly `BASE..HEAD`. Otherwise the comparison starts at the merge base.
Setup creates a Git worktree at `data/runs/<id>/checkout` and leaves the project
checkout alone. Review uses a detached checkout. Each independent reviewer works in
a separate temporary worktree.

`delivery=auto` is the default. Use an authenticated Git remote on GitHub.com or
GitLab.com and the corresponding CLI (`gh` or `glab` with API access). Source and
target must be in the same repository on origin. Only the final script publishes.
It checks the pinned destination, branch, clean tree and verified commit. It never
force pushes or merges. A moved source branch stops delivery for reconciliation.

- Features push the verified commit and open a ready request. On retry, a matching
  open request at that commit gets its title and description updated.
- Fixes push new commits and post a disposition table on the existing request.
  A zero-fix plan posts the table without pushing. Retries check the run marker
  before posting. The final step reports the URL and delivered commit.
- Choose `delivery=local` to keep the results in Rails. A prohibition on publication
  in the request or project rules also directs Frame to choose local delivery.
  Standalone reviews, explicit local feature starts by commit and fixes to local
  ranges without a PR always stay local. Preserve the checkout until you collect the work.

## Decisions and rework

The planner writes one design with short cards, numbered from 1. Adjacent low-risk units
can share a batch. Plans involving uncertain external observations, shared state or recovery
get an independent challenge. Settlement changes only affected decisions. A simple plan
can go straight to implementation. `fix_level` defaults to blocking and important findings.
For a change in ownership or state, compare extending the current design with removing
duplicated decisions. Check what other readers observe when an operation stops halfway.
For risky tests, try a plausible broken implementation to see whether the test detects it.

- The builder can submit `concerns-N.json` with a stable issue ID, observable consequence
  and evidence. It records the implementation summary in `handoff-N.md`.
- The reviewer owns the plan, including necessary changes to earlier units. A verdict must
  explicitly address raised concerns, open issues and the latest external repair directive.
  A reviewer can reject a claim with evidence. A required change cannot be silently deferred.
- The controller keeps unresolved risks in `review-ledger.json`. The second unresolved exchange
  on one issue, or a second external rejection even across accepted fixes, triggers an
  independent opinion before further implementation. Matching uses the stable ID or the same
  outcome after normalizing whitespace and case. The independent agent tests the premise
  shared by the attempts. The reviewer gives the binding decision. A binding fix gets one pass.
  If the correction still fails review or later verification, the run waits for the owner.
- A plan adjustment or dispute activates the automatic panel. `interrogate` selects whether
  to run the panel once for contested changes, for every change, or never. Standalone review
  always uses both seats. Cleanup and final integrated verification follow panel repairs.
  The final check requires a clean checkout, the verified commit and the current round's report.

### Answering a disputed review

Rails groups the unresolved binding findings in one request. Open the attached Markdown
document in the run or Plannotator Inbox to see each issue, the evidence and the proposed
correction. Reply in your own words. You can name an issue ID to narrow its scope or
describe what the implementation must guarantee. Requirements you leave unchanged still apply.

The controller waits before recording the round. It checks the answer against the run,
review and commit, then saves it with the issue IDs in `review-ledger.json`. The latest
reply appears directly in subsequent prompts as `owner_guidance`. The builder gets one
correction and the reviewer checks the result. Other disputes still get their independent
opinion. If a binding correction fails again, Rails asks again. An answer never marks a
finding fixed.

## Evidence and blocked checks

Each reviewer saves a report and a list of reproducible probes in `seat-N.md` and
`seat-N.json`. Scripts, patches and logs live in the artifacts directory with a `seat-N-`
prefix. Both reports and all listed files must exist before Rails releases either worktree.
The reviewer who reconciles the findings can then rerun consequential claims.

Verify reports one of three outcomes.

| Outcome | What happens |
|---|---|
| PASS | Rails checks the commit and evidence files. In fixes mode the report must cover each active ID from the settled plan exactly once, with expected and actual observations. |
| DEFECT | A demonstrated failure enters the review ledger. Repeated failures go straight to the independent opinion. |
| INCONCLUSIVE | The verifier records the missing prerequisite in `inconclusive-N.md` and retries once on the same commit. Another inconclusive result waits for an owner response. The response retries verification and cannot waive it. |

The scripts check coverage and file integrity. The reviewer judges whether the observations
prove the claimed behavior. Unchanged baseline issues outside the request stay in the report
as notes.

## Interrupted work

Use Resume for an interrupted run. The agent inspects prior files and commits. Replaying
a controller step returns its recorded result without incrementing the dispute counter.

For a fresh run after cancellation or failure, enter the earlier run ID in `resume_plan` and
repeat the same request. Only this workflow's completed planning checkpoints are supported.
The importer requires the same project context, owner decisions, workflow version, source
and target commits, base branch, PR identity, merge base, mode, fix level, request and
review bytes. A changed input stops the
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
