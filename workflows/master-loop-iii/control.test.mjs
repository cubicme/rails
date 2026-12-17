import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const source = file => readFileSync(new URL(file, import.meta.url), 'utf8');
const control = source('./control.mjs');
const route = source('../review-loop/coverage.mjs') + '\n' + control;
const open = {id:'double-write', status:'open', outcome:'Two writes', evidence:'Count was two', directive:'Reuse the first result'};
const fixed = {...open, status:'fixed', evidence:'Count was one'};
const verdict = (...issues) => ({
  decision:issues.some(i => i.status === 'open') ? 'rework' : 'accept', plan_check:'keep', issues,
});

// Exercise the same stdin modules and string-valued state the engine uses.
function fixture(t, criteria = []) {
  const dir = mkdtempSync(join(tmpdir(), 'control-iii-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const put = (name, data) => writeFileSync(join(dir, name), typeof data === 'string' ? data : JSON.stringify(data));
  const ledger = () => JSON.parse(readFileSync(join(dir, 'review-ledger.json'), 'utf8'));
  const vars = {phase:'plan', units:'3', pending_ends:'3', lap:'1', coverage_file:'coverage-0.json',
    coverage_digest:createHash('sha256').update(JSON.stringify(criteria)).digest('hex')};
  put(vars.coverage_file, criteria);
  for (const name of ['brief.md','unit-1.md','unit-2.md','unit-3.md']) put(name, 'card');
  function run(action, expected) {
    const env = {PATH:process.env.PATH, WF_ARTIFACTS_DIR:dir, WF_CWD:process.cwd()};
    for (const [key, value] of Object.entries(vars)) env['WF_VAR_' + key.toUpperCase()] = value;
    const result = spawnSync(process.execPath, ['--input-type=module','-',action], {
      input:action === 'route' ? route : control, cwd:dir, env, encoding:'utf8',
    });
    if (expected instanceof RegExp) {
      assert.equal(result.status, 1, result.stdout);
      assert.match(result.stderr, expected);
      assert.equal(result.stdout, '');
      return;
    }
    assert.equal(result.status, 0, result.stderr);
    const [, raw, outcome] = result.stdout.match(/^VARS: (.+)\nOUTCOME: (\w+)\n$/);
    assert.equal(outcome, expected);
    const updates = JSON.parse(raw);
    for (const value of Object.values(updates)) assert.equal(typeof value, 'string');
    Object.assign(vars, updates);
  }
  return {dir, vars, put, run, ledger};
}

test('UMP-8091 preserves the builder’s H1 through rework, opinion and binding review', t => {
  const {vars, put, run, ledger} = fixture(t, [{id:'H1',unit:1,expected:'Detect a silent call'}]);
  const issue = {...open, id:'H1'};
  run('next', 'MORE');
  put('concerns-1.json', [{id:'H1',outcome:issue.outcome,evidence:issue.evidence}]);
  put('verdict-1.json', verdict({...issue,id:'h1'}));
  run('route', /Missing resolution for H1/);
  put('verdict-1.json', verdict(issue));
  run('route', 'REWORK');
  run('route', 'REWORK');
  vars.lap = '2';
  put('verdict-2.json', verdict(issue));
  run('route', 'OPINION');
  assert.equal(vars.dispute_ids,'H1');
  vars.opinion_lap = '2';
  put('opinion-2.md', 'The new probe distinguishes a silent call from idle.');
  put('verdict-2-final.json', verdict({...fixed,id:'H1'}));
  run('route', 'ACCEPT');
  assert.deepEqual(ledger().issues.map(i => [i.id,i.status]), [['H1','fixed']]);
});

test('dispute IDs round-trip exactly through a comma-separated workflow variable', t => {
  const {put, run, vars} = fixture(t);
  run('next', 'MORE');
  for (const id of [undefined, 1, '', ' ', ' H1', 'H1,H2', 'H1\nH2', 'H1\0H2']) {
    put('verdict-1.json', verdict({...open,id}));
    run('route', /Invalid issue ID/);
  }
  const issues = ['android:call_H1','iOS.2'].map(id => ({...open,id}));
  put('verdict-1.json', verdict(...issues));
  run('route', 'REWORK');
  vars.lap = '2';
  put('verdict-2.json', verdict(...issues));
  run('route', 'OPINION');
  assert.equal(vars.dispute_ids, 'android:call_H1,iOS.2');
});

test('UMP-9977 keeps distinct fixed IDs when the reviewer repeats the same outcome', t => {
  const {vars, put, run, ledger} = fixture(t);
  run('next', 'MORE');
  const reading = {...open, id:'reading-list-view-unverified'};
  const topic = {...open, id:'topic-list-manual-duplicate-unverified'};
  put('verdict-1.json', verdict(reading, topic));
  run('route', 'REWORK');
  vars.lap = '2';
  put('verdict-2.json', verdict({...reading, status:'fixed'}, {...topic, status:'fixed'}));
  run('route', 'ACCEPT');
  const rows = [reading, topic].map(item => ({...item, status:'fixed', outcome:'Fixed in lap 2; unchanged.'}));
  vars.lap = '3';
  put('verdict-3.json', verdict(...rows));
  run('route', 'ACCEPT');
  run('route', 'ACCEPT');
  assert.deepEqual(ledger().issues.map(i => [i.id,i.status]), rows.map(i => [i.id,'fixed']));
  assert.equal(ledger().reviews.length, 3);
  put('verdict-3.json', verdict(rows[0]));
  run('route', /Already recorded/);
});

test('each stable ID counts only its own unresolved exchanges before a binding review', t => {
  const {vars, put, run, ledger} = fixture(t);
  run('next', 'MORE');
  const other = {...open, id:'output-missing'};
  put('verdict-1.json', verdict(open));
  run('route', 'REWORK');
  run('route', 'REWORK');
  vars.lap = '2';
  put('verdict-2.json', verdict(other));
  run('route', /Missing resolution for double-write/);
  put('verdict-2.json', verdict({...open, outcome:'Still duplicated'}, other));
  run('route', 'OPINION');
  run('route', 'OPINION');
  assert.equal(vars.dispute_ids, open.id);
  vars.lap = '3';
  put('verdict-3.json', verdict(open, other));
  run('route', /out of sequence/);
  vars.lap = vars.opinion_lap = '2';
  put('verdict-2-final.json', verdict(open, other));
  run('route', /opinion-2.md/);
  put('opinion-2.md', 'The counter changed twice.');
  run('route', 'REWORK');
  run('route', 'REWORK');
  assert.deepEqual(ledger().issues.map(i => [i.id,i.binding,i.openReviews]),
    [[open.id,true,0], [other.id,false,1]]);
  vars.lap = '3';
  run('route', 'OPINION');
  assert.equal(vars.dispute_ids, other.id);
  vars.opinion_lap = '3';
  put('opinion-3.md', 'Both probes are now green.');
  put('verdict-3-final.json', verdict(fixed, {...other, status:'rejected'}));
  run('route', 'ACCEPT');
  assert.equal(ledger().reviews.length, 5);
});

test('concerns cannot disappear, become risks, or change during replay', t => {
  const {put, run, ledger} = fixture(t);
  run('next', 'MORE');
  put('concerns-1.json', [open]);
  for (const [report, error] of [
    [verdict(), /Missing resolution/],
    [verdict({...open, status:'risk'}), /Cannot defer/],
    [verdict(open, open), /Duplicate issue/],
    [verdict({...open, directive:''}), /Missing directive/],
    [verdict({...open, evidence:' '}), /Missing outcome or evidence/],
    [{...verdict(open), decision:'accept'}, /Decision must match/],
  ]) {
    put('verdict-1.json', report);
    run('route', error);
  }
  put('verdict-1.json', verdict({...fixed, status:'rejected'}));
  run('route', 'ACCEPT');
  put('concerns-1.json', []);
  run('route', /Already recorded/);
  assert.deepEqual(ledger().reviews[0].concerns, [open]);
});

test('regroup only pending units and preserve pinned callers through replay', t => {
  const caller = {id:'C1', caller:'refresh', unit:1, expected:'retry enabled'};
  const resolved = {id:'C1', disposition:'updated', evidence:'Refresh recovered'};
  const {dir, vars, put, run} = fixture(t, [caller]);
  vars.pending_ends = '1,3';
  run('next', 'MORE');
  assert.deepEqual([vars.batch_first,vars.batch_last,vars.pending_ends], ['1','1','3']);
  run('next', /Missing plan check/);
  put('verdict-1.json', {...verdict(), pending_ends:'2,3'});
  run('route', /requires adjust/);
  put('verdict-1.json', {...verdict(), plan_check:'adjust', pending_ends:'1,3'});
  run('route', /Batch ends/);
  const report = {...verdict(), plan_check:'adjust', pending_ends:'2,3',
    additions:[{...caller, id:'C2', unit:2, caller:'retry'}]};
  put('verdict-1.json', report);
  run('route', /Missing caller check for C1/);
  put('verdict-1.json', {...report, callers:[resolved]});
  const before = {...vars};
  run('route', 'ACCEPT');
  assert.equal(vars.contested, 'yes');
  const digest = vars.coverage_digest;
  const revision = readFileSync(join(dir, vars.coverage_file), 'utf8');
  Object.assign(vars, before);
  put('coverage-1.json', []);
  run('route', /Coverage changed after review/);
  put('coverage-1.json', revision);
  run('route', 'ACCEPT');
  assert.equal(vars.coverage_digest, digest);
  assert.equal(vars.coverage_file, 'coverage-1.json');
  run('next', 'MORE');
  assert.deepEqual([vars.batch_first,vars.batch_last,vars.pending_ends], ['2','2','3']);
  vars.lap = '2';
  put('verdict-2.json', verdict());
  run('route', /Missing caller check for C2/);
  put('verdict-2.json', {...verdict(), callers:[{...resolved, id:'C2'}]});
  run('route', 'ACCEPT');
  run('next', 'MORE');
  vars.lap = '3';
  put('verdict-3.json', verdict());
  put(vars.coverage_file, []);
  run('route', /Coverage changed/);
});

test('a second external rejection asks for an opinion before rebuilding and verifies its directive', t => {
  const {vars, put, run, ledger} = fixture(t);
  run('next', 'MORE');
  put('verdict-1.json', verdict());
  run('route', 'ACCEPT');
  run('next', 'DONE');
  assert.equal(vars.phase, 'whole');
  put('repair-1.json', {issues:[open]});
  run('rework', 'BUILD');
  run('rework', 'BUILD');
  assert.equal(vars.directive, 'repair-1.json');
  vars.lap = '2';
  put('verdict-2.json', verdict(fixed));
  run('route', 'ACCEPT');
  run('route', 'ACCEPT');
  assert.equal(vars.directive, '');
  put('repair-2.json', {issues:[open]});
  run('rework', /requires new evidence/);
  const repair = {issues:[{...open, new_evidence:'A delayed response writes twice'}]};
  put('repair-2.json', repair);
  const before = {...vars};
  run('rework', 'OPINION');
  Object.assign(vars, before);
  run('rework', 'OPINION');
  assert.deepEqual([vars.lap,vars.dispute_ids,vars.directive], ['3',open.id,'repair-2.json']);
  vars.opinion_lap = '3';
  put('opinion-3.md', 'Include delayed responses.');
  put('verdict-3-final.json', verdict(open));
  put('repair-2.json', {issues:[open]});
  run('route', /different repair/);
  put('repair-2.json', repair);
  run('route', 'REWORK');
  run('route', 'REWORK');
  assert.equal(ledger().issues[0].binding, true);
  assert.equal(ledger().issues[0].externalRejections, 2);
  vars.lap = '4';
  put('verdict-4.json', verdict(fixed));
  run('route', 'ACCEPT');
  run('next', 'DONE');
});
