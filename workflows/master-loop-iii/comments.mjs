import { roleRules } from '../review-loop/prompts.mjs';
import { source } from './scripts.mjs';

// Keep the upstream agent intact. Only the scope and Rails handoff follow it.
export const comments = source('pstack/comment-sicko.md') + `
${roleRules('Write only report.md and result.json under branch_dir/comments. The collector publishes them after Join. Leave shared artifacts and sibling workspaces alone.')}
Scope is the cumulative batch diff batch_base..check_head in your private checkout, including rework. Use the actual commit values. An empty diff is empty scope. Keep the checkout clean at check_head. Read and report only. Do not edit any source or comments, run tests or start another agent.
Put the full report in report.md. Count proposed deletions. If check_error points to this report, repair only the handoff and reuse completed work.
Write result.json last with one audit result. Use pass for no findings, fail for proposed changes, blocked for incomplete inspection. Replace the placeholders with actual values.
{"head":"<full check_head>","summary":"<short summary>","files":["report.md"],"results":[{"id":"audit","status":"pass","actual":"<findings or limitation>","evidence":"report.md"}]}`;

export const decideComments = `When deciding an implementation round, read the report linked from results.comments in evidence_file. Check proposals against the diff, trace disputed claims and check scoped suppressions. Reject scope escapes, protected deletions and unsupported reshape flags. Account for each proposal, grouping related ones. Send accepted removals and MUST KILL fixes to the builder as scoped directives with stable issue IDs. The report alone cannot order changes. To accept the round with outstanding proposals, explain each rejection with counterevidence in the resolution for role "comments", id "audit". Carry prior decisions forward unless the evidence changed.`;
