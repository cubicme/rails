import { prompts, instructions, brief, callers, risk, cause, scope, verdict, roleRules, challengeTask, verificationOutcomes, checks } from '../review-loop/prompts.mjs';

const wait = `Wait for every process you start. Prefer foreground commands with a sensible timeout or wait on the actual process handle. Never sleep for a guessed test duration or poll for a log line. Await exit, inspect the observations, then close your fixtures. Use isolated ports, sockets, temp paths and test accounts. Avoid concurrent stress on shared resources. If a required exclusive resource is occupied, use its reservation mechanism or report the missing prerequisite. Never disturb another run.`;

const impact = `You own the test impact map. If check_error is set for this map, correct just that error and resubmit the map. Read scope_file, its previous evidence entry if any, goal.md, relevant cards, handoff-<lap>.md and the current directive, concerns and owner guidance. Inspect base..head from scope_file including the actual diff, tests, shared dependencies, callers, configuration, fixtures and deleted files. Check the expected outcome before looking at prior passes. Do no execution of tests or project edits. Keep the plan concise.
Write impact-<check_key>.json in the run artifacts. Take head and IDs literally from scope_file. Example
{"head":"<full check_head>","checks":[{"id":"A1","action":"rerun","why":"replay changed","check":"withhold acknowledgement and count live writers","paths":["src/launch.ts","tests/launch.ts"]}],"other":[{"path":"README.md","why":"wording only"}]}
Cover every target exactly once. Include every changed path in at least one paths array or explain it in other. Include unchanged dependencies too. Use exact repo-relative file paths. Group checks sharing a probe by using the same check text while keeping a row per ID. Record the expected observation and a control. Include every affected caller. Give the reviewer any missing criteria to add.
- new or rerun requests focused evidence. Inspect existing valid proof on this head before asking for a rerun. Live issues always get a current check.
- reuse only a previous passing deterministic observation for the same ID. Copy its check and paths unchanged, copy observation.profile into profile. Confirm identical command, environment, inputs, expectations and affected behavior. Give the concrete justification in why. If the chain is incomplete or the result depends on timing, external state, mutable fixtures or changed dependencies, use rerun. Reuse preserves historical provenance.
- retire only for a criterion with explicit authority to remove that behavior. Supply authority and a check of the removal. Keep the ID. Never waive an obligation.`;

const adjudicate = `Read evidence_file and handoff-<lap>.md, inspect the actual diff, then adjudicate inspection and focused results together. Check the analyst's dependencies, old proof, deferred triggers and caller coverage. Account for every concern. Inspect actual observations even when exit is zero. Request a targeted correction for a real defect. Resolve a narrow ambiguity with the smallest discriminating probe. Keep full project checks and mutation work for their assigned final workers. Do not repeat the parallel review.`;
const resolutions = `Before accepting despite a fail or blocked result include resolutions in the verdict, one per exception, e.g. [{"role":"focused","id":"A1","reason":"counterexample disproved by both controls","evidence":"countercheck-1.log"}]. Each must cite an existing flat file with specific counterevidence. Never accept an unmet requirement. Escalation is automatic on the second unresolved exchange.`;

const roles = {
  inspect: `Own the single review result. Independently inspect the cumulative batch diff and the latest changes since round_base. Trace the shared contract through real producers and all callers. Challenge the riskiest assumption with one small counterexample when necessary. Check the impact map for unsafe reuse, omissions and missed refactors. Do not repeat the focused worker's checks. Save candidate findings with stable IDs, triggering observations, consequence, counterevidence and a minimal remedy. Use fail for a demonstrated defect, pass for no blocking finding. The reviewer decides.\n${risk}\n${scope}`,
  focused: `Execute only jobs.focused. Verify the builder's red and green evidence first. For adequate checks on this exact commit, cite the inspected evidence in your own report instead of repeating it. Run only missing focused regressions and changed real boundaries, including controls. Group shared probes and report the observed outcome for each assigned ID. An empty list needs no tests. Send suspected defects and evidence back for review. No full suite, mutation testing or project edits.`,
  integration: `Own jobs.integration. Exercise journey on verify_sha with a fresh integrated happy path, negative control and interactions between batches. Inspect the production boundaries and actual callers. Cover each other assigned ID, including the original triggers of findings. Respect project validation rules. For mandatory project commands use the suite worker's separate result in adjudication and concentrate here on the behavioral outcome. No mutation testing or duplicate project runs.`,
  suite: `Own jobs.suite. Report project plus each assigned command criterion from the same execution. Read goal.md, the original request, requirements and project rules for the complete list of mandatory commands, profiles and environments. Execute the full project checks once on verify_sha, including required variants. Compare failures to the same baseline and include commands, statuses, expected failures and actual logs. A known out-of-scope failure can be reported as such only with baseline evidence. Do not write in shared checkout or read other parallel results. On an inconclusive retry inspect the prior final evidence at this identical SHA and reuse completed deterministic checks only if their environment and inputs match. Retry all missing or invalid checks. No mutation testing or exploratory probes.`,
  mutation: `Own jobs.mutation only. For each assigned mutate hypothesis run one minimal deliberate defect against a focused passing control on verify_sha. Use a disposable copy and restore it. Each test must reach the intended path. No full suite, generated mutant matrix or prior mutation sweep. Report pass only when the target test catches the intended change, survived when the test stays green, invalid for an inapplicable change or unrelated failure, blocked for a missing prerequisite. Explain equivalence and any observable risk. A survivor needs adjudication. Do not fix the product or block on a mutation score.`,
};

function privateRules(folder) {
  return roleRules('Read shared run artifacts as inputs. Put all reports, output files and private fixtures in ' + folder + '. This private folder is mandatory. The collector handles the standard Rails instruction to share artifacts by publishing your selected files after Join. Never write shared files yourself or inspect sibling workspaces.');
}

function worker(role) {
  const dir = 'the ' + role + ' subdirectory of branch_dir';
  return `${privateRules(dir)}
${wait}
Read the file named by assignment_file, goal.md, any owner_guidance and relevant handoff and probes. Your isolated checkout must stay clean at check_head. Provision missing dependencies using the project rules. Check ignored dependencies against the lockfile. Use the same toolchain and environment as the baseline. You own jobs.${role} in the assignment file.
${roles[role]}
If check_error identifies your output, repair only the reported omission. Reuse completed evidence and never invent missing observations.
Write result.json last in ${dir}. Use this shape
{"head":"<full check_head>","summary":"one sentence","files":["proof.log"],"results":[{"id":"<exact assigned ID>","status":"pass","actual":"one live writer after recovery","evidence":"proof.log"}]}
Return exactly one result per assigned ID. For no IDs, use empty files and results arrays. Each evidence value names a listed nonempty flat file in your own directory. List only files to publish, with simple alphanumeric, dot, underscore and hyphen names. Record commands, meaningful controls, observations and limitations, excluding secrets. Include a profile string on a passing row ONLY for a deterministic check with a known complete dependency list. Identify runtime, toolchain, command, relevant environment, dependencies and harness digests so the analyst can verify future reuse. Omit profile if unsure. ${role === 'mutation' ? 'Use the mutation statuses above.' : 'Use pass, fail or blocked. A missing check is blocked.'} Keep your final message short and safe to display in the run. No routing variables or decisions.`;
}

export function dispatch(id) {
  if (Object.hasOwn(roles,id)) return worker(id);
  if (id === 'designSeat' || id === 'behaviorSeat') {
    const dir = 'the ' + (id === 'designSeat' ? 'seat-1' : 'seat-2') + ' subdirectory of panel_dir';
    const task = id === 'designSeat' ? prompts.designSeat :
      'Independently exercise the promised behavior. Probe one controlled failure or timing boundary and compare the test substitute with the real boundary. Leave mutation campaigns to final verification.';
    return instructions(id,task,dir,privateRules(dir)) + '\n' + wait;
  }
  const tasks = {
    challenge: challengeTask + '\nCheck the actual path and the control. No broad test sweeps.',
    plan: prompts.plan + '\nName the relevant dependencies and smallest discriminating checks on each card. List required final project commands and profiles in brief.md.',
    implement: `${brief}
Work in the isolated checkout. Inspect prior commits and the handoff on retry. Read evidence_file when present, especially failed observations, their original commits and the reviewer’s counterevidence. Reuse existing probes and preserve their triggers. Address this batch or the precise repair directive. ${callers}
${cause}
${risk}
Try to invalidate the riskiest assumption. Start a fix with a failing regression or the closest useful executable probe, then show the corresponding green outcome. Use the caller-visible result, a healthy control and the actual failing path. Reuse the reviewer's probe where possible. Run directly affected tests only. Leave project-wide checks and mutation testing to final verification unless an explicit owner or project rule requires an earlier check. Keep commits small, clean and separate by unit. If evidence conflicts or the design needs a new mechanism, stop and write concerns-<lap>.json as an array of {"id":"stable-issue-id","outcome":"observable consequence","evidence":"counterexample and proposed amendment"}. Reviewer owns the decision.
${checks}
Write handoff-<lap>.md with the commit range, changed behavior, dependencies, affected callers and dispositions, decisions, precise red/green proof paths and remaining risks. Cite concerns when present. Supply the execution commands and observed results once. Identify missing checks. Do not build a new test plan.`,
    impact: impact + '\nUse defer only for future or integrated checks, with a specific until trigger. Check changed behavior now. Leave mutation testing and full checks to final verification.',
    finalImpact: impact + '\nThis is final verification after cleanup. Also inspect diff_base..verify_sha, panel.md when present and any inconclusive report. Resolve every deferred obligation. No deferrals remain. Mandatory jobs journey and project are added automatically. Add "worker":"suite" to new or rerun rows for required commands so only the suite worker runs them. Other current rows go to integration. Select zero to three material unresolved test gaps on new or rerun rows using mutate with one precise plausible defect per row. Skip mutation when red/green evidence already discriminates. Preserve explicit user requirements.',
    review: `${brief}\n${adjudicate}\n${resolutions}\n${verdict}\nWrite verdict-<lap>.json with the numeric lap.`,
    final: prompts.final + '\nWhen deciding on the same implementation round also read evidence_file. ' + resolutions,
    verify: `Read evidence_file and compare the original request, goal, coverage_file, prior ledger, panel and any inconclusive report to actual results. Adjudicate the independent observations on verify_sha. Check all inherited assumptions, profiles and evidence. Do not repeat the full checks. Verify any doubtful claim narrowly. All assigned integration and project results must pass. A demonstrated failure is DEFECT. A blocked mandatory check is INCONCLUSIVE. For a survivor, require a reachable unmet contract before requesting repairs. An invalid mutation proves nothing. If mutation testing was explicitly required, missing proof is inconclusive.
${scope}
${verificationOutcomes('final-1-22-integration-retry.log', 'final-1-22-integration-retry.log')}
For PASS each criterion and active finding must cite its exact checks[].observation.evidence filename from evidence_file. Use the original criterion and finding IDs in verification-<lap>.json. Keep original source commits clear for historical evidence. Include mutations, one per assigned mutation, e.g. [{"id":"A1","decision":"caught","reason":"the intended assertion failed"}]. Use caught for pass. Otherwise justify equivalent, nonblocking or inconclusive. Preserve limitations in the report.`,
    report: prompts.report + '\nFor verified work cite the evidence ledger, final suite and integration results, historical evidence and any mutation limitations in the local run summary.',
  };
  return instructions(id,tasks[id]) + '\n' + wait;
}
