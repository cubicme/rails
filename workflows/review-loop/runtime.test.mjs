import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, existsSync, readFileSync, symlinkSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import test from 'node:test';

const runtime = readFileSync(new URL('./runtime.mjs', import.meta.url), 'utf8');

export function project(t) {
  const dir = mkdtempSync(join(tmpdir(), 'review loop-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const repo = join(dir, 'root $ with spaces');
  execFileSync('git', ['init', '-q', repo]);
  const git = (...args) => execFileSync('git', ['-c','user.email=test@example.org','-c','user.name=Test',...args], {cwd:repo, encoding:'utf8'}).trim();
  git('commit', '-qm','start','--allow-empty');
  const target = git('rev-parse', 'HEAD');
  git('commit', '-qm','reviewed','--allow-empty');
  const source = git('rev-parse', 'HEAD');
  return (mode = 'feature', resume = '') => {
    const id = randomUUID();
    const runDir = join(dir, id);
    const a = join(runDir, 'artifacts');
    mkdirSync(a, { recursive: true });
    const write = (name, data) => writeFileSync(join(a,name), typeof data === 'string' ? data : JSON.stringify(data));
    write('../run.json', {id, status:'failed', contextId:'test', workflow:{id:'loop', version:1}});
    write('goal.md','build it');
    write('findings.md','prior review');
    const vars = {mode, source_ref:source, target_ref:target, resume_plan:resume, interrogate:'auto'};
    function run(action, error, extra = {}) {
      const env = { PATH:process.env.PATH, WF_RUN_ID:id, WF_ARTIFACTS_DIR:a, WF_REQUEST:'do it', ...extra };
      for (const [key, value] of Object.entries(vars)) env['WF_VAR_' + key.toUpperCase()] = value;
      const r = spawnSync(process.execPath, ['--input-type=module','-', action],
        { input: runtime, cwd: vars.cwd || repo, env, encoding:'utf8' });
      if (error) {
        assert.notEqual(r.status, 0);
        assert.match(r.stderr, error);
        return;
      }
      assert.equal(r.status, 0, r.stderr);
      const ask = r.stdout.match(/^ASK: (.+)\n$/);
      if (ask) return JSON.parse(ask[1]);
      const [,json,outcome] = r.stdout.match(/^VARS: (.+)\nOUTCOME: (\w+)\n$/);
      Object.assign(vars, JSON.parse(json));
      return outcome;
    }
    return {run, vars, write, id, source, target, a};
  };
}

test('resumes at the last complete planning stage and pins the exact review input', t => {
  const make = project(t);
  const one = make('fixes');
  assert.equal(one.run('prepare'), 'PLAN');
  one.write('design.md','design');
  one.write('plan.json', {units:1,pending_ends:'1',contested:true,finding_ids:['F1']});
  one.write('brief.md','brief');
  one.run('draft',/unit-1.md/);
  one.write('unit-1.md','original');
  assert.equal(one.run('draft'), 'CHALLENGE');
  const two = make('fixes', one.id);
  assert.equal(two.run('prepare'), 'CHALLENGE');
  two.write('challenge.md','counterexample');
  two.run('challenged');
  const three = make('fixes', two.id);
  assert.equal(three.run('prepare'), 'SETTLE');
  three.write('unit-1.md','decision');
  assert.equal(three.run('settled'),'READY');
  three.write('unit-1.md','later change');
  const four = make('fixes', three.id);
  assert.equal(four.run('prepare'),'READY');
  assert.equal(four.run('settled'),'READY');
  assert.equal(four.vars.finding_ids, '["F1"]');
  assert.equal(readFileSync(join(four.a,'unit-1.md'),'utf8'),'decision');
  assert.equal(four.vars.source_sha, one.source);
  assert.notEqual(four.vars.cwd, three.vars.cwd);
  const changed = make('fixes', three.id);
  changed.write('findings.md','changed');
  changed.run('prepare',/Cannot import/);
  const moved = make('fixes', three.id);
  moved.vars.source_ref = moved.target;
  moved.run('prepare',/Cannot import/);
  const revised = make('fixes', three.id);
  revised.write('../run.json', {id:revised.id, contextId:'test', context:{text:'new rules'}, workflow:{id:'loop', version:1}});
  revised.run('prepare',/Cannot import/);
  const answer = make('fixes', three.id);
  answer.write('../run.json', {id:answer.id, contextId:'test', requests:[{title:'scope',answer:{text:'changed'}}], workflow:{id:'loop', version:1}});
  answer.run('prepare',/Cannot import/);
});

test('fixes plans require distinct finding IDs and allow no IDs only for a zero-fix report', t => {
  const {run, write, vars} = project(t)('fixes');
  run('prepare');
  write('design.md','triage');
  write('brief.md','brief');
  write('unit-1.md','fixes');
  for (const finding_ids of [undefined, [], 'F1', [1], [' '], ['F1','F1']]) {
    write('plan.json', {units:1,pending_ends:'1',contested:false,finding_ids});
    run('draft', /finding_ids/);
  }
  write('plan.json', {units:0,pending_ends:'',contested:false,finding_ids:['F1']});
  run('draft', /finding_ids/);
  write('plan.json', {units:0,pending_ends:'',contested:false,finding_ids:[]});
  assert.equal(run('draft'), 'NONE');
  assert.equal(vars.finding_ids, '[]');
});

test('fixes require evidence for every planned finding even if a later file omits it', t => {
  const {run, write, vars, source} = project(t)('fixes');
  run('prepare');
  write('design.md','triage');
  write('brief.md','brief');
  write('unit-1.md','two issues with one root cause');
  const plan = {units:1,pending_ends:'1',contested:false,finding_ids:['F1','F2']};
  write('plan.json', plan);
  assert.equal(run('draft'), 'READY');
  write('plan.json', {...plan, finding_ids:['F1']});
  run('lap');
  run('pin');
  write('verify-1.md', 'integration passed');
  const first = {id:'F1', expected:'one writer', actual:'one writer', evidence:'verify-1.md'};
  const second = {id:'F2', expected:'no replay', actual:'no replay', evidence:'output.log'};
  const prove = findings => write('verification-1.json', {head:source, pass:true, evidence:['verify-1.md'], findings});
  write('output.log', 'no replay');
  for (const findings of [undefined, [first], [first, first], [first, {...second,id:'F3'}],
    [first, {...second,expected:''}], [first, {...second,actual:'  '}], [first, null]]) {
    prove(findings);
    run('checked', /finding/i);
  }
  prove([first, {...second, evidence:'../run.json'}]);
  run('checked', /evidence filename/);
  prove([second, first]);
  write('output.log', ' ');
  run('checked', /Empty/);
  write('output.log', 'no replay');
  assert.equal(run('checked'), 'VERIFIED');
  assert.equal(vars.verified_sha, source);
});

test('inconclusive verification retries once per round and requires an answer to retry again', t => {
  const {run, write, vars, target} = project(t)();
  run('prepare');
  run('lap');
  run('pin');
  run('inconclusive', /inconclusive-1.md/);
  write('inconclusive-1.md', 'Need a running fixture');
  const sha = vars.verify_sha;
  vars.verify_sha = target;
  run('inconclusive', /changed/);
  vars.verify_sha = sha;
  assert.equal(run('inconclusive'), 'RETRY');
  assert.equal(vars.verify_retry, '1');
  const ask = run('inconclusive');
  assert.deepEqual(ask, {
    title:'Verification still blocked. Restore the missing prerequisite and retry the check.',
    document:'inconclusive-1.md', options:['Retry verification'],
  });
  assert.equal(run('inconclusive', undefined, {WF_REQUEST_JSON:JSON.stringify(ask)}), 'RETRY');
  assert.deepEqual(run('inconclusive'), ask);
  assert.equal(vars.verified_sha, undefined);
  run('lap');
  write('inconclusive-2.md', 'Fixture offline');
  assert.equal(run('inconclusive'), 'RETRY');
  assert.equal(vars.verify_retry, '2');
});

test('panel requires both reports, runs once and checks the final commit independently', t => {
  const {run, vars, write, source, a} = project(t)();
  run('prepare');
  assert.equal(run('panel'),'SKIP');
  vars.contested = 'yes';
  assert.equal(run('panel'),'RUN');
  assert.ok(existsSync(vars.wt_1));
  write('seat-1.md','clear');
  write('seat-1.json',{probes:[]});
  run('collect',/seat-2/);
  assert.ok(existsSync(vars.wt_1));
  write('seat-2.md','bug');
  run('collect',/seat-2.json/);
  for (const probes of [undefined, 'report', ['seat-1.md'], ['seat-2-../run.json'], [null]]) {
    write('seat-2.json', {probes});
    run('collect', /probe/i);
  }
  symlinkSync(join(a,'goal.md'),join(a,'seat-2-link'));
  write('seat-2.json', {probes:['seat-2-link']});
  run('collect', /regular file/);
  write('seat-2.json', {probes:['seat-2-case.mjs','seat-2-case.log']});
  run('collect', /seat-2-case.mjs/);
  write('seat-2-case.mjs', 'console.log(42)');
  write('seat-2-case.log', '  ');
  run('collect', /Empty/);
  assert.ok(existsSync(vars.wt_1) && existsSync(vars.wt_2));
  write('seat-2-case.log', '42');
  const scratch = join(vars.wt_2, 'uncollected.patch');
  writeFileSync(scratch, 'probe');
  run('collect', /changed or unrelated checkout/);
  assert.ok(existsSync(vars.wt_1) && existsSync(scratch));
  rmSync(scratch);
  assert.equal(run('collect'),'PANEL');
  assert.ok(!existsSync(vars.wt_1) && !existsSync(vars.wt_2));
  assert.equal(execFileSync(process.execPath,[join(a,'seat-2-case.mjs')],{encoding:'utf8'}).trim(), '42');
  assert.equal(run('collect'),'PANEL'); // Replaying after cleanup retains the evidence.
  assert.equal(run('panel'),'SKIP');
  run('lap');
  assert.equal(vars.lap, '1');
  run('pin');
  write('verification-1.json', {head:'prior', pass:true, evidence:['check.log']});
  run('checked',/Missing verification/);
  write('verification-1.json', {head:source, pass:true, evidence:['goal.md']});
  run('checked',/Missing verification/);
  write('verification-1.json', {head:source, pass:true, evidence:['verify-1.md']});
  run('checked',/verify-1.md/);
  write('verify-1.md', 'integration passed');
  run('checked');
  assert.equal(vars.verified_sha, source);
  writeFileSync(join(vars.cwd,'uncommitted'), 'oops');
  run('checked', /clean checkout/);
});

test('standalone review uses merge base and makes engineering available before opt-in guide', t => {
  const {run, vars, write, target} = project(t)('review');
  assert.equal(run('prepare'), 'INSPECT');
  assert.equal(vars.diff_base, target);
  assert.equal(run('panel'), 'RUN');
  write('seat-1.md','clear');
  write('seat-2.md','clear');
  write('seat-1.json',{probes:[]});
  write('seat-2.json',{probes:[]});
  assert.equal(run('collect'),'REVIEW');
  run('verdict',/engineering.md/);
  write('engineering.md','No open issues');
  assert.equal(run('verdict'),'DONE');
  vars.guide = 'true';
  assert.equal(run('verdict'),'GUIDE');
});
