import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { embedded } from './build.mjs';


// Exercise the embedded script via stdin, including how Rails carries string variables forward.
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'review-control-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = (name, data) => writeFileSync(join(dir, name), typeof data === 'string' ? data : JSON.stringify(data));
  const vars = { phase: 'plan', units: '3', pending_ends: '2,3' };
  function coverage(rows) {
    vars.coverage_file = 'coverage-0.json';
    vars.coverage_digest = createHash('sha256').update(JSON.stringify(rows)).digest('hex');
    write(vars.coverage_file, rows);
  }
  coverage([]);
  for (const name of ['brief', 'unit-1', 'unit-2', 'unit-3']) write(name + '.md', name);
  function run(action, error, request) {
    const env = { PATH: process.env.PATH, WF_ARTIFACTS_DIR: dir, WF_CWD: process.cwd(), WF_RUN_ID: 'test-run' };
    if (request) env.WF_REQUEST_JSON = JSON.stringify(request);
    for (const [key, value] of Object.entries(vars)) env['WF_VAR_' + key.toUpperCase()] = value;
    const result = spawnSync(process.execPath, ['--input-type=module', '-', action],
      { input: embedded(action), env, cwd: dir, encoding: 'utf8' });
    if (error) {
      assert.equal(result.status, 1, result.stdout);
      assert.match(result.stderr, error);
      assert.equal(result.stdout, '');
      return;
    }
    assert.equal(result.status, 0, result.stderr);
    if (result.stdout.startsWith('ASK: ')) return JSON.parse(result.stdout.slice(5));
    const [, json, outcome] = result.stdout.match(/^VARS: (.+)\nOUTCOME: (\w+)\n$/);
    const updates = JSON.parse(json);
    for (const value of Object.values(updates)) assert.equal(typeof value, 'string');
    Object.assign(vars, updates);
    return outcome;
  }
  return { vars, run, write, dir, coverage };
}

function answered(ask, text = 'Preserve completed work and verify the original result.') {
  return { ...ask, id: 'request-1', runId: 'test-run', status: 'answered', answer: { text, by: 'user' } };
}

test('next covers each unit in order, resets the plan check and reaches whole verification', t => {
  const { vars, run } = fixture(t);
  assert.equal(run('next'), 'MORE');
  assert.equal(vars.batch_base, execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim());
  assert.deepEqual([vars.batch, vars.batch_first, vars.batch_last, vars.pending_ends], ['1', '1', '2', '3']);
  run('next', /Missing plan check/);
  vars.plan_check = 'adjust';
  assert.equal(run('next'), 'MORE');
  assert.deepEqual([vars.batch, vars.batch_first, vars.batch_last, vars.pending_ends], ['2', '3', '3', '']);
  run('next', /Missing plan check/);
  vars.plan_check = 'keep';
  assert.equal(run('next'), 'DONE');
  assert.equal(vars.phase, 'whole');
});

test('next rejects missing units, malformed boundaries and empty cards', t => {
  const { vars, run, write } = fixture(t);
  for (const ends of ['2,2,3', '2', '2,1,3', '1,0,3', '1,2,4']) {
    vars.pending_ends = ends;
    run('next', /[Bb]atch end/);
  }
  vars.pending_ends = vars.units = '4';
  run('next', /unit-4.md/);
  write('unit-4.md', '  ');
  run('next', /Empty unit-4/);
});

const open = {
  id: 'duplicate-work', outcome: 'Resume repeats completed work', status: 'open',
  evidence: 'A completed before the restart and ran twice', directive: 'Preserve the recorded completion'
};
const risk = { id: 'slow-start', outcome: 'Startup delay', status: 'risk', evidence: 'One extra read' };
const fixed = { ...open, status: 'fixed', evidence: 'Restart probe ran A once' };
function withChoice(item, question = 'May a workload transfer ownership before exiting?') {
  return { ...item, owner_decision: {
    kind:'requirement', question, reason:'The existing agreement only describes work that finishes in the original process.',
  }};
}
const verdict = (...issues) => ({
  decision: issues.some(i => i.status === 'open') ? 'rework' : 'accept', plan_check: 'keep', issues
});

function review(t) {
  const f = fixture(t);
  assert.equal(f.run('next'), 'MORE');
  f.vars.lap = '1';
  f.ledger = () => JSON.parse(readFileSync(f.vars.ledger, 'utf8'));
  return f;
}

test('the reviewer must explicitly decide a raised concern and a changed plan gets a panel', t => {
  const { run, write, ledger, vars } = review(t);
  write('concerns-1.json', [{ id: open.id, outcome: open.outcome, evidence: open.evidence }]);
  write('verdict-1.json', verdict());
  run('route', /Missing resolution for duplicate-work/);
  write('verdict-1.json', verdict({ ...open, status:'risk' }));
  run('route', /Cannot defer/);
  write('verdict-1.json', { ...verdict(open), plan_check:'adjust' });
  assert.equal(run('route'), 'REWORK');
  assert.equal(vars.contested, 'yes');
  assert.equal(ledger().reviews[0].concerns[0].evidence, open.evidence);
});

test('renaming cannot evade a second opinion and a failed binding fix goes back to engineering', t => {
  const { vars, run, write, ledger } = review(t);
  write('verdict-1.json', verdict(open, risk));
  assert.equal(run('route'), 'REWORK');
  assert.equal(run('route'), 'REWORK'); // replay after restart
  assert.equal(ledger().reviews.length, 1);
  write('verdict-1.json', verdict());
  run('route', /Already recorded/);
  vars.lap = '2';
  write('verdict-2.json', verdict({ ...open, id: 'renamed', outcome: ' RESUME  repeats completed work ' }));
  assert.equal(run('route'), 'OPINION');
  assert.equal(run('route'), 'OPINION');
  assert.equal(vars.dispute_ids, open.id);
  vars.lap = '3';
  write('verdict-3.json', verdict(open));
  run('route', /out of sequence/);
  vars.lap = vars.opinion_lap = '2';
  write('verdict-2-final.json', verdict(open));
  run('route', /opinion-2.md/);
  write('opinion-2.md', 'Replay is unsafe. Apply the recorded completion.');
  assert.equal(run('route'), 'REWORK');
  assert.equal(run('route'), 'REWORK');
  assert.equal(ledger().issues[0].binding, true);
  vars.lap = '3';
  assert.equal(run('route'), 'REWORK');
  assert.equal(run('route'), 'REWORK');
  assert.equal(ledger().issues[0].openReviews, 1);
  assert.equal(ledger().reviews.length, 4);
  vars.lap = '4';
  write('verdict-4.json', verdict(open));
  assert.equal(run('route'), 'OPINION');
  vars.opinion_lap = '4';
  write('opinion-4.md', 'The failing case involves delayed acknowledgement.');
  write('verdict-4-final.json', verdict(open));
  assert.equal(run('route'), 'REWORK');
  assert.equal(ledger().reviews.some(r => r.owner), false);
  assert.equal(ledger().issues[0].openReviews, 0);
  vars.lap = '5';
  write('verdict-5.json', verdict(fixed));
  assert.equal(run('route'), 'ACCEPT');
  assert.equal(ledger().issues.find(i => i.id === risk.id).status, 'risk');
  assert.equal(run('next'), 'MORE');
  vars.lap = '6';
  write('verdict-6.json', verdict({ ...risk, status: 'fixed', evidence: 'Cached result' }));
  assert.equal(run('route'), 'ACCEPT');
  assert.equal(ledger().issues.find(i => i.id === risk.id).status, 'fixed');
  assert.equal(run('next'), 'DONE');
});

test('a concrete owner choice is asked once even after a retry or a renamed finding', t => {
  const { vars, run, write, ledger } = review(t);
  write('verdict-1.json', verdict(withChoice(open)));
  const ask = run('route');
  assert.equal(ask.title, withChoice(open).owner_decision.question);
  assert.deepEqual(run('route'), ask);
  const answer = answered(ask);
  assert.equal(run('route', undefined, answer), 'REWORK');
  assert.equal(vars.owner_round, '1');
  assert.equal(ledger().issues[0].status, 'open');
  assert.equal(run('route', undefined, answer), 'REWORK');
  assert.equal(ledger().reviews.length, 1);
  run('route', /different owner decision/, answered(ask, 'Change the scope'));
  vars.lap = '2';
  write('verdict-2.json', verdict(withChoice({...open, id:'renamed'}, '  MAY a workload  transfer ownership before exiting? ')));
  assert.equal(run('route'), 'REWORK');
  assert.equal(vars.owner_guidance, answer.answer.text);
  assert.equal(ledger().reviews.filter(r => r.owner).length, 1);
  vars.lap = '3';
  write('verdict-3.json', verdict(withChoice(open, 'May the new owner be outside this run?')));
  const again = run('route');
  assert.notEqual(again.document, ask.document);
  run('route', /does not match/, answer);
  assert.equal(run('route', undefined, { ...answered(again), id: 'request-2' }), 'REWORK');
  vars.lap = '4';
  write('verdict-4.json', verdict(fixed));
  assert.equal(run('route'), 'ACCEPT');
});

test('collects binding issues together, validates every item and rejects stale or blank answers', t => {
  const { vars, write, run, ledger, dir } = review(t);
  const other = { ...open, id: 'work-still-alive', outcome: 'A worker still writes', directive: 'Wait for the writer' };
  const items = verdict(open, other);
  write('verdict-1.json', items);
  assert.equal(run('route'), 'REWORK');
  vars.lap = '2';
  write('verdict-2.json', items);
  assert.equal(run('route'), 'OPINION');
  vars.opinion_lap = '2';
  write('opinion-2.md', 'Both fail.');
  write('verdict-2-final.json', items);
  assert.equal(run('route'), 'REWORK');
  const before = ledger();
  vars.lap = '3';
  write('verdict-3.json', verdict(open));
  run('route', /Missing resolution/);
  const choices = verdict(withChoice(open), withChoice(other, 'Can a background writer keep running?'));
  write('verdict-3.json', choices);
  const ask = run('route');
  const document = readFileSync(join(dir, ask.document), 'utf8');
  for (const item of items.issues) {
    for (const field of ['id', 'outcome', 'evidence', 'directive']) assert.ok(document.includes(item[field]));
  }
  const text = 'Wait for child processes.\nKeep the real exit code.';
  const reply = answered(ask, text);
  run('route', /does not match/, answered(ask, '   '));
  run('route', /does not match/, { ...reply, runId: 'another-run' });
  write('verdict-3.json', verdict(choices.issues[0], { ...choices.issues[1], evidence: 'different evidence' }));
  run('route', /does not match/, reply);
  write('verdict-3.json', verdict(fixed, { ...other, status: 'fixed' }));
  run('route', /Unexpected owner answer/, reply);
  assert.deepEqual(ledger(), before);
  write('verdict-3.json', choices);
  assert.equal(run('route', undefined, reply), 'REWORK');
  const state = ledger();
  assert.deepEqual(state.reviews.at(-1).owner.ids, [open.id, other.id]);
  assert.equal(state.reviews.at(-1).owner.text, text);
  assert.equal(vars.owner_guidance, text);
  assert.ok(state.issues.every(issue => issue.status === 'open' && issue.binding));
});

test('whole-change review can reject a dispute after independent advice and verify again', t => {
  const { vars, run, write } = review(t);
  Object.assign(vars, { phase: 'whole', batch_last: '3', pending_ends: '' });
  write('verdict-1.json', verdict(open));
  assert.equal(run('route'), 'REWORK');
  vars.lap = '2';
  write('verdict-2.json', verdict({ ...open, outcome: 'Step ran twice' }));
  assert.equal(run('route'), 'OPINION');
  vars.opinion_lap = '2';
  write('opinion-2.md', 'The trace covers two different run IDs.');
  write('verdict-2-final.json', verdict({ ...open, status: 'rejected', evidence: 'Different run IDs' }));
  assert.equal(run('route'), 'ACCEPT');
  assert.equal(vars.dispute_ids, '');
  assert.equal(run('next'), 'DONE');
});

test('an owner answer does not skip a separate opinion or ask twice in the same round', t => {
  const { vars, run, write, ledger } = review(t);
  const other = { ...open, id: 'other', outcome: 'An unrelated issue' };
  write('verdict-1.json', verdict(open));
  assert.equal(run('route'), 'REWORK');
  vars.lap = '2';
  write('verdict-2.json', verdict(open, other));
  assert.equal(run('route'), 'OPINION');
  vars.opinion_lap = '2';
  write('opinion-2.md', 'Preserve completion.');
  write('verdict-2-final.json', verdict(open, other));
  assert.equal(run('route'), 'REWORK');
  vars.lap = '3';
  write('verdict-3.json', verdict(withChoice(open), other));
  const ask = run('route');
  assert.equal(ask.title,withChoice(open).owner_decision.question);
  assert.equal(run('route', undefined, answered(ask)), 'OPINION');
  assert.equal(vars.dispute_ids, other.id);
  vars.opinion_lap = '3';
  write('opinion-3.md', 'Check the unrelated issue.');
  write('verdict-3-final.json', verdict(withChoice(open), other));
  assert.equal(run('route'), 'REWORK');
  assert.equal(ledger().reviews.filter(r => r.owner).length, 1);
  assert.ok(ledger().issues.every(issue => issue.binding));
});

test('required work cannot disappear, become a risk, or pass without a resolution', t => {
  const { vars, run, write } = review(t);
  write('verdict-1.json', verdict(open));
  assert.equal(run('route'), 'REWORK');
  vars.lap = '2';
  for (const [bad, message] of [
    [verdict(), /Missing resolution/],
    [verdict({ ...open, status: 'risk' }), /Cannot defer/],
    [verdict({ ...open, status: 'deferred' }), /Invalid status/],
    [verdict({ ...open, directive: '' }), /Missing directive/],
    [verdict({ ...fixed, evidence: ' ' }), /Missing outcome or evidence/],
    [verdict(fixed, fixed), /Duplicate issue/],
    [{ ...verdict(open), decision: 'accept' }, /Decision must match/],
    [{ ...verdict(fixed), decision: 'rework' }, /Decision must match/]
  ]) {
    write('verdict-2.json', bad);
    run('route', message);
  }
  write('verdict-2.json', verdict(fixed));
  assert.equal(run('route'), 'ACCEPT');
});

test('review may regroup remaining units only and must record a plan adjustment', t => {
  const { vars, run, write } = fixture(t);
  Object.assign(vars, { pending_ends: '1,3', lap: '1' });
  assert.equal(run('next'), 'MORE');
  write('verdict-1.json', { ...verdict(), pending_ends: '2,3' });
  run('route', /requires adjust/);
  for (const invalid of ['1,3', '2,4', '2']) {
    write('verdict-1.json', { ...verdict(), plan_check: 'adjust', pending_ends: invalid });
    run('route', /Batch ends/);
  }
  write('verdict-1.json', { ...verdict(), plan_check: 'adjust', pending_ends: '2,3' });
  assert.equal(run('route'), 'ACCEPT');
  assert.equal(run('next'), 'MORE');
  assert.deepEqual([vars.batch_first, vars.batch_last, vars.pending_ends], ['2', '2', '3']);
});

function whole(t) {
  const f = review(t);
  Object.assign(f.vars, { phase: 'whole', batch_last: '3', pending_ends: '' });
  f.write('verdict-1.json', verdict());
  assert.equal(f.run('route'), 'ACCEPT');
  f.repair = (...items) => {
    const { id, outcome, evidence, directive } = open;
    f.write(`repair-${f.vars.lap}.json`, {
      issues: items.map(item => ({ id, outcome, evidence, directive,
        ...(f.vars.lap !== '1' && {new_evidence:'Failed again on lap ' + f.vars.lap}), ...item })),
    });
  };
  f.startRepair = (item = {}) => {
    f.repair(item);
    assert.equal(f.run('rework'), 'BUILD');
    assert.equal(f.vars.directive, `repair-${f.vars.lap}.json`);
    f.vars.lap = String(Number(f.vars.lap) + 1); // Start round increments on BUILD only.
  };
  return f;
}

test('a second external rejection escalates at intake, before a builder or verdict, and binds the next correction', t => {
  const { vars, startRepair, repair, write, run, ledger } = whole(t);
  startRepair();
  write('verdict-2.json', verdict(fixed));
  assert.equal(run('route'), 'ACCEPT');
  assert.equal(run('route'), 'ACCEPT');
  assert.equal(ledger().issues[0].externalRejections, 1);
  const prior = { ...vars };
  repair({ id: 'repeated-write', outcome: 'RESUME repeats completed work' });
  assert.equal(run('rework'), 'OPINION');
  assert.deepEqual([vars.lap, vars.directive, vars.dispute_ids], ['3', 'repair-2.json', open.id]);
  const first = ledger();
  Object.assign(vars, prior); // interrupted before Rails saved VARS
  assert.equal(run('rework'), 'OPINION');
  assert.deepEqual(ledger(), first);
  assert.equal(first.reviews.at(-1).repair.issues[0].directive, open.directive);
  vars.opinion_lap = '3';
  write('opinion-3.md', 'The restart repeated completed work.');
  write('verdict-3-final.json', verdict());
  run('route', /Missing resolution/);
  write('verdict-3-final.json', verdict(open));
  assert.equal(run('route'), 'REWORK');
  assert.equal(run('route'), 'REWORK');
  assert.equal(vars.directive, '');
  vars.lap = '4';
  write('verdict-4.json', verdict(open));
  assert.equal(run('route'), 'REWORK');
  vars.lap = '5';
  write('verdict-5.json', verdict(fixed));
  assert.equal(run('route'), 'ACCEPT');
  assert.equal(ledger().issues[0].externalRejections, 2);
  repair(withChoice(open));
  const retry = run('rework');
  assert.equal(retry.title, withChoice(open).owner_decision.question);
  const reply = { ...answered(retry), id: 'request-2' };
  assert.equal(run('rework', undefined, reply), 'BUILD');
  assert.equal(run('rework', undefined, reply), 'BUILD');
  assert.equal(ledger().issues[0].externalRejections, 3);
  assert.equal(ledger().reviews.at(-1).owner.text, reply.answer.text);
  assert.equal(vars.directive, 'repair-5.json');
  vars.lap = '6';
  write('verdict-6.json', verdict(open));
  assert.equal(run('route'), 'REWORK');
});

test('a mixed external dispute requires decisions on new issues too and binds only disputed ones', t => {
  const { startRepair, repair, write, run, vars, ledger } = whole(t);
  startRepair();
  write('verdict-2.json', verdict(fixed));
  assert.equal(run('route'), 'ACCEPT');
  repair({}, risk);
  assert.equal(run('rework'), 'OPINION');
  assert.equal(vars.dispute_ids, open.id);
  vars.opinion_lap = '3';
  write('opinion-3.md', 'Both attempts used different input.');
  write('verdict-3-final.json', verdict(fixed));
  run('route', /Missing resolution for slow-start/);
  write('verdict-3-final.json', verdict(fixed, risk));
  run('route', /Cannot defer/);
  write('verdict-3-final.json', verdict(fixed, { ...risk, status: 'rejected' }));
  assert.equal(run('route'), 'ACCEPT');
  assert.deepEqual(ledger().issues.map(i => [i.id, i.decided]), [[open.id, true], [risk.id, false]]);
  repair({ id: 'renamed', outcome: open.outcome });
  assert.equal(run('rework'),'BUILD');
  assert.equal(ledger().issues[0].status,'open');
  assert.equal(ledger().reviews.some(r => r.owner), false);
});

test('unrelated repairs proceed independently and replays reject changed evidence', t => {
  const { repair, write, run, vars, ledger } = whole(t);
  repair({});
  assert.equal(run('rework'), 'BUILD');
  assert.equal(run('rework'), 'BUILD');
  assert.equal(ledger().issues[0].externalRejections, 1);
  repair({ evidence: 'changed' });
  run('rework', /different repair/);
  vars.lap = '2';
  write('verdict-2.json', verdict(fixed));
  run('route', /different repair/);
  vars.lap = '1';
  repair({});
  vars.lap = '2';
  assert.equal(run('route'), 'ACCEPT');
  write('repair-1.json', { issues: [{ ...open, evidence: 'changed after review' }] });
  run('route', /different repair/);
  repair({ id: risk.id, outcome: risk.outcome });
  assert.equal(run('rework'), 'BUILD');
  assert.equal(ledger().issues[1].externalRejections, 1);
});

test('rework validates repair requests before dispatch and requires the last accepted review', t => {
  const { vars, repair, write, run, ledger } = whole(t);
  write('repair-1.json', {issues: []});
  run('rework', /Expected issues/);
  repair({ directive: '' });
  run('rework', /Missing directive/);
  repair({ evidence: '' });
  run('rework', /Missing outcome or evidence/);
  repair({ id: '../incorrect' });
  run('rework', /stable kebab-case/);
  repair({}, { id: 'renamed' });
  run('rework', /Duplicate repair issue/);
  assert.equal(ledger().issues.length, 0);
  vars.lap = '2';
  repair({});
  run('rework', /out of sequence/);
  vars.directive = 'repair-1.json';
  write('verdict-2.json', verdict());
  run('route', /Invalid repair directive/);
});

test('review explicitly resolves every external rejection and clears old directives on rework', t => {
  const { vars, startRepair, run, write, ledger } = whole(t);
  startRepair();
  write('verdict-2.json', verdict());
  run('route', /Missing resolution/);
  write('verdict-2.json', verdict({ ...fixed, status: 'risk' }));
  run('route', /Cannot defer/);
  write('verdict-2.json', verdict(open));
  assert.equal(run('route'), 'REWORK');
  assert.equal(vars.directive, '');
  vars.lap = '3';
  write('verdict-3.json', verdict(fixed));
  assert.equal(run('route'), 'ACCEPT');
  assert.equal(ledger().issues[0].externalRejections, 1);
});

test('each caller in the accepted batch must be resolved and a new caller stays required across retries', t => {
  const {vars, write, run, coverage, dir} = review(t);
  const refresh = {id:'C1',unit:1,caller:'refresh',expected:'retry enabled'};
  const more = {...refresh,id:'C2',caller:'loadMore'};
  const later = {...refresh,id:'C3',unit:3,caller:'next view'};
  const checked = {id:'C1',disposition:'updated',evidence:'refresh failed, then retry enabled'};
  coverage([refresh,later]);
  write('verdict-1.json', verdict());
  run('route', /Missing caller check for C1/);
  write('verdict-1.json', {...verdict(),callers:[{...checked,disposition:'assumed'}]});
  run('route', /caller disposition/);
  write('verdict-1.json', {...verdict(),additions:[refresh],callers:[checked]});
  run('route', /Cannot replace criterion/);
  write('verdict-1.json', {...verdict(open),additions:[more]});
  const before = {...vars};
  assert.equal(run('route'),'REWORK');
  assert.equal(vars.coverage_file,'coverage-1.json');
  const digest = vars.coverage_digest;
  Object.assign(vars,before);
  assert.equal(run('route'),'REWORK');
  assert.equal(vars.coverage_digest,digest);
  assert.deepEqual(JSON.parse(readFileSync(join(dir,vars.coverage_file),'utf8')), [refresh,later,more]);
  vars.lap = '2';
  write('verdict-2.json', {...verdict(fixed),callers:[checked]});
  run('route', /Missing caller check for C2/);
  write('verdict-2.json', {...verdict(fixed),callers:[checked,{...checked,id:'C2',evidence:'load more recovers'}]});
  assert.equal(run('route'),'ACCEPT');
  assert.equal(run('next'),'MORE');
  vars.lap = '3';
  write('verdict-3.json', verdict());
  run('route', /Missing caller check for C3/);
  write(vars.coverage_file,[refresh]);
  run('route', /Coverage changed/);
});

test('a rejected finding cannot be reopened by renaming or repeating its evidence', t => {
  const {vars,write,run} = review(t);
  write('verdict-1.json', verdict({...open,status:'rejected',evidence:'One start'}));
  assert.equal(run('route'),'ACCEPT');
  assert.equal(run('next'),'MORE');
  vars.lap = '2';
  const renamed = {...open,id:'new-name'};
  for (const new_evidence of [undefined,'  ONE  start ']) {
    write('verdict-2.json',verdict({...renamed,new_evidence}));
    run('route', /Reopening duplicate-work/);
  }
  write('verdict-2.json',verdict({...renamed,new_evidence:'Restart after timeout duplicated work in new trace'}));
  assert.equal(run('route'),'REWORK');
});

test('a repair after acceptance must say what changed', t => {
  const {startRepair,write,run,repair} = whole(t);
  startRepair();
  write('verdict-2.json',verdict(fixed));
  assert.equal(run('route'),'ACCEPT');
  repair({new_evidence:''});
  run('rework', /Reopening duplicate-work/);
});

test('implementation details, missing reasons and resolved issues cannot trigger an owner question', t => {
  const {run,write} = review(t);
  for (const choice of [null, {kind:'implementation'}, {question:' '}, {reason:''}]) {
    const item = withChoice(open);
    item.owner_decision = choice && {...item.owner_decision,...choice};
    write('verdict-1.json', verdict(item));
    run('route', /owner decision kind/);
  }
  write('verdict-1.json',verdict(withChoice(fixed)));
  run('route', /owner decision kind/);
});

test('a choice discovered in the final verdict cites that verdict and leaves implementation open', t => {
  const {run,write,vars,dir,ledger} = review(t);
  write('verdict-1.json',verdict(open));
  assert.equal(run('route'),'REWORK');
  vars.lap = '2';
  write('verdict-2.json',verdict(open));
  assert.equal(run('route'),'OPINION');
  vars.opinion_lap = '2';
  write('opinion-2.md','The two cases imply different durability requirements.');
  const item = withChoice(open);
  item.owner_decision.kind = 'architecture';
  write('verdict-2-final.json',verdict(item));
  const ask = run('route');
  assert.match(readFileSync(join(dir,ask.document),'utf8'),/verdict-2-final\.json/);
  assert.equal(run('route',undefined,answered(ask)),'REWORK');
  assert.equal(ledger().issues[0].status,'open');
  assert.equal(ledger().issues[0].binding,true);
});
