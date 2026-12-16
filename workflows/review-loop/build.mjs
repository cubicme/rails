import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { instructions } from './prompts.mjs';

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
const proof = read('../../bin/rails-proof.mjs');
export const environment = read('./environment.mjs');
const runtime = environment + read('./runtime.mjs');
const control = read('./control.mjs');
const coverage = read('./coverage.mjs');
const triage = read('./triage.mjs');
const review = read('./review.mjs');
const delivery = [read('./hosting.mjs'), triage, read('./deliver.mjs')].join('\n');

// Embed only the helpers used by this action. The installed graph is self-contained.
export function embedded(action) {
  if (action === 'deliver') return delivery;
  if (action === 'route') return coverage + '\n' + control;
  if (['next', 'rework'].includes(action)) return control;
  return [
    ...(['prepare', 'draft', 'settled', 'checked'].includes(action) ? [coverage] : []),
    ...(['prepare', 'draft', 'settled'].includes(action) ? [triage] : []),
    ...(['prepare', 'collect', 'verdict'].includes(action) ? [review] : []),
    runtime,
  ].join('\n');
}

function shell(action) {
  const body = embedded(action);
  if (action === 'opinionReady') action = 'opinion';
  const install = action === 'prepare'
    ? 'cat > "$WF_ARTIFACTS_DIR/rails-proof.mjs" <<\'END_PROOF\'\n' + proof + '\nEND_PROOF\n' : '';
  return 'set -euo pipefail\n' + install +
    "node --input-type=module - " + action + " <<'END_ACTION'\n" + body + '\nEND_ACTION\n';
}

const variables = [
  { name: 'mode', type: 'enum', options: ['feature', 'fixes', 'review'], default: 'feature',
    description: 'Build a feature, fix a supplied review, or independently review a pinned change.' },
  { name: 'delivery', type: 'enum', options: ['auto', 'local'], default: 'auto',
    description: 'Auto opens a ready PR for a feature or pushes fixes and comments on the existing PR. Local skips publication. Reviews always stay local.' },
  { name: 'fix_level', type: 'enum', options: ['blocking', 'important', 'all'], default: 'important',
    description: 'Fixes mode includes this severity and higher.' },
  { name: 'resume_plan', type: 'string', default: '',
    description: 'Optional previous run ID for the same planning inputs. Resume within a run needs no ID.' },
  { name: 'prior_review', type: 'string', default: '',
    description: 'Review mode only. Optional earlier review run ID. PR reviews automatically reuse matching previous decisions.' },
  { name: 'interrogate', type: 'enum', options: ['auto', 'always', 'never'], default: 'auto',
    description: 'Run the independent panel once for contested work, for every change, or skip. Review mode always runs it.' },
  { name: 'guide', type: 'boolean', default: 'false', description: 'In review mode add a guide after the engineering verdict.' },
  { name: 'architect', type: 'model', default: 'opus', description: 'Frames the request, designs the change and plans the work.' },
  { name: 'builder', type: 'model', default: 'opus', description: 'Implements and tests changes, checks commits and reports results.' },
  { name: 'reviewer', type: 'model', default: 'gpt-6.3-astra', description: 'Owns plan changes and final decisions.' },
  { name: 'independent', type: 'model', default: 'fable', description: 'Challenges plans, checks behavior and gives second opinions. Choose a model different from the builder and reviewer.' },
  ...['wt_1', 'wt_2'].map(name => ({ name, type: 'string', default: '', description: 'Set by the panel. Leave empty.' })),
];

export function build() {
  const steps = [];
  const edges = [];
  const node = (id, name, x, y, spec) => steps.push({
    id, name, position: { x: x * 300, y: y * 170 }, model: '', dispatch: '', script: '', ...spec,
  });
  const script = (id, name, x, y) => node(id, name, x, y, { kind: 'script', script: shell(id) });
  const agent = (id, name, x, y, model, ask = false, cwd) => node(id, name, x, y, {
    kind: 'agent', effort: 'high', dispatch: instructions(id), ...(!ask && { ask: false }),
    bindings: { model, ...(cwd && { cwd }) },
  });
  function link(from, to, label) {
    edges.push({ id: [from, to, label].filter(Boolean).join('-'), from, to,
      rule: label ? { kind: 'outcome', label } : { kind: 'always' } });
  }
  function branch(from, targets) {
    for (const [label, to] of Object.entries(targets)) link(from, to, label);
  }

  agent('frame', 'Frame', 0, 0, 'architect', true);
  script('prepare', 'Pin inputs and resume planning', 1, 0);
  agent('plan', 'Plan or triage', 2, 0, 'architect', true);
  script('draft', 'Check draft', 3, 0);
  agent('challenge', 'Challenge risky assumptions', 3, -1, 'independent');
  script('challenged', 'Save challenge', 4, -1);
  agent('settle', 'Settle disputed points', 5, -1, 'reviewer', true);
  script('settled', 'Check settled plan', 5, 0);
  link('frame', 'prepare');
  branch('prepare', { PLAN: 'plan', CHALLENGE: 'challenge', SETTLE: 'settle', READY: 'settled', INSPECT: 'panel' });
  link('plan', 'draft');
  branch('draft', { CHALLENGE: 'challenge', READY: 'next', NONE: 'report' });
  link('challenge', 'challenged');
  link('challenged', 'settle');
  link('settle', 'settled');
  branch('settled', { READY: 'next', NONE: 'report' });

  script('next', 'Next batch', 6, 0);
  script('lap', 'Start round', 6, 1);
  agent('implement', 'Implement or raise concerns', 5, 1, 'builder');
  // The controller groups owner decisions from the verdict and pins their evidence.
  agent('review', 'Review and revise plan', 4, 1, 'reviewer');
  script('route', 'Resolve or escalate', 4, 2);
  agent('opinion', 'Independent dispute review', 3, 2, 'independent');
  script('opinionReady', 'Record independent opinion', 3, 3);
  agent('final', 'Reviewer decides', 4, 3, 'reviewer');
  branch('next', { MORE: 'lap', DONE: 'panel' });
  link('lap', 'implement');
  link('implement', 'review');
  link('review', 'route');
  branch('route', { ACCEPT: 'next', REWORK: 'lap', OPINION: 'opinion' });
  link('opinion', 'opinionReady');
  link('opinionReady', 'final');
  link('final', 'route');

  script('panel', 'Prepare independent checks', 7, 0);
  node('split', 'Parallel reviewers', 8, 0, {kind:'split'});
  agent('designSeat', 'Check design and contracts', 9, -1, 'reviewer', false, 'wt_1');
  agent('behaviorSeat', 'Check behavior and failures', 9, 1, 'independent', false, 'wt_2');
  node('join', 'Collect both reviews', 10, 0, {kind:'join'});
  script('collect', 'Validate panel evidence', 11, 0);
  agent('reconcile', 'Verify panel findings', 11, 1, 'reviewer');
  script('rework', 'Check for repeated repairs', 8, 2);
  branch('panel', { SKIP:'clean', RUN:'split' });
  for (const seat of ['designSeat','behaviorSeat']) {
    link('split', seat);
    link(seat, 'join');
  }
  link('join','collect');
  branch('collect',{ REVIEW:'engineering', PANEL:'reconcile' });
  branch('reconcile',{ CLEAR:'clean', REPAIR:'rework' });
  branch('rework',{ BUILD:'lap', OPINION:'opinion' });

  agent('clean', 'Check scope and commit hygiene', 10, 2, 'builder');
  script('pin', 'Pin final commit', 10, 3);
  agent('verify', 'Verify integrated behavior', 9, 3, 'reviewer');
  script('inconclusive', 'Retry blocked verification', 9, 4);
  script('checked', 'Match evidence to final commit', 8, 3);
  agent('report', 'Report results', 7, 3, 'builder');
  script('deliver', 'Deliver verified changes', 6, 3);
  branch('clean',{ CLEAN:'pin', REPAIR:'rework' });
  link('pin','verify');
  branch('verify',{ PASS:'checked', DEFECT:'rework', INCONCLUSIVE:'inconclusive' });
  branch('inconclusive',{ RETRY:'verify' });
  link('checked','report');
  link('report','deliver');

  agent('engineering', 'Reconcile engineering verdict', 11, -1, 'independent');
  script('verdict', 'Engineering verdict ready', 10, -2);
  agent('guide', 'Optional guide', 9, -2, 'builder');
  node('done','Review available',8,-2,{ kind:'script', script:'printf "Engineering review in %s/engineering.md\\n" "$WF_ARTIFACTS_DIR"' });
  link('engineering','verdict');
  branch('verdict',{ GUIDE:'guide', DONE:'done' });
  link('guide','done');
  return { name: 'pstack · Review loop', initialStepId: 'frame', variables, steps, edges };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) console.log(JSON.stringify(build(), null, 2));
