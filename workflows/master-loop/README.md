# Master Loop I

Select **Master Loop I** in Rails. This workflow starts with the [review loop](../review-loop/README.md) and keeps its feature, fixes and standalone review modes, branch selection, dispute policy, owner decisions and delivery checks. The installed workflow includes its own scripts and prompts. Editing either definition leaves already started runs on their original snapshots.

Run `npm run master-loop:install` to install through the local Rails API. Set `RAILS_URL` for a different local port. An identical definition is a no-op. Updating a changed definition requires the ID of this workflow, as in `npm run master-loop:install -- <id>`. The installer checks the saved definition. Use `node workflows/master-loop/build.mjs` to print the payload. Select `delivery=local` to disable publication for a run.

## Who runs each check

| Stage | Model variable | Responsibility |
|---|---|---|
| Plan | architect | Assign contracts, hazards, callers and acceptance checks to units. |
| Implement | builder | Write regressions, show the failure and fix, run directly affected checks and commit. |
| Map impact | analyst, default GPT-6.2 Sol | Compare the actual changes and dependencies with the preceding observations. Assign each affected check once. |
| Round split | tester, default Sonnet, and reviewer | Test affected behavior and inspect the implementation independently in parallel. |
| Decide | reviewer | Consider both reports, adjudicate counterexamples and adjust the plan. The independent opinion still precedes a binding decision on repeated disputes. |
| Final split | tester and independent | Run required project commands, cover the integrated journey and optionally challenge selected assertions in separate checkouts. |
| Final decision | reviewer | Match observations to the pinned commit, account for every mutation and decide pass, defect or inconclusive. |

The inherited independent review panel still runs once when selected. Standalone review takes the two-seat panel path and produces an engineering verdict. It never enters implementation or publication.

## Reading the evidence

Each round has a key such as `round-3`. After cleanup each final attempt gets a key such as `final-3-42`, using the step index so an inconclusive check can be retried without overwriting its first report.

1. `scope-<key>.json` pins the commit, changed paths, criteria, findings, open disputes and previous ledger reference.
2. `impact-<key>.json` assigns new, rerun, reuse, defer or retire to every target. The analyst must account for each changed path. Deferrals need a trigger and cannot survive final verification. Retirement requires authority and a check that the behavior was removed.
3. `assignments-<key>.json` lists exact IDs per worker. The final project and journey checks always run. The analyst can assign a required command criterion to the suite worker so integration can focus on behavior. An independent mutation worker runs only for one to three remaining high-risk gaps, with one deliberate defect per gap. A surviving change requires review. An inapplicable change supplies no proof.
4. The collector writes `evidence-<key>.json`. This is the next entry in the evidence ledger, separate from the reviewer's issue and decision history in `review-ledger.json`. Each entry records the previous digest, observed outcomes and the names and hashes of published files. The reviewer checks the actual observations, including cases where the probe only prints them.

Only a passing deterministic observation with a matching profile, check, dependency paths and intact evidence can carry forward. The script checks Git for changes to declared dependencies since the original observation. The analyst and reviewer must check the completeness of that list and the actual environment. Time-sensitive and external checks need fresh observations. Historical results retain the original commit. The proof helper's command cache still requires an exact commit match.

## What the run can see

Rails stores branch messages in the run and combines them at Join. Keep those messages short and safe to display. Each worker owns a separate Git worktree and a scratch directory in `branches/<key>/<role>` outside the public artifact directory. The panel uses `panel/seat-1` and `panel/seat-2`. This separates files by convention on a shared machine. It provides no OS access control between workers.

Workers write `result.json` last and list the exact evidence files to publish. After Join the collector checks the commit, clean worktrees, IDs and files. It publishes only the manifest and listed evidence under names such as `round-3-focused-replay.log`. Panel reports retain their existing seat prefixes. Unlisted files remain local to the run's scratch folders. The collector releases clean temporary checkouts after publication. The main implementation checkout remains available.

An incomplete map or worker report gets one correction by the responsible role while the other results stay in place. A valid failed or blocked check goes to the reviewer. A second malformed report, changed commit or conflicting publication stops the workflow. A missing mandatory final check uses the existing inconclusive route. An owner reply cannot waive verification.

Use `node --test workflows/master-loop/*.test.mjs` for the script fixtures. Run `npm test` for engine journeys using scripted agents and isolated repositories. Allow for the extra split, join and validation steps when sizing the run step limit.
