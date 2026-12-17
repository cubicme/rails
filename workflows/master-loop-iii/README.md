# Master Loop III

Install with `npm run master-loop-iii:install`. The installer creates a separate
workflow and verifies its saved definition. To update a differing copy, pass its
ID after `--`. Existing runs continue with the version captured when they started.

This version keeps [Master Loop II](../master-loop-ii/README.md)'s model roles,
private parallel checkouts, impact mapping, independent reviews, final mutation
probes and delivery controls. It changes who interprets a decision.

## Engineering decisions

The builder raises concerns with stable IDs. The reviewer checks the code and
evidence, decides which concerns are real, and updates the affected cards.
Two unresolved exchanges for one ID send it to an independent opinion. The
reviewer then gives the binding verdict. Equal wording on separate IDs is fine.

The architect still inspects contested plans and repeated work in parallel.
A reviewer who needs fresh advice before changing a plan can return `CONSULT`
once with a proposal. The architect gives advice, the reviewer returns
`DECIDED`, and only the completed verdict enters the ledger.

Use the engine's `ASK` for a decision only the owner can make. The asking
agent receives and interprets the answer, then records its effect in the
relevant plan or verification result. There is no separate owner-answer ledger.

## Comment Sicko

Each implementation round runs [pstack 0.15.51's original Comment Sicko](pstack/comment-sicko.md)
in parallel with inspection and focused checks. It uses the reviewer model
(Astra by default) in a private checkout and reads the cumulative batch diff,
including rework. The workflow embeds the agent verbatim and appends the scope
and report instructions. The [upstream license](pstack/LICENSE) accompanies it.

Open `round-<lap>-comments-report.md` in the run artifacts to see proposed
deletions, refactor targets and skips. The collector checks the checkout is
clean and publishes the report after Join. The reviewer decides what to keep,
records counterevidence for dismissed findings and sends accepted changes
to the builder. Final verification and standalone review skip this step.

## Final verification

The verifier can take three paths.

- `READY` records the delivery decision at the pinned commit.
- `DEFECT` sends a demonstrated failure for repair.
- `RECHECK` remaps the work when a prerequisite has changed and new evidence
  is needed. An answer alone never schedules a new round of testing.

A genuinely external check may need a build that can only exist after delivery.
The verifier names the affected IDs and options in its question. If the owner
accepts responsibility, the verifier leaves the observation blocked and records
the asking step and the event that will make verification possible. Delivery
appends those outstanding checks to the PR or review dispositions.

Scripts validate the commit, evidence, coverage, and existence of a user answer
in that verification attempt. The verifier is responsible for interpreting
consent and limiting the handoff to the checks the owner accepted. Failed
observations, the integrated journey, project checks and findings cannot be
transferred. A handoff provides no authorization to upload or submit a build.
