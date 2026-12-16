# Master Loop II

Run `npm run master-loop-ii:install` to add **Master Loop II** to local Rails. The installer checks the saved definition and skips identical installs. To update an existing copy after editing its source, pass its own ID with `npm run master-loop-ii:install -- <id>`. Select the new workflow when starting a run. Existing runs keep their snapshots.

This version builds on [Master Loop I](../master-loop/README.md). The new steps use the existing `architect` model in fresh sessions, separate from planning and implementation. The reviewer decides which advice to use. The independent second opinion still runs after two unresolved exchanges.

## When the architect runs

| Trigger | Parallel work | Who uses the advice |
|---|---|---|
| A draft goes to challenge, including a disputed triage decision | The challenger checks risky assumptions while the architect checks the proposed domain model against the code. | The reviewer settles the plan and records the decision in `design.md`. |
| An open issue returns for rework, the builder raises a concern, or a whole-change repair returns for inspection | The architect examines the current model and history alongside the inspector and focused tester. | The reviewer uses all three reports to decide the round and revise affected cards. |
| The reviewer first proposes an adjustment with no advice for the current round | The controller holds the draft, obtains one consultation, then returns to the same review step. | The ordinary or binding reviewer finishes the verdict. The draft consumes no dispute exchange and the completed checks stay in place. |

The decision to consult uses the pinned issues and repair phase. A later clean batch can skip the architect even when the lap number is high. A new failure with a different name can still trigger a consultation. Standalone review and final verification keep the existing checks.

## What the architect contributes

The architect traces ordinary calls that can produce the reported outcome. It checks the real implementation, its history, the original observations and owner decisions. Plans and past explanations are hypotheses. A structural recommendation must show which operation becomes impossible, how the model enforces that guarantee, and which valid behavior must survive. Local fixes and insufficient evidence are valid conclusions. No maintained responsibility map is required.

Each consultation gets a detached checkout at the pinned commit and a private folder under `branches/<key>/architecture`. The collector publishes only `<key>-architecture-analysis.md` and `<key>-architecture-result.json`. For planning, the key is `plan` and the collector includes the advice in the saved `challenge.md` for checkpoint recovery. For implementation, the key is `round-<lap>`. The reviewer must record an `architecture` decision of `adopt`, `adapt` or `decline` with a reason and concrete evidence in the verdict. An advisory report cannot open an issue, waive a test or issue a binding directive.

A malformed report or missing review response gets one correction. A changed checkout, conflicting publication or altered round report stops the decision. Run `node --test workflows/master-loop-ii/*.test.mjs` for script fixtures and `npm test` for the engine journeys using scripted agents and temporary Git repositories.
