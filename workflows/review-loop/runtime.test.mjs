import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, existsSync, readFileSync, symlinkSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import { embedded } from './build.mjs';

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
    if (mode === 'feature') write('requirements.json',[{id:'A1',expected:'one launch'}]);
    if (mode === 'fixes') {
      write('findings.md','prior review');
      write('findings.json',[{id:'F1',severity:'blocking'}]);
      write('triage.json',[{id:'F1',status:'active',evidence:'probe'}]);
    }
    const vars = {mode, source_ref:source, target_ref:target, resume_plan:resume, interrogate:'auto'};
    if (mode === 'feature') vars.start_revision = source;
    function run(action, error, extra = {}) {
      const env = { PATH:process.env.PATH, WF_RUN_ID:id, WF_ARTIFACTS_DIR:a, WF_REQUEST:'do it', ...extra };
      for (const [key, value] of Object.entries(vars)) env['WF_VAR_' + key.toUpperCase()] = value;
      const r = spawnSync(process.execPath, ['--input-type=module','-', action],
        { input: embedded(action), cwd: action === 'prepare' ? repo : vars.cwd || repo, env, encoding:'utf8' });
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
    return {run, vars, write, id, source, target, a, repo, git};
  };
}

function withOrigin(t) {
  const make = project(t);
  const {repo, git, source, target} = make();
  const bare = join(repo, '..', 'origin.git');
  git('init', '--bare', '-q', '--initial-branch=stable', bare);
  git('remote', 'add', 'origin', bare);
  git('push', '-q', 'origin', target + ':refs/heads/stable', source + ':refs/heads/topic',
    target + ':refs/heads/other', source + ':refs/heads/alias');
  // The caller, local origin/HEAD and remote-tracking tips all disagree with the server.
  git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/topic');
  git('update-ref', 'refs/remotes/origin/stable', source);
  git('update-ref', 'refs/remotes/origin/topic', target);
  git('switch', '-q', '-c', 'unrelated');
  git('commit', '-qm', 'unrelated', '--allow-empty');
  const original = git('rev-parse', 'HEAD');
  return (mode = 'feature', resume) => {
    const f = make(mode, resume);
    delete f.vars.start_revision;
    Object.assign(f.vars, mode === 'feature' ? {branch:'feat/demo'} :
      {branch:'topic', base_branch:'stable', pr_url:'https://gitlab.com/test/repo/-/merge_requests/1'});
    return {...f, bare, original};
  };
}

test('feature pins the fresh origin default and leaves the caller on its own branch', t => {
  const {run, vars, a, bare, git, original, target, source} = withOrigin(t)();
  assert.equal(run('prepare'), 'PLAN');
  assert.equal(git('-C', vars.cwd, 'rev-parse', 'HEAD'), target);
  assert.equal(git('-C', vars.cwd, 'branch', '--show-current'), 'feat/demo');
  assert.equal(git('branch', '--show-current'), 'unrelated');
  assert.equal(git('rev-parse', 'HEAD'), original);
  const hash = data => createHash('sha256').update(data).digest('hex');
  const snapshot = readFileSync(join(a, 'delivery.json'), 'utf8');
  assert.deepEqual(JSON.parse(snapshot), {
    mode:'feature', publish:'feature', work_branch:'feat/demo', branch:'feat/demo',
    base_branch:'stable', source_sha:target, target_sha:target, pr_url:'', origin:hash(bare),
  });
  assert.equal(vars.delivery_digest, hash(snapshot));
  assert.equal(vars.diff_base, target);
  assert.equal(vars.publish, 'feature');
  assert.equal(run('prepare'), 'PLAN');
  git('-C', bare, 'update-ref', 'refs/heads/stable', source);
  run('prepare', /Delivery inputs changed/);
  assert.equal(readFileSync(join(a, 'delivery.json'), 'utf8'), snapshot);
  assert.equal(git('-C', vars.cwd, 'rev-parse', 'HEAD'), target);
});

test('feature accepts an explicit remote base, local delivery or an explicit pinned local start', t => {
  const make = withOrigin(t);
  const f = make();
  Object.assign(f.vars, {branch:'', base_branch:'topic', delivery:'local'});
  f.run('prepare');
  assert.equal(f.vars.work_branch, 'rails-loop-' + f.id);
  assert.equal(f.vars.source_sha, f.source);
  assert.equal(f.vars.base_branch, 'topic');
  assert.equal(f.vars.publish, 'local');
  assert.equal(JSON.parse(readFileSync(join(f.a,'delivery.json'))).origin, '');
  const local = make();
  local.vars.start_revision = 'HEAD';
  local.run('prepare', /full commit SHA/);
  local.vars.start_revision = local.original;
  local.run('prepare');
  assert.equal(local.vars.publish, 'local');
  assert.equal(local.vars.source_sha, local.original);
});

test('feature fails closed on missing origin, unknown HEAD, invalid and conflicting branches', t => {
  const offline = project(t)();
  delete offline.vars.start_revision;
  offline.run('prepare', /failed for origin/);
  const make = withOrigin(t);
  for (const [changes, error] of [
    [{branch:'refs/heads/bad'}, /plain branch/],
    [{base_branch:'--upload-pack=bad'}, /plain branch/],
    [{base_branch:'stable:refs/heads/unrelated'}, /check-ref-format/],
    [{branch:'stable'}, /target branch/],
    [{base_branch:'absent'}, /fetch failed/],
    [{branch:'topic'}, /already exists on origin/],
    [{branch:'unrelated'}, /already exists/],
    [{local_only:'yes'}, /Invalid delivery/],
  ]) {
    const f = make();
    Object.assign(f.vars, changes);
    f.run('prepare', error);
    assert.equal(f.git('rev-parse', 'HEAD'), f.original);
  }
  const f = make();
  f.git('-C', f.bare, 'symbolic-ref', 'HEAD', 'refs/heads/nonexistent');
  f.run('prepare', /default branch/);
});

test('PR fixes fetch both tips and isolate edits on a run branch, local ranges need pinned commits', t => {
  const make = withOrigin(t);
  const {vars, run, git, source, target, id} = make('fixes');
  run('prepare');
  assert.equal(vars.branch, 'topic');
  assert.equal(vars.work_branch, 'rails-loop-' + id);
  assert.equal(git('-C', vars.cwd, 'branch', '--show-current'), vars.work_branch);
  assert.equal(git('-C', vars.cwd, 'rev-parse', 'HEAD'), source);
  assert.equal(vars.target_sha, target);
  assert.equal(vars.publish, 'fixes');
  const blocked = make('fixes');
  blocked.vars.local_only = 'true';
  blocked.run('prepare');
  assert.equal(blocked.vars.publish, 'local');
  for (const [changes, error] of [
    [{branch:''}, /plain branch/],
    [{base_branch:''}, /plain branch/],
    [{branch:'stable'}, /target branch/],
    [{source_ref:''}, /Missing PR head/],
    [{source_ref:target}, /PR head changed/],
  ]) {
    const f = make('fixes');
    Object.assign(f.vars, changes);
    f.run('prepare', error);
  }
  for (const mode of ['fixes','review']) {
    const local = project(t)(mode);
    local.vars.target_ref = '';
    local.run('prepare', /full commit SHA/);
    local.vars.target_ref = local.target;
    local.run('prepare');
    assert.equal(local.vars.publish, 'local');
    if (mode === 'review') assert.equal(local.git('-C', local.vars.cwd, 'branch', '--show-current'), '');
  }
});

test('resuming checks the PR identity and base and allows a fresh feature topic', t => {
  const make = withOrigin(t);
  function draft(f) {
    f.run('prepare');
    f.write('design.md','design');
    f.write('brief.md','brief');
    f.write('unit-1.md','unit');
    f.write('plan.json', {units:1,pending_ends:'1',contested:true,finding_ids:['F1'],
      criteria:f.vars.mode === 'feature' ? [{id:'A1',unit:1}] : []});
    assert.equal(f.run('draft'), 'CHALLENGE');
  }
  const fix = make('fixes');
  draft(fix);
  assert.equal(make('fixes', fix.id).run('prepare'), 'CHALLENGE');
  for (const changes of [{pr_url:fix.vars.pr_url + '2'}, {base_branch:'other'}, {branch:'alias'}]) {
    const f = make('fixes', fix.id);
    Object.assign(f.vars, changes);
    f.run('prepare', /Cannot import/);
  }
  const feature = make();
  draft(feature);
  const resumed = make('feature', feature.id);
  resumed.vars.branch = 'feat/new';
  assert.equal(resumed.run('prepare'), 'CHALLENGE');
  const edited = make('feature', feature.id);
  edited.write('requirements.json',[{id:'A1',expected:'two launches'}]);
  edited.run('prepare',/Cannot import/);
  const retargeted = make('feature', feature.id);
  Object.assign(retargeted.vars, {branch:'feat/newer',base_branch:'other'});
  retargeted.run('prepare', /Cannot import/);
});

test('resumes at the last complete planning stage and pins the exact review input', t => {
  const make = project(t);
  const one = make('fixes');
  assert.equal(one.run('prepare'), 'PLAN');
  one.write('design.md','design');
  one.write('plan.json', {units:1,pending_ends:'1',contested:true,finding_ids:['F1'],criteria:[]});
  one.write('brief.md','brief');
  one.run('draft',/unit-1.md/);
  one.write('unit-1.md','original');
  assert.equal(one.run('draft'), 'CHALLENGE');
  const two = make('fixes', one.id);
  two.write('triage.json',[]);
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
  write('plan.json', {units:0,pending_ends:'',contested:false,finding_ids:[],criteria:[]});
  write('triage.json',[{id:'F1',status:'disproved',evidence:'first probe'}]);
  assert.equal(run('draft'), 'CHALLENGE');
  run('settled', /challenge.md/);
  write('challenge.md','independent probe');
  run('challenged');
  assert.equal(run('settled'), 'NONE');
  assert.equal(vars.finding_ids, '[]');
});

test('fixes require evidence for every planned finding even if a later file omits it', t => {
  const {run, write, vars, source} = project(t)('fixes');
  write('findings.json',[{id:'F1',severity:'blocking'},{id:'F2',severity:'important'}]);
  write('triage.json',['F1','F2'].map(id=>({id,status:'active',evidence:'probe'})));
  run('prepare');
  write('design.md','triage');
  write('brief.md','brief');
  write('unit-1.md','two issues with one root cause');
  const plan = {units:1,pending_ends:'1',contested:false,finding_ids:['F1','F2'],criteria:[]};
  write('plan.json', plan);
  assert.equal(run('draft'), 'READY');
  write('plan.json', {...plan, finding_ids:['F1']});
  run('lap');
  run('pin');
  write('verify-1.md', 'integration passed');
  const first = {id:'F1', expected:'one writer', actual:'one writer', evidence:'verify-1.md'};
  const second = {id:'F2', expected:'no replay', actual:'no replay', evidence:'output.log'};
  const prove = findings => write('verification-1.json', {head:source, pass:true, evidence:['verify-1.md'], findings,criteria:[]});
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
  for (const name of ['brief.md','unit-1.md','design.md']) write(name,'launch');
  write('plan.json',{units:1,pending_ends:'1',contested:false,criteria:[{id:'A1',unit:1}]});
  run('draft');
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
  write('verification-1.json', {head:source, pass:true, evidence:['verify-1.md'],
    criteria:[{id:'A1',actual:'one launch',evidence:'verify-1.md'}]});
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
  write('seat-1.json',{probes:[],candidates:[]});
  write('seat-2.json',{probes:[],candidates:[]});
  assert.equal(run('collect'),'REVIEW');
  write('engineering.md','Changes requested without evidence');
  run('verdict',/engineering.json/);
  write('engineering.json',{head:vars.panel_head,summary:'All paths checked',decisions:[]});
  assert.equal(run('verdict'),'DONE');
  assert.equal(vars.verdict,'No actionable findings');
  vars.guide = 'true';
  assert.equal(run('verdict'),'GUIDE');
});

test('feature obligations survive amended cards and require proof of every caller and failure case', t => {
  const {run,vars,write,source} = project(t)();
  const requirements = [{id:'A1',expected:'Refresh is enabled after a failed recovery'},{id:'A2',expected:'a failed load more can be retried'}];
  const a1 = {id:'A1', unit:1};
  const a2 = {id:'A2', unit:2, caller:'loadMore'};
  const failure = {id:'H1',unit:2,expected:'a failed login recovery releases the button'};
  const plan = criteria => write('plan.json',{units:2,pending_ends:'1,2',contested:false,criteria});
  write('requirements.json',[]);
  run('prepare',/at least one requirement/);
  write('requirements.json',requirements);
  run('prepare');
  for (const name of ['brief.md','design.md','unit-1.md','unit-2.md']) write(name,'launch and retry');
  plan([a1]);
  run('draft',/Unassigned requirement A2/);
  plan([a1,a2,a2]);
  run('draft',/duplicate/);
  plan([a1,{...a2,expected:'first load only'}]);
  run('draft',/Cannot replace/);
  plan([a1,a2,{...failure,unit:3}]);
  run('draft',/Invalid unit/);
  plan([a1,a2,failure]);
  write('requirements.json',requirements.slice(0,1));
  run('draft',/Requirements changed/);
  write('requirements.json',requirements);
  assert.equal(run('draft'),'READY');
  plan([a1]);
  write('unit-2.md','refresh only');
  run('lap');
  run('pin');
  const proof = criteria => write('verification-1.json',{head:source,pass:true,evidence:['verify-1.md'],criteria});
  const first = {id:'A1',actual:'Refresh is enabled after a failed recovery',evidence:'verify-1.md'};
  const more = {id:'A2',actual:'can retry',evidence:'verify-1.md',disposition:'updated'};
  const hazard = {id:'H1',actual:'enabled after 409 + failure',evidence:'failure.log'};
  write('verify-1.md','Refresh is enabled after a failed recovery');
  proof([first]);
  run('checked',/Missing verification observation for A2/);
  proof([first,{...more,disposition:''}]);
  run('checked',/Missing caller disposition/);
  proof([first,more]);
  run('checked',/Missing verification observation for H1/);
  proof([first,more,hazard]);
  run('checked',/failure.log/);
  write('failure.log','recovered');
  proof([first,more,hazard,hazard]);
  run('checked',/duplicate/);
  proof([first,more,hazard,{...hazard,id:'H2'}]);
  run('checked',/Unexpected verification/);
  proof([more,first,hazard]);
  assert.equal(run('checked'),'VERIFIED');
  write(vars.coverage_file,[]);
  run('checked',/Coverage changed/);
});
