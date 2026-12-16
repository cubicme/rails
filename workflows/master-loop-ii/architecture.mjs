// Embedded with the same environment and private checkout protocol as Master Loop I.
const lap = v('lap');
const round = 'round-' + lap;
const binding = v('opinion_lap') === lap;
const reviewer = binding ? 'BINDING' : 'REVIEW';
const role = 'architecture';
const empty = {
  architecture_key:'', architecture_head:'', architecture_file:'', architecture_digest:'',
  architecture_reason:'', architecture_error:'', work_architecture:'',
};
const filled = value => typeof value === 'string' && !!value.trim();

function start(key, sha, reason) {
  if (sha !== cleanHead()) throw Error('Architecture checkout changed before dispatch');
  report('CONSULT', {...empty, architecture_key:key, architecture_head:sha, architecture_reason:reason,
    ...openBranches(key,[role],sha)});
}

function roundGate() {
  const raw = text(v('scope_file'));
  const scope = JSON.parse(raw);
  if (digest(raw) !== v('scope_digest') || scope.key !== round || scope.head !== v('check_head')) {
    throw Error('Expected the current pinned round');
  }
  // A rework always carries an open issue. The scope also includes concerns
  // raised by the builder. Only use plan_check to name the reason for the call.
  if (v('phase') === 'whole') return start(round,scope.head,'repair');
  if (scope.targets.some(item => item.kind === 'issue')) {
    return start(round,scope.head,v('plan_check') ? 'repeat' : 'concern');
  }
  report('SKIP',empty);
}

function receipt(key) {
  return digest(JSON.stringify(['result.json','analysis.md'].map(name =>
    digest(bytes(key + '-architecture-' + name)))));
}

function collect(plan) {
  const key = plan ? 'plan' : round;
  if (!plan && !v('architecture_key')) return report('REVIEW');
  const sha = v('architecture_head');
  if (key !== v('architecture_key') || sha !== cleanHead()) throw Error('Architecture input changed');
  let result;
  try {
    result = readBranch(key,role,sha);
    if (!isDeepStrictEqual(result.files,['analysis.md']) ||
        !['remodel','local','uncertain'].includes(result.recommendation)) {
      throw Error('Expected analysis.md and a recommendation of remodel, local or uncertain');
    }
    text('analysis.md',branchPaths(key,role,sha).scratch);
  } catch (err) {
    if (v('architecture_corrected') === key) throw err;
    const {work} = branchPaths(key,role,sha);
    if (!existsSync(work)) throw err;
    checkout(work,sha);
    return report('CORRECT', {architecture_corrected:key,architecture_error:err.message.slice(0,500)});
  }
  publishBranches(key,[role],sha);
  const file = key + '-architecture-analysis.md';
  if (plan) {
    // The inherited SETTLE checkpoint restores challenge.md. Keep the independent
    // advice there too, including on replay after publication but before checkpoint.
    const challenge = text('challenge.md');
    const appendix = '\n\n## Architect advice at ' + sha + ' (' + result.recommendation + ')\n\n' + text(file);
    if (!challenge.endsWith(appendix)) write('challenge.md',challenge + appendix);
  }
  report(plan ? 'PLAN' : reviewer, {architecture_file:file, architecture_digest:receipt(key),
    architecture_error:'',work_architecture:''});
}

// Runs before the existing controller writes its ledger or asks the owner.
// A proposal is still a draft. It consumes neither a review nor a dispute.
function consider() {
  const name = 'verdict-' + lap + (binding ? '-final' : '') + '.json';
  const verdict = read(name);
  // A second external rejection reaches the binding reviewer without a
  // new build or round scope. The repair entry pins its checkout in batch_base.
  const external = binding && v('directive') && v('check_key') !== round;
  if (external && cleanHead() !== v('batch_base')) throw Error('Checkout changed since the repair was recorded');
  if (v('architecture_key') !== round) {
    if (verdict.plan_check === 'adjust') {
      if (!external && v('check_key') !== round) throw Error('Missing current round for plan revision');
      start(round,external ? v('batch_base') : v('check_head'),'revision');
    }
    return;
  }
  if (cleanHead() !== v('architecture_head') || v('architecture_digest') !== receipt(round)) {
    throw Error('Architecture evidence or checkout changed before decision');
  }
  const answer = verdict.architecture;
  if (['adopt','adapt','decline'].includes(answer?.decision) && filled(answer.reason) && filled(answer.evidence)) return;
  const error = 'Record architecture.decision (adopt, adapt or decline), reason and concrete evidence in ' + name;
  if (v('architecture_retry') === name) throw Error(error);
  report(reviewer, {architecture_retry:name});
}

switch (action) {
  case 'planSetup': start('plan',v('source_sha'),'plan'); break;
  case 'architectureGate': roundGate(); break;
  case 'planCollect': collect(true); break;
  case 'collectArchitecture': collect(false); break;
  case 'consider': consider(); break;
  default: throw Error('Unknown architect action');
}
