import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { build as previous } from '../master-loop/build.mjs';
import { build } from './build.mjs';

const workflow = build();
const step = id => workflow.steps.find(s => s.id === id);
const hash = raw => createHash('sha256').update(raw).digest('hex');
const response = {decision:'decline',reason:'The owner already serializes writes',evidence:'writer.ts claim()'};
const verdict = {decision:'accept',plan_check:'keep',issues:[],callers:[]};

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(),'architect reviews '));
  t.after(() => rmSync(root,{recursive:true,force:true}));
  const cwd = join(root,'project'), a = join(root,'artifacts');
  mkdirSync(cwd);
  mkdirSync(a);
  const git = (...args) => execFileSync('git',args,{cwd,encoding:'utf8'}).trim();
  git('init','-q');
  const commit = () => git('-c','user.name=Test','-c','user.email=test@example.org','commit','-qm','test','--allow-empty');
  commit();
  const head = git('rev-parse','HEAD');
  const put = (name,value,dir = a) => writeFileSync(join(dir,name),typeof value === 'string' ? value : JSON.stringify(value));
  const raw = name => readFileSync(join(a,name),'utf8');
  const load = name => JSON.parse(raw(name));
  const vars = {lap:'1',phase:'batches',batch:'1',batch_first:'1',batch_last:'1',units:'1',
    source_sha:head,round_base:head,batch_base:head,coverage_file:'coverage-0.json',coverage_digest:hash('[]')};
  put(vars.coverage_file,[]);
  function run(id, error) {
    const env = {PATH:process.env.PATH,WF_ARTIFACTS_DIR:a};
    for (const [name,value] of Object.entries(vars)) env['WF_VAR_' + name.toUpperCase()] = value;
    const r = spawnSync('bash',['-c',step(id).script],{cwd,env,encoding:'utf8'});
    if (error) {
      assert.notEqual(r.status,0,id);
      assert.match(r.stderr,error);
      return;
    }
    assert.equal(r.status,0,id + '\n' + r.stderr);
    const values = r.stdout.match(/^VARS: (.*)$/m);
    if (values) Object.assign(vars,JSON.parse(values[1]));
    return r.stdout.match(/^OUTCOME: (.*)$/m)?.[1];
  }
  function scope() {
    put('handoff-' + vars.lap + '.md','See production caller');
    run('scope');
    vars.evidence_file = 'evidence-' + vars.check_key + '.json';
    put(vars.evidence_file,{key:vars.check_key,head,files:{},checks:[],results:{}});
    vars.evidence_digest = hash(raw(vars.evidence_file));
  }
  function advise(patch = {}) {
    const dir = join(vars.branch_dir,'architecture');
    put('analysis.md','Compare claim() with its caller before moving validation.',dir);
    put('private.txt','Scratch',dir);
    put('result.json',{head,summary:'Inspect claim()',files:['analysis.md'],recommendation:'remodel',...patch},dir);
  }
  return {a,vars,run,put,load,raw,scope,advise,commit};
}

test('II has fresh read-only consultants and leaves I and the dispute and delivery roles alone', () => {
  const original = previous();
  assert.equal(workflow.name,'Master Loop II');
  assert.equal(original.name,'Master Loop I');
  assert.deepEqual(build(),workflow);
  assert.deepEqual(previous(),original);
  for (const id of ['planArchitect','architecture','revisionArchitect']) {
    assert.equal(step(id).ask,false);
    assert.deepEqual(step(id).bindings,{model:'architect',cwd:'work_architecture'});
    assert.match(step(id).dispatch,/first impossible step/);
    assert.match(step(id).dispatch,/Never maintain or rely on a responsibility map/);
    assert.equal(original.steps.some(s => s.id === id),false);
  }
  for (const id of ['opinion','opinionReady','checked','deliver','verdict','rework','next','assign','gather']) {
    assert.deepEqual(step(id),original.steps.find(s => s.id === id));
  }
  for (const id of ['settle','review','final']) assert.equal(step(id).bindings.model,'reviewer');
  assert.equal(new Set(workflow.steps.map(s => JSON.stringify(s.position))).size,workflow.steps.length);
});

test('a later clean batch starts without prior advice or a fresh checkout', t => {
  const {a,vars,run,scope,put} = fixture(t);
  Object.assign(vars,{lap:'8',plan_check:'adjust',pending_ends:'2',units:'2',architecture_key:'round-8',
    architecture_file:'old.md',architecture_head:'old',architecture_digest:'old',work_architecture:'old'});
  for (const f of ['brief.md','unit-1.md','unit-2.md']) put(f,'card');
  assert.equal(run('next'),'MORE');
  assert.equal(run('lap'),'BUILD');
  scope();
  assert.equal(vars.lap,'9');
  assert.equal(run('architectureGate'),'SKIP');
  for (const name of ['architecture_key','architecture_file','architecture_head','architecture_digest','work_architecture']) {
    assert.equal(vars[name],'');
  }
  assert.equal(existsSync(join(a,'..','branches')),false);
  assert.equal(run('collectArchitecture'),'REVIEW');
});

test('an immediate builder concern triggers advice and a changed scope cannot choose the branch', t => {
  const {vars,run,scope,put,load} = fixture(t);
  put('concerns-1.json',[{id:'ownership',outcome:'Two writers',evidence:'trace'}]);
  scope();
  const original = load(vars.scope_file);
  put(vars.scope_file,{...original,targets:[]});
  run('architectureGate',/current pinned round/);
  put(vars.scope_file,JSON.stringify(original,null,2) + '\n');
  assert.equal(run('architectureGate'),'CONSULT');
  assert.equal(vars.architecture_reason,'concern');
});

test('plan advice is published once and survives import at the settlement checkpoint', t => {
  const {a,vars,run,put,load,raw,advise} = fixture(t);
  Object.assign(vars,{phase:'plan',lap:'0'});
  run('planSetup');
  put('challenge.md','Challenge evidence');
  advise({recommendation:'veto'});
  assert.equal(run('planCollect'),'CORRECT');
  assert.ok(existsSync(vars.work_architecture));
  run('planCollect',/Expected analysis.md/);
  advise();
  const checkout = vars.work_architecture;
  assert.equal(run('planCollect'),'PLAN');
  const challenge = raw('challenge.md');
  assert.match(challenge,/Challenge evidence/);
  assert.match(challenge,/Compare claim/);
  assert.equal(existsSync(checkout),false);
  assert.equal(existsSync(join(a,'plan-architecture-private.txt')),false);
  assert.equal(run('planCollect'),'PLAN');
  assert.equal(raw('challenge.md'),challenge);
  run('challenged');
  const checkpoint = load('planning-checkpoint.json');
  assert.equal(checkpoint.stage,'settle');
  assert.equal(checkpoint.files['challenge.md'],challenge);
});

test('a draft does not spend a review, and a reviewer can decline a remodel with evidence', t => {
  const {a,vars,run,scope,put,load,advise} = fixture(t);
  scope();
  assert.equal(run('architectureGate'),'SKIP');
  put('verdict-1.json',{plan_check:'adjust',proposal:'Move validation'});
  assert.equal(run('route'),'CONSULT');
  assert.equal(vars.architecture_reason,'revision');
  assert.equal(existsSync(join(a,'review-ledger.json')),false);
  advise();
  assert.equal(run('collectArchitecture'),'REVIEW');
  put('verdict-1.json',verdict);
  assert.equal(run('route'),'REVIEW');
  assert.equal(existsSync(join(a,'review-ledger.json')),false);
  run('route',/Record architecture.decision/);
  put('verdict-1.json',{...verdict,architecture:response});
  assert.equal(run('route'),'ACCEPT');
  assert.equal(run('route'),'ACCEPT');
  const ledger = load('review-ledger.json');
  assert.equal(ledger.reviews.length,1);
  assert.deepEqual(ledger.reviews[0].verdict.architecture,response);
  put(vars.architecture_file,'Rewritten');
  run('route',/evidence or checkout changed/);
});

test('a whole-change repair uses current code and rejects a stale report or moved checkout', t => {
  const {vars,run,scope,advise,commit} = fixture(t);
  Object.assign(vars,{phase:'whole',lap:'4',directive:'repair-3.json'});
  scope();
  assert.equal(run('architectureGate'),'CONSULT');
  assert.equal(vars.architecture_reason,'repair');
  advise({head:'old'});
  assert.equal(run('collectArchitecture'),'CORRECT');
  advise();
  commit();
  run('collectArchitecture',/Architecture input changed/);
});

test('an external dispute can consult on a binding adjustment without a new build', t => {
  const {vars,run,put,advise,load} = fixture(t);
  const issue = {id:'race',outcome:'Two writers',evidence:'log',directive:'Move validation'};
  Object.assign(vars,{phase:'whole',lap:'2',opinion_lap:'2',directive:'repair-1.json',check_key:'final-1-45',
    architecture_key:'round-1',architecture_file:'prior.md'});
  put('review-ledger.json',{issues:[{...issue,status:'open'}],reviews:[
    {lap:2,repair:{issues:[issue]},result:['OPINION',{dispute_ids:'race'}]},
  ]});
  put(vars.directive,{issues:[issue]});
  put('opinion-2.md','The harness bypassed claim()');
  put('verdict-2-final.json',{plan_check:'adjust',proposal:'Move validation'});
  assert.equal(run('route'),'CONSULT');
  assert.equal(vars.architecture_key,'round-2');
  advise();
  assert.equal(run('collectArchitecture'),'BINDING');
  put('verdict-2-final.json',{...verdict,issues:[{...issue,status:'rejected'}],architecture:response});
  assert.equal(run('route'),'ACCEPT');
  assert.equal(load('review-ledger.json').reviews.at(-1).final,true);
});

test('correcting a disposition preserves the second opinion and the binding reviewer has the final say', t => {
  const {vars,run,put,load,scope,advise} = fixture(t);
  const open = {id:'race',status:'open',outcome:'Two writers',evidence:'trace.log',directive:'Use claim()'};
  const pending = {decision:'rework',plan_check:'keep',issues:[open]};
  scope();
  assert.equal(run('architectureGate'),'SKIP');
  put('verdict-1.json',pending);
  assert.equal(run('route'),'REWORK');
  run('lap');
  scope();
  assert.equal(run('architectureGate'),'CONSULT');
  advise();
  run('collectArchitecture');
  put('verdict-2.json',pending);
  assert.equal(run('route'),'REVIEW');
  assert.equal(vars.architecture_retry,'verdict-2.json');
  put('verdict-2.json',{...pending,architecture:{...response,decision:'adapt'}});
  assert.equal(run('route'),'OPINION');
  assert.equal(vars.dispute_ids,open.id);
  put('opinion-2.md','The harness bypassed claim()');
  assert.equal(run('opinionReady'),'FINAL');
  assert.equal(vars.architecture_error,'');
  assert.notEqual(vars.architecture_retry,'verdict-2-final.json');
  put('verdict-2-final.json',{...verdict,issues:[{...open,status:'rejected'}],architecture:response});
  assert.equal(run('route'),'ACCEPT');
  assert.deepEqual(load('review-ledger.json').reviews.map(r => r.result[0]),['REWORK','OPINION','ACCEPT']);
});

test('a binding verdict cannot keep a moved external repair checkout', t => {
  const {vars,run,put,commit} = fixture(t);
  Object.assign(vars,{phase:'whole',lap:'2',opinion_lap:'2',directive:'repair-1.json',check_key:'final-1-12'});
  put('verdict-2-final.json',verdict);
  commit();
  run('route',/Checkout changed since the repair/);
});
