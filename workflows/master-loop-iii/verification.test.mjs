import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { build } from './build.mjs';
import { source } from './scripts.mjs';

const workflow = build();
const step = id => workflow.steps.find(s => s.id === id);
test('Comment Sicko keeps the original pstack agent and corrects only its own private report', () => {
  const original = source('pstack/comment-sicko.md');
  assert.equal(createHash('sha256').update(original).digest('hex'),
    '0fb37221ab2a9159714d38f1528898e82b9758b5750f244bbe2e575bb593a1de');
  assert.ok(step('comments').dispatch.startsWith(original));
  assert.match(step('comments').dispatch,/batch_base\.\.check_head/);
  assert.deepEqual(step('comments').bindings,{model:'reviewer',cwd:'work_comments'});
  assert.equal(step('comments').ask,false);
  assert.equal(step('correct-comments').dispatch, step('comments').dispatch);
  assert.deepEqual(step('correct-comments').bindings, step('comments').bindings);
  const edges = workflow.edges.filter(e => e.from === 'correct-comments' || e.to === 'correct-comments');
  assert.deepEqual(edges.map(e => [e.from,e.to,e.rule.label]), [
    ['gather','correct-comments','CORRECT_COMMENTS'], ['correct-comments','gather',undefined],
  ]);
  for (const id of ['review','final']) assert.match(step(id).dispatch,/results\.comments/);
});

test('issue writers preserve the same IDs that the controller accepts', () => {
  for (const id of ['implement','review','final','reconcile','clean','verify']) {
    assert.doesNotMatch(step(id).dispatch, /kebab-case/i);
    assert.match(step(id).dispatch, /Preserve each existing issue ID exactly/);
  }
});

test('native decisions stay with the agents and no retry script handles a human reply', () => {
  for (const id of ['verify','final','review','clean','reconcile']) assert.notEqual(step(id).ask,false);
  const routes = id => Object.fromEntries(workflow.edges.filter(e => e.from === id).map(e => [e.rule.label,e.to]));
  assert.deepEqual(routes('review'), {CONSULT:'revisionArchitect',DECIDED:'route'});
  assert.deepEqual(routes('verify'), {DEFECT:'rework',RECHECK:'finalScope',READY:'checked'});
  assert.equal(step('inconclusive'), undefined);
  for (const s of workflow.steps) {
    assert.doesNotMatch(s.script, /WF_REQUEST_JSON|function consider\(|function issueKey\(/);
    assert.doesNotMatch(s.dispatch, /owner_guidance|reviews\[\]\.owner/);
  }
});

test('only a blocked criterion with a real answer on this commit can remain unverified', t => {
  const dir = mkdtempSync(join(tmpdir(),'master-iii-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const cwd = join(dir,'repo'), artifacts = join(dir,'artifacts');
  mkdirSync(cwd);
  mkdirSync(artifacts);
  const git = (...args) => execFileSync('git',args,{cwd, encoding:'utf8'}).trim();
  git('init','-q');
  git('-c','user.name=Test','-c','user.email=test@example.org','commit','--allow-empty','-qm','fixture');
  const head = git('rev-parse','HEAD');
  const save = (name,data) => {
    const raw = JSON.stringify(data);
    writeFileSync(join(artifacts,name),raw);
    return createHash('sha256').update(raw).digest('hex');
  };
  const key = 'final-1-33', evidence = 'result.log', summary = 'verify-1.md';
  const coverage = save('coverage-0.json',[{id:'A7',unit:1,expected:'Store accepts build'}]);
  const observation = {id:'A7',status:'blocked',evidence,digest:save(evidence,'needs upload')};
  const project = {id:'project',status:'pass'};
  const results = {integration:{observations:[{id:'journey',status:'pass'},observation]},suite:{observations:[project]}};
  const record = {key,head,coverage,files:{[evidence]:observation.digest},checks:[{id:'A7',observation}],results};
  const row = {id:'A7',actual:'needs upload',evidence,handoff:{step:0,when:'after upload'}};
  save(summary,'A7 pending with the release owner');
  const vars = {verify_sha:head,check_key:key};
  const answer = {runId:'local',stepIndex:0,to:'user',status:'answered',answer:{by:'user',text:'leave this to me'}};
  const run = {id:'local',history:[{stepId:'verify',context:{vars}}],requests:[answer]};
  function check(error) {
    save('../run.json',run);
    save('verification-1.json',{head,ready:true,evidence:[summary],criteria:[row]});
    const result = spawnSync('bash',['-c',step('checked').script],{cwd,encoding:'utf8',env:{
      PATH:process.env.PATH,WF_RUN_ID:run.id,WF_ARTIFACTS_DIR:artifacts,WF_VAR_LAP:'1',
      WF_VAR_CHECK_HEAD:head,WF_VAR_VERIFY_SHA:head,WF_VAR_CHECK_KEY:key,
      WF_VAR_EVIDENCE_FILE:'entry.json',WF_VAR_EVIDENCE_DIGEST:save('entry.json',record),
      WF_VAR_COVERAGE_FILE:'coverage-0.json',WF_VAR_COVERAGE_DIGEST:coverage,
    }});
    if (error) {
      assert.notEqual(result.status,0);
      assert.match(result.stderr,error);
    } else {
      assert.equal(result.status,0,result.stderr);
      return JSON.parse(result.stdout.match(/^VARS: (.*)$/m)[1]);
    }
  }
  const approved = check();
  assert.equal(approved.pending_verification,'["A7"]');
  assert.match(approved.verification_note,/Unverified.*owner.*A7.*after upload/);
  vars.check_key = 'final-1-20';
  check(/Missing owner decision/);
  vars.check_key = key;
  answer.status = 'pending';
  check(/Missing owner decision/);
  answer.status = 'answered';
  observation.status = 'fail';
  check(/Only a blocked criterion/);
  observation.status = 'blocked';
  project.status = 'blocked';
  check(/Cannot advance with blocked result for project/);
  project.status = 'pass';
  delete row.handoff;
  check(/Unverified criterion/);
  observation.status = 'pass';
  assert.equal(check().pending_verification,'[]');
  save(evidence,'silently replaced');
  check(/changed evidence/);
});
