import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, existsSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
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
    function run(action, error) {
      const env = { PATH:process.env.PATH, WF_RUN_ID:id, WF_ARTIFACTS_DIR:a, WF_REQUEST:'do it' };
      for (const [key, value] of Object.entries(vars)) env['WF_VAR_' + key.toUpperCase()] = value;
      const r = spawnSync(process.execPath, ['--input-type=module','-', action],
        { input: runtime, cwd: vars.cwd || repo, env, encoding:'utf8' });
      if (error) {
        assert.notEqual(r.status, 0);
        assert.match(r.stderr, error);
        return;
      }
      assert.equal(r.status, 0, r.stderr);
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
  one.write('plan.json', {units:1,pending_ends:'1',contested:true});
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

test('panel requires both reports, runs once and checks the final commit independently', t => {
  const {run, vars, write, source} = project(t)();
  run('prepare');
  assert.equal(run('panel'),'SKIP');
  vars.contested = 'yes';
  assert.equal(run('panel'),'RUN');
  assert.ok(existsSync(vars.wt_1));
  write('seat-1.md','clear');
  run('collect',/seat-2/);
  write('seat-2.md','bug');
  assert.equal(run('collect'),'PANEL');
  assert.ok(!existsSync(vars.wt_2));
  assert.equal(run('panel'),'SKIP');
  write('repair-0.json', {issues:[]});
  run('rework',/Every repair/);
  write('repair-0.json', {issues:[{id:'lost-work', outcome:'work lost', evidence:'log', directive:'fix recovery'}]});
  run('rework');
  assert.equal(vars.phase, 'whole');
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
  assert.equal(run('collect'),'REVIEW');
  run('verdict',/engineering.md/);
  write('engineering.md','No open issues');
  assert.equal(run('verdict'),'DONE');
  vars.guide = 'true';
  assert.equal(run('verdict'),'GUIDE');
});
