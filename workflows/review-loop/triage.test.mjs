import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('./triage.mjs', import.meta.url), 'utf8');
const digest = value => createHash('sha256').update(value).digest('hex');
function fixture(fix_level = 'important') {
  const original = [{id:'B',severity:'blocking'}, {id:'I',severity:'important'}, {id:'S',severity:'suggestion'}];
  const decisions = original.map(({id}) => ({id, status:id === 'S' ? 'deferred' : 'active', evidence:'repro'}));
  const files = {'findings.json': original, 'triage.json': decisions};
  const vars = {fix_level};
  const {triageInputs, triagePlan} = runInNewContext(source + '\n({triageInputs, triagePlan})', {
    digest, text: name => JSON.stringify(files[name]), v: name => vars[name],
  });
  vars.findings_digest = triageInputs();
  return {original, decisions, input:triageInputs, plan:triagePlan};
}

test('fixes pin the complete review and reject changed, invalid or duplicate IDs', () => {
  const {original, input, plan} = fixture();
  assert.equal(input(), digest(JSON.stringify(original)));
  original[2].severity = 'minor';
  assert.throws(() => plan(['B','I']), /changed after setup/);
  original[2].severity = 'unknown';
  assert.throws(input, /severity/);
  original[2] = original[0];
  assert.throws(input, /unique/);
  original.length = 0;
  assert.throws(input, /nonempty/);
});

test('every original ID needs an evidenced decision and only active IDs belong in the plan', () => {
  const {decisions, plan} = fixture();
  assert.equal(plan(['I','B']), false);
  for (const ids of [['I'], ['I','B','S'], ['B','I','X']]) assert.throws(() => plan(ids), /finding_ids/);
  const last = decisions.pop();
  assert.throws(() => plan(['B','I']), /Missing finding/);
  for (const [invalid, error] of [
    [{id:'B'}, /unique/], [{id:'unknown'}, /Unknown/], [{evidence:' '}, /evidence/],
    [{status:'fixed'}, /decision/], [{disputed:'yes'}, /decision/],
  ]) {
    decisions[2] = {...last, ...invalid};
    assert.throws(() => plan(['B','I']), error);
  }
});

test('a disputed finding or in-scope dismissal gets challenged even with zero active IDs', () => {
  const {decisions, plan} = fixture();
  decisions[2].disputed = true;
  assert.equal(plan(['B','I']), true);
  decisions[2].disputed = false;
  decisions[0].status = 'disproved';
  assert.equal(plan(['I']), true);
  decisions[1].status = 'already-fixed';
  assert.equal(plan([]), true);
  decisions[0].status = 'deferred';
  assert.throws(() => plan([]), /owner_decision/);
  decisions[0].owner_decision = 'Owner accepted the delay';
  decisions[1].status = 'active';
  assert.equal(plan(['I']), true);
});

test('fix level protects owner scope and permits dependencies on an active, in-scope fix', () => {
  const {decisions, plan} = fixture('blocking');
  assert.throws(() => plan(['B','I']), /below fix_level/);
  decisions[1].required_by = 'B';
  assert.equal(plan(['B','I']), false);
  decisions[0].status = 'disproved';
  assert.throws(() => plan(['I']), /below fix_level/);
  decisions[1].owner_decision = 'Include this issue';
  assert.equal(plan(['I']), true);
  const all = fixture('all');
  assert.throws(() => all.plan(['B','I']), /owner_decision/);
  all.decisions[2].status = 'active';
  assert.equal(all.plan(['B','I','S']), false);
});
