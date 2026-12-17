// The verifier interprets the answer. Only a blocked criterion can change hands.
// Keep every observation, including the original blocker, in the evidence chain.
const record = currentEvidence();
const proof = read('verification-' + lap + '.json');
requireProof(record.key.startsWith('final-' + lap + '-') && record.head === v('verify_sha') &&
  record.coverage === v('coverage_digest') && proof.head === record.head && proof.ready === true,
  'Expected delivery decision at the final commit and coverage');

function evidence(file) {
  requireProof(typeof file === 'string' && /^[\w-][\w.-]*$/.test(file), 'Invalid evidence name');
  text(file);
}
requireProof(Array.isArray(proof.evidence) && proof.evidence.includes('verify-' + lap + '.md'), 'Missing verification summary');
for (const file of proof.evidence) evidence(file);
verifyCoverage(proof.criteria);

// An answer must exist for this verification. Its meaning belongs to the verifier.
function transfer(id, handoff) {
  const run = read('run.json',runDir);
  const step = run.history[handoff.step];
  const question = run.requests.find(r => r.stepIndex === handoff.step && r.status === 'answered' && r.to === 'user');
  requireProof(run.id === env.WF_RUN_ID && question?.runId === run.id && question.answer?.by === 'user' &&
    step?.stepId === 'verify' && step.context.vars.check_key === record.key && step.context.vars.verify_sha === record.head &&
    coverageText(handoff.when), 'Missing owner decision for ' + id);
}
function criterionId(id) {
  return /^(review$|journey$|project$|finding:|issue:|criterion:)/.test(id) ? 'criterion:' + id : id;
}
const outstanding = new Set();
const mapped = new Map(record.checks.map(row => [row.id,row.observation]));
for (const row of proof.criteria) {
  const id = criterionId(row.id);
  const observation = mapped.get(id);
  requireProof(observation && row.evidence === observation.evidence, 'Missing mapped proof for ' + id);
  if (row.handoff) {
    requireProof(observation.status === 'blocked', 'Only a blocked criterion can be transferred: ' + id);
    transfer(row.id,row.handoff);
    outstanding.add(id);
  } else requireProof(observation.status === 'pass', 'Unverified criterion ' + id);
}
const findings = byCriterion(proof.findings ?? [], 'finding');
const expected = JSON.parse(v('finding_ids') || '[]');
requireProof(findings.size === expected.length, 'Unexpected findings');
for (const id of expected) {
  const row = findings.get(id);
  const observed = mapped.get('finding:' + id);
  requireProof(observed?.status === 'pass' && row?.evidence === observed.evidence &&
    coverageText(row.actual) && coverageText(row.expected), 'Unverified finding ' + id);
}
for (const role of ['integration','suite']) {
  for (const row of record.results[role].observations) {
    requireProof(row.status === 'pass' || (row.status === 'blocked' && outstanding.has(row.id)),
      'Cannot advance with ' + row.status + ' result for ' + row.id);
  }
}
const mutations = record.results.mutation?.observations ?? [];
const decisions = byCriterion(proof.mutations ?? [],'mutation');
requireProof(mutations.length === decisions.size,'Unexpected mutation decisions');
for (const row of mutations) {
  const choice = decisions.get(row.id);
  requireProof(coverageText(choice?.reason) && (row.status === 'pass' ? choice.decision === 'caught' :
    ['equivalent','nonblocking','inconclusive'].includes(choice.decision)), 'Missing mutation assessment for ' + row.id);
}
const pending = proof.criteria.filter(r => r.handoff);
const note = pending.map(r => r.id + ' (' + r.handoff.when + ')').join(', ').replace(/\s+/g, ' ');
report('VERIFIED', {verified_sha:record.head, pending_verification:JSON.stringify(pending.map(r => r.id)),
  verification_note:note ? 'Unverified checks for the release owner — ' + note : '',
  disproved_ids:JSON.stringify(expected.filter(id => findings.get(id).disproved === true))});
