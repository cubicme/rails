import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync, symlinkSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { build as original } from '../review-loop/build.mjs';
import { build } from './build.mjs';

const workflow = build();
const step = id => workflow.steps.find(s => s.id === id);
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(),'master loop '));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const a = join(dir,'artifacts'),cwd = join(dir,'project');
  mkdirSync(a);
  mkdirSync(cwd);
  const git = (...args) => execFileSync('git',args,{cwd,encoding:'utf8'}).trim();
  git('init','-q');
  const commit = (file, content = 'body') => {
    writeFileSync(join(cwd,file),content);
    git('add',file);
    git('-c','user.name=Test','-c','user.email=test@example.org','commit','-qm',file);
    return git('rev-parse','HEAD');
  };
  const put = (file, content, dir = a) => writeFileSync(join(dir,file),
    typeof content === 'string' ? content : JSON.stringify(content));
  const load = file => JSON.parse(readFileSync(join(a,file),'utf8'));
  const criteria = [{id:'A',unit:1,expected:'one writer'}];
  const base = commit('config');
  const head = commit('writer');
  const vars = {lap:'1', round_base:base, diff_base:base, coverage_file:'coverage-0.json',
    coverage_digest:createHash('sha256').update(JSON.stringify(criteria)).digest('hex')};
  put(vars.coverage_file,criteria);
  put('handoff-1.md','writer changed');
  function run(id, error, index = 22) {
    const env = {PATH:process.env.PATH, WF_ARTIFACTS_DIR:a, WF_STEP_INDEX:String(index)};
    for (const [k,v] of Object.entries(vars)) env['WF_VAR_' + k.toUpperCase()] = v;
    const r = spawnSync('bash',['-c',step(id).script],{cwd,encoding:'utf8',env});
    if (error) {
      assert.notEqual(r.status,0,id);
      assert.match(r.stderr,error);
    } else {
      assert.equal(r.status,0,id + '\n' + r.stderr);
      const out = r.stdout.match(/^VARS: (.*)$/m);
      if (out) Object.assign(vars,JSON.parse(out[1]));
      return r.stdout;
    }
  }
  const check = {id:'A',check:'count writers',action:'new',why:'new path',paths:['writer','config']};
  const map = (checks=[check], extra={}) => put('impact-' + vars.check_key + '.json',{head:vars.check_head,checks,...extra});
  function worker(role,patch={}) {
    const dir = join(vars.branch_dir,role);
    const results = load(vars.assignment_file).jobs[role].map(id => ({
      id,status:'pass',actual:'one',profile:'node 22 locked',evidence:'same.log',
    }));
    put('same.log',role,dir);
    put('private.txt','not for publication',dir);
    put('result.json',{head:vars.check_head,files:['same.log'],summary:'ok',results,...patch},dir);
  }
  function round() {
    run('scope');
    map();
    run('assign');
    worker('inspect');
    worker('focused');
    run('gather');
  }
  return {a,dir,put,load,head,vars,run,check,map,worker,commit,round};
}

test('clone is independent, self-contained and leaves all original variables intact', () => {
  const before = structuredClone(original());
  const master = build();
  assert.equal(master.name,'Master Loop I');
  assert.deepEqual(master, workflow);
  master.variables[0].name = 'different';
  assert.deepEqual(original(),before);
  assert.match(step('implement').dispatch,/directly affected tests only/);
  assert.doesNotMatch(step('implement').dispatch,/identify a plausible wrong implementation/);
  assert.equal(step('mutation').bindings.model,'independent');
  for (const id of ['focused','suite']) assert.equal(step(id).bindings.model,'tester');
  assert.equal(step('impact').bindings.model,'analyst');
  assert.equal(step('review').bindings.model,'reviewer');
  assert.equal(step('verify').bindings.model,'reviewer');
  for (const id of ['prepare','next','rework','deliver','verdict']) {
    assert.equal(step(id).script,before.steps.find(s => s.id === id).script);
  }
});

test('every changed file, open concern and criterion must be mapped on the pinned commit', t => {
  const {run,put,load,map,vars,check} = fixture(t);
  put('concerns-1.json',[{id:'duplicate',outcome:'two writers'}]);
  run('scope');
  map();
  assert.match(run('assign'), /OUTCOME: CORRECT_MAP/);
  assert.match(vars.check_error,/Missing impact check for issue:duplicate/);
  run('assign',/Missing impact check for issue:duplicate/);
  const repair = {...check,id:'issue:duplicate'};
  map([check,repair],{head:'old'});
  run('assign',/pinned commit/);
  map([check,repair].map(r => ({...r,paths:[]})));
  run('assign',/Missing changed paths/);
  map([check,{...repair,action:'defer',until:'next unit'}]);
  run('assign',/Cannot defer/);
  map([check,repair]);
  run('assign');
  assert.deepEqual(load(vars.assignment_file).jobs.focused,['A','issue:duplicate']);
  map([repair,check]);
  run('gather',/changed evidence/);
});

test('a missing, stale, unsafe or incomplete worker result prevents publication and keeps both worktrees',t => {
  const {a,vars,run,map,worker,head,put} = fixture(t);
  run('scope');
  map();
  run('assign');
  worker('inspect');
  assert.match(run('gather'),/CORRECT_FOCUSED/);
  run('gather',/ENOENT/);
  worker('focused',{head:'old'});
  run('gather',/Invalid branch result/);
  worker('focused',{results:[]});
  run('gather',/Missing focused result/);
  for (const files of [['../../file'],['result.json'],['same.log','same.log']]) {
    worker('focused',{files});
    run('gather',/Invalid branch evidence/);
  }
  symlinkSync('same.log',join(vars.branch_dir,'focused','link'));
  worker('focused',{files:['link']});
  run('gather',/regular file/);
  worker('focused');
  put('dirty','uncommitted',vars.work_focused);
  run('gather',/Cannot reuse/);
  assert.ok(existsSync(vars.work_inspect) && existsSync(vars.work_focused));
  assert.equal(readdirSync(a).some(f => f.startsWith('round-1-')),false);
  assert.equal(head,vars.check_head);
});

test('collector can replay after release and seals the content of published results',t => {
  const {round,vars,run,a,load,put} = fixture(t);
  round();
  const digest = vars.evidence_digest;
  assert.ok(!existsSync(vars.work_inspect) && !existsSync(vars.work_focused));
  // A Rails retry sees the same inputs as the interrupted collector.
  delete vars.evidence_digest;
  delete vars.evidence_file;
  run('gather');
  assert.equal(vars.evidence_digest,digest);
  assert.equal(readdirSync(a).some(f => f.includes('private.txt')),false);
  const row = load(vars.evidence_file).checks[0].observation;
  assert.equal(row.evidence,'round-1-focused-same.log');
  put(row.evidence,'different');
  run('gather',/conflicts/);
  run('route',/changed evidence/);
});

test('reuse carries provenance across unrelated commits and rejects a changed dependency or profile',t => {
  const {head,vars,run,map,worker,commit,check,round,load,put} = fixture(t);
  round();
  const next = n => {
    vars.lap = String(n);
    vars.round_base = vars.check_head;
    put('handoff-' + n + '.md','handoff');
    run('scope');
  };
  commit('notes');
  next(2);
  const reuse = {...check,action:'reuse',profile:'node 22 locked'};
  const extra = {other:[{path:'notes',why:'documentation only'}]};
  map([{...reuse,profile:'other'}],extra);
  assert.match(run('assign'),/CORRECT_MAP/);
  run('assign',/No matching/);
  map([reuse],extra);
  run('assign');
  assert.deepEqual(load(vars.assignment_file).jobs.focused,[]);
  worker('inspect');
  worker('focused');
  run('gather');
  assert.equal(load(vars.evidence_file).checks[0].observation.head,head);
  commit('config','changed');
  next(3);
  map([reuse]);
  assert.match(run('assign'),/CORRECT_MAP/);
  run('assign',/Dependency changed/);
  map([{...reuse,paths:['writer']}],{other:[{path:'config',why:'ignore'}]});
  run('assign',/No matching/);
});

test('unresolved observations need reviewer evidence and cannot silently pass',t => {
  const {run,worker,map,put} = fixture(t);
  run('scope');
  map();
  run('assign');
  worker('inspect');
  worker('focused',{results:[{id:'A',status:'fail',actual:'two',evidence:'same.log'}]});
  run('gather');
  put('verdict-1.json',{decision:'accept'});
  run('route',/Unresolved focused result/);
});

test('final checks reject deferred coverage, skip unneeded mutations and block an untested project',t => {
  const {round,head,vars,run,map,worker,check,load,put} = fixture(t);
  round();
  vars.verify_sha = head;
  run('finalScope');
  map([{...check,action:'defer',until:'later'}]);
  assert.match(run('finalAssign'),/CORRECT_MAP/);
  run('finalAssign',/Cannot defer/);
  map();
  run('finalAssign');
  assert.match(run('mutationGate'),/SKIP/);
  assert.match(run('mutationReady'),/No unresolved/);
  assert.deepEqual(load(vars.assignment_file).jobs,{integration:['journey','A'],suite:['project']});
  worker('integration');
  worker('suite',{results:[{id:'project',status:'blocked',actual:'offline',evidence:'same.log'}]});
  run('finalGather');
  put('verification-1.json',{head,pass:true,criteria:[]});
  run('checked',/Cannot pass with blocked/);
  put('inconclusive-1.md','offline');
  run('inconclusive');
  run('finalScope',null,31);
  assert.equal(vars.check_key,'final-1-31');
  assert.equal(load(vars.scope_file).previous.file,'evidence-final-1-22.json');
});

test('a surviving mutation needs an explicit assessment, never a fabricated catch',t => {
  const {round,head,vars,run,map,worker,check,put} = fixture(t);
  round();
  vars.verify_sha = head;
  run('finalScope');
  map([{...check,mutate:'drop the check'}]);
  run('finalAssign');
  assert.match(run('mutationGate'),/TEST/);
  worker('integration');
  worker('suite');
  worker('mutation',{results:[{id:'A',status:'survived',actual:'still passed',evidence:'same.log'}]});
  run('finalGather');
  put('verify-1.md','verified');
  const row = {id:'A',actual:'one',evidence:vars.check_key + '-integration-same.log'};
  const proof = {head,pass:true,evidence:['verify-1.md'],criteria:[row]};
  put('verification-1.json',proof);
  run('checked',/Missing mutation decision/);
  proof.mutations = [{id:'A',decision:'caught',reason:'green'}];
  put('verification-1.json',proof);
  run('checked',/Missing mutation assessment/);
  proof.mutations[0] = {id:'A',decision:'equivalent',reason:'unreachable under the agreed contract'};
  put('verification-1.json',proof);
  run('checked');
  assert.equal(vars.verified_sha,head);
});

test('standalone review publishes both private seats and selected binary proof, retaining the panel format',t => {
  const {a,put,load,run,vars} = fixture(t);
  vars.mode='review';
  run('panel');
  run('openPanel');
  const binary = Buffer.from([137,80,78,71,0,255,128]);
  for (const seat of ['seat-1','seat-2']) {
    const dir = join(vars.panel_dir,seat);
    put(seat + '.md',seat,dir);
    put('notes.txt','scratch',dir);
    put(seat + '.json',{candidates:[],probes:[seat + '-image.png']},dir);
    writeFileSync(join(dir,seat + '-image.png'),binary);
  }
  assert.ok(!existsSync(join(a,'seat-1.md')));
  assert.match(run('collect'),/OUTCOME: REVIEW/);
  assert.deepEqual(load('seat-2.json').candidates,[]);
  assert.equal(readFileSync(join(a,'seat-1.md'),'utf8'),'seat-1');
  assert.deepEqual(readFileSync(join(a,'seat-2-image.png')),binary);
  assert.ok(!existsSync(join(a,'notes.txt')));
  assert.ok(!existsSync(vars.wt_1) && !existsSync(vars.wt_2));
  assert.match(run('collect'),/OUTCOME: REVIEW/);
});

test('map routes a command criterion only to the project worker',t => {
  const {round,head,vars,run,map,worker,check,load} = fixture(t);
  round();
  vars.verify_sha = head;
  run('finalScope');
  map([{...check,worker:'suite'}]);
  run('finalAssign');
  assert.deepEqual(load(vars.assignment_file).jobs,{integration:['journey'],suite:['project','A']});
  worker('integration');
  worker('suite');
  run('finalGather');
  assert.equal(load(vars.evidence_file).checks[0].observation.evidence,vars.check_key + '-suite-same.log');
});

test('a single bad report goes back to its original role without repeating the split',t => {
  const {run,map,vars,worker,load} = fixture(t);
  run('scope');
  map();
  run('assign');
  worker('inspect');
  worker('focused',{results:[]});
  assert.match(run('gather'),/OUTCOME: CORRECT_FOCUSED/);
  assert.match(vars.check_error,/Missing focused result/);
  const correction = workflow.edges.find(e => e.from === 'gather' && e.rule.label === 'CORRECT_FOCUSED').to;
  assert.deepEqual(step(correction).bindings,step('focused').bindings);
  assert.deepEqual(workflow.edges.filter(e => e.from === correction).map(e => e.to),['gather']);
  worker('focused');
  assert.match(run('gather'),/OUTCOME: COLLECTED/);
  assert.equal(vars.check_error,'');
  assert.equal(load(vars.evidence_file).results.inspect.observations.length,1);
});
