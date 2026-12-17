import { pathToFileURL } from 'node:url';
import { decisions, ownerGuidance, roleRules } from '../review-loop/prompts.mjs';
import { graph } from '../master-loop/build.mjs';
import { build as previous } from '../master-loop-ii/build.mjs';
import { adjudication, weigh } from '../master-loop-ii/prompts.mjs';
import { compose } from './scripts.mjs';
import { verify, followUps } from './verify-prompt.mjs';
import { comments, decideComments } from './comments.mjs';

const ask = `Use ASK directly for a decision only the owner can make about scope, requirements or an agreed boundary. Explain the concrete issue, why it matters, the available choices and your recommendation in plain language. After the reply, apply it to this decision and update only the affected cards and brief. Keep the evidence and requirements the owner did not change. Resolve engineering choices yourself.`;
const guidance = 'Follow owner decisions in the current brief and cards. Where a decision affected the work, cite the asking step. Keep evidence separate from decisions.';
const issueIds = 'Preserve each existing issue ID exactly, including case (e.g. H1). Give new issues distinct, nonempty IDs without surrounding whitespace, commas or control characters.';
const tests = `On a shared machine, limit build and test parallelism explicitly (for example xcodebuild -jobs 2, Jest --maxWorkers=2). Use one private simulator at a time. Group its checks, save their evidence and shut it down before booting the next. Avoid overlapping a native build with simulator startup. Before a focused run, verify each intended test file exists and pass exact paths (Jest --runTestsByPath). Stop on an empty selector, an unexpectedly broad selection or a missing path. Inspect the selected tests and exit status before any retry.`;
const panel = `Use the pinned evidence and one targeted counterexample. In feature and fixes modes the final suite worker owns broad project checks. Leave full builds, type checks, lint sweeps and suite runs to that worker. In review-only mode retain required checks.`;
const consult = `If you need fresh architectural advice before revising a plan and have none for this round, save the question and evidence in proposal-<lap>.md and return OUTCOME: CONSULT. On return read revision-<lap>.md and finish your verdict. Consult at most once per round. When your verdict is complete return OUTCOME: DECIDED.`;

export function build() {
  const wf = previous();
  wf.name = 'Master Loop III';
  const {step, unlink, link, agent, chain, correction} = graph(wf);

  // A reviewer's ASK continues that same agent. Only an explicit RECHECK
  // after a changed prerequisite sends work back to the final workers.
  wf.steps = wf.steps.filter(s => s.id !== 'inconclusive');
  wf.edges = wf.edges.filter(e => e.from !== 'inconclusive' && e.to !== 'inconclusive');
  unlink('verify','checked');
  link('verify','checked','READY');
  link('verify','finalScope','RECHECK');
  step('verify').dispatch = verify;
  step('report').dispatch += '\n' + followUps;

  // The reviewer chooses whether to consult. This is a serial read-only
  // consultation like an independent opinion, with no second worker split.
  unlink('route','revisionArchitect');
  unlink('route','review');
  unlink('route','final');
  unlink('revisionArchitect','collectArchitecture');
  unlink('collectArchitecture','final');
  unlink('review','route');
  link('review','route','DECIDED');
  link('review','revisionArchitect','CONSULT');
  link('revisionArchitect','review');
  const architect = step('revisionArchitect');
  architect.bindings = {model:'architect'};
  architect.dispatch = roleRules() + `
Read proposal-<lap>.md, the goal, affected cards, actual source at check_head and the history of triggering failures. Independently reconstruct the model. Show the smallest change to ownership or operations that removes the first invalid step, what disappears and a valid path preserved. Give a falsifiable counterexample, or explain why the current model is adequate. Use revision-<lap>.md for advice. Leave code and decisions untouched. No tests or second review.`;
  step('route').name = 'Record verdict and count disputes';
  for (const s of wf.steps) {
    if (s.kind === 'script') s.script = compose(s);
    if (s.kind !== 'agent') continue;
    if (['review','final','reconcile','clean','verify'].includes(s.id)) delete s.ask;
    if (['implement','review','final','reconcile','clean','verify'].includes(s.id)) s.dispatch += '\n' + issueIds;
    if (['designSeat','behaviorSeat'].includes(s.id)) s.dispatch += '\n' + panel;
    if (['implement','inspect','focused','designSeat','behaviorSeat','integration','suite','mutation'].includes(s.id)) {
      s.dispatch += '\n' + tests;
    }
    s.dispatch = s.dispatch.replaceAll(decisions,ask).replaceAll(ownerGuidance,guidance)
      .replace('a stable kebab-case id','a stable ID')
      .replaceAll('any owner_guidance','applicable decisions in brief.md')
      .replace('including earlier owner answers','and relevant plan decisions')
      .replace(adjudication, 'When architecture_key matches this round, read architecture_file. ' + weigh);
  }
  agent('comments','Comment Sicko',3,3,'reviewer',true);
  step('comments').dispatch = comments;
  chain('roundSplit','comments','roundJoin');
  correction('gather','comments',1,4);
  for (const id of ['review','final']) step(id).dispatch += '\n' + decideComments;
  step('implement').dispatch += '\nApply only reviewer-approved Comment Sicko changes. Record actual removals, fixes and any remaining constraints in the handoff.';
  step('review').dispatch += '\n' + consult;
  return wf;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) console.log(JSON.stringify(build(),null,2));
