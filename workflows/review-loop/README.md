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

## Tracking requirements and callers

Frame records the feature's required outcomes and failure cases in `requirements.json`.
Planning assigns each ID to a unit in `plan.json`. Each significant hazard and each
caller of a changed shared mechanism gets a testable outcome. For example, first load,
refresh and pagination may all invoke session recovery. Exercising refresh alone leaves
the other two callers unverified.

The file named by `coverage_file` holds the settled expectations. The reviewer can add
new criteria in a verdict's `additions` array. Rails saves a new revision and pins its
digest. Editing a unit card cannot remove a requirement. Before accepting a batch the
reviewer records evidence for each affected caller as updated, removed or unaffected.
Whole-change repairs revisit all callers. Final verification covers every criterion
exactly once on the verified commit, including anything added during rework.

## Decisions and rework

The planner writes one design with short cards, numbered from 1. Adjacent low-risk units
can share a batch. Plans involving uncertain external observations, shared state or recovery
get an independent challenge. Settlement changes only affected decisions. A simple plan
can go straight to implementation. `fix_level` defaults to blocking and important findings.
For a change in ownership or state, compare extending the current design with removing
duplicated decisions. Check what other readers observe when an operation stops halfway.
For risky tests, try a plausible broken implementation to see whether the test detects it.

- In fixes mode, Frame records original finding IDs and severities in `findings.json`.
  `triage.json` must account for each one. A disputed decision or an in-scope dismissal
  triggers an independent challenge and reviewer settlement even with zero proposed
  fixes. Deferring an in-scope issue requires an explicit owner decision. Delivery
  validates `dispositions.json` against triage and verification before generating the
  local report and any PR comment.
- The builder can submit `concerns-N.json` with a stable issue ID, observable consequence
  and evidence. It records the implementation summary in `handoff-N.md`.
- The reviewer owns the plan, including necessary changes to earlier units. A verdict must
  explicitly address raised concerns, open issues and the latest external repair directive.
  A reviewer can reject a claim with evidence. A required change cannot be silently deferred.
  Reopening a fixed or rejected issue requires new evidence.
- The controller keeps unresolved risks in `review-ledger.json`. The second unresolved exchange
  on one issue, or a second external rejection even across accepted fixes, triggers an
  independent opinion before further implementation. Matching uses the stable ID or the same
  outcome after normalizing whitespace and case. The independent agent tests the premise
  shared by the attempts. The reviewer gives the binding decision. If the fix still
  violates the same contract, the builder corrects it and the reviewer checks again.
  Two further unsuccessful reviews bring in another independent opinion. External
  rejections also get a fresh opinion on every second occurrence.
- A plan adjustment or dispute activates the automatic panel. `interrogate` selects whether
  to run the panel once for contested changes, for every change, or never. Standalone review
  always uses both seats. Cleanup and final integrated verification follow panel repairs.
  The final check requires a clean checkout, the verified commit and the current round's report.

### When the review needs an owner decision

Review and repair steps can flag an open issue with an explicit `owner_decision`.
Its `kind` is `requirement`, `scope` or `architecture`. The `question` states the choice
and `reason` explains why the existing agreement leaves it open. For example, when
the owner already requires uncertainty to remain unresolved, handling a tie between
timestamps is an engineering correction. Changing what the system may do while the
ordering is uncertain would need the owner's decision.

Rails groups only the new questions into a request with the evidence and proposed
corrections. Open the attached Markdown document in the run or Plannotator Inbox.
Reply in your own words. Requirements you leave unchanged still apply.

The controller waits before recording the round. It checks the answer against the run,
review and commit, then saves it with the issue IDs in `review-ledger.json`. The latest
reply appears directly in subsequent prompts as `owner_guidance`. A repeat of the same
question on the same issue reuses the answer, ignoring differences in whitespace and
case. Other disputes still get their independent opinion. An answer never marks a finding
fixed. The builder and reviewer remain responsible for implementing and verifying it.

## Evidence and blocked checks

Each reviewer saves a report and a list of reproducible probes in `seat-N.md` and
`seat-N.json`. Scripts, patches and logs live in the artifacts directory with a `seat-N-`
prefix. Both reports and all listed files must exist before Rails releases either worktree.
The reviewer who reconciles the findings can then rerun consequential claims.

For standalone reviews, each seat also identifies its candidates in `seat-N.json`.
The reconciler accounts for all candidates and all prior decisions in `engineering.json`.
Rails generates `engineering.md` and a reusable `review.json`. A blocker must identify
an introduced or amplified defect, cite a changed line in the pinned diff and include
the impact, evidence and remedy. Unresolved findings yield **Needs evidence** unless
a confirmed blocker already requires changes.

Repeated PR reviews pick up the latest completed review from this workflow with the
same project, repository and PR URL whose head is an ancestor of the current head.
For local ranges, set `prior_review` to a previous structured review run ID to opt in.
For older or external reports, supply the report in the request so Frame can record
the prior decisions and counterevidence. Reopening a rejected, fixed or deferred claim
requires fresh evidence. A new review still checks the current source.

Verify reports one of three outcomes.

| Outcome | What happens |
|---|---|
| PASS | Rails checks the commit, criterion IDs, actual observations, caller dispositions and evidence files. In fixes mode the report must also cover each active finding ID exactly once. |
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
original requirements or findings files. A changed input stops the import.
Start without `resume_plan` to plan afresh. The snapshot holds the draft, challenge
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
responses, temporary Git repositories and local fixtures. The terminal and execution
journeys use private tmux servers on sockets of their own when tmux is available.
