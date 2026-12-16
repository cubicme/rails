import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import test from 'node:test';

const source = readFileSync(new URL('./review.mjs', import.meta.url), 'utf8');
const digest = data => createHash('sha256').update(data).digest('hex');
const pr = 'https://gitlab.com/team/example/-/merge_requests/1';
const claim = 'A retry starts another worker';
const rejected = {id:'F1', claim, status:'rejected', evidence:'The worker holds the lock', candidates:[]};
const blocker = {...rejected, status:'accepted', severity:'blocking', origin:'introduced', candidates:['D1','B1'],
  impact:'Two writers overwrite the same file', evidence:'Two PIDs after retry', remedy:'Hold the lock before checking',
  source:{path:'new file', side:'head', line:3}};

function project(t) {
  const dir = mkdtempSync(join(tmpdir(), 'review-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const repo = join(dir, 'repo');
  mkdirSync(repo);
  const git = (...args) => execFileSync('git', ['-c','user.email=test@example.org','-c','user.name=test',...args],
    {cwd:repo,encoding:'utf8'}).trim();
  git('init','-q');
  writeFileSync(join(repo,'old file'), 'first\nsecond\nold\nfourth\nfifth\n');
  git('add','.');
  git('commit','-qm','initial');
  const base = git('rev-parse','HEAD');
  git('mv','old file','new file');
  writeFileSync(join(repo,'new file'), 'first\nsecond\nnew\nfourth\nfifth\n');
  git('commit','-qam','change');
  const head = git('rev-parse','HEAD');
  const sibling = git('commit-tree', git('rev-parse','HEAD^{tree}'), '-p', base, '-m', 'other branch');
  return (pr_url = pr) => {
    const id = randomUUID();
    const runDir = join(dir, id);
    const a = join(runDir, 'artifacts');
    mkdirSync(a, {recursive:true});
    const seed = {id, contextId:'project', workflow:{id:'loop',version:6}};
    const delivery = {mode:'review',pr_url,source_sha:head,target_sha:base};
    const vars = {...delivery, merge_base:base, panel_head:head};
    const write = (file,val) => writeFileSync(join(a,file),typeof val === 'string' ? val : JSON.stringify(val));
    const text = (file, root=a) => readFileSync(join(root,file),'utf8');
    const read = (file,root) => JSON.parse(text(file,root));
    const context = {env:{WF_RUN_ID:id}, a, runDir, v:k => vars[k] ?? '', write, text, read, git, digest,
      cleanHead:() => git('rev-parse','HEAD'), join, dirname, readdirSync, existsSync};
    const api = new Function(...Object.keys(context), source + '\nreturn {reviewInputs,reviewCandidates,reviewVerdict}')(...Object.values(context));
    const setup = () => Object.assign(vars,api.reviewInputs(seed,repo,delivery));
    const collect = () => { vars.candidate_digest = api.reviewCandidates().digest; };
    function verdict(decisions) {
      write('engineering.json', {head, summary:'Checked both workers', decisions});
      return api.reviewVerdict();
    }
    function archive(updatedAt, changes = {}) {
      write('delivery.json', delivery);
      write('review.json',{schema:1, head:delivery.source_sha, base, verdict:'Review notes', summary:'Investigated', decisions:[rejected]});
      const step = (stepId,vars) => ({stepId,status:'succeeded',report:{vars}});
      write('../run.json',{...seed,status:'done',updatedAt,history:[
        step('prepare',{repo,...delivery,merge_base:base,delivery_digest:digest(text('delivery.json'))}),
        step('verdict',{review_digest:digest(text('review.json'))}),
      ],...changes});
    }
    for (const [n,key] of [[1,'D1'],[2,'B1']]) {
      write('seat-' + n + '.md',claim);
      write('seat-' + n + '.json',{probes:[],candidates:[{id:key,claim}]});
    }
    return {vars, id, base, head, sibling, seed, delivery, setup, collect, verdict, archive, read, text, write};
  };
}

test('only introduced or amplified blockers on changed lines survive, including renamed files and deleted lines', t => {
  const f = project(t)();
  f.setup();
  f.collect();
  for (const patch of [
    {origin:'pre-existing'}, {source:undefined}, {source:{...blocker.source,line:1}},
    {source:{...blocker.source,path:'old file'}}, {source:{...blocker.source,path:'*'}},
  ]) assert.throws(() => f.verdict([{...blocker,...patch}]), /changed line/);
  assert.throws(() => f.verdict([{...blocker,evidence:' '}]), /evidence/);
  assert.throws(() => f.verdict([{...blocker,impact:''}]), /impact/);
  assert.equal(f.verdict([{...blocker,source:{side:'base',path:'old file',line:3}}]).verdict, 'Changes requested');
  assert.equal(f.verdict([blocker]).review_digest, digest(f.text('review.json')));
  assert.match(f.text('engineering.md'), /^# Changes requested[\s\S]+new file:3/);
  assert.equal(f.verdict([{...blocker,severity:'important'}]).verdict, 'Review notes');
  assert.equal(f.verdict([{...rejected,candidates:['D1','B1'],status:'unresolved'}]).verdict, 'Needs evidence');
  assert.equal(f.verdict([{...rejected,candidates:['D1','B1']}]).verdict, 'No actionable findings');
});

test('both seat records are pinned and each candidate needs exactly one decision', t => {
  const f = project(t)();
  f.setup();
  f.collect();
  assert.throws(() => f.verdict([{...blocker,candidates:['D1']}]), /Missing candidate.*B1/);
  assert.throws(() => f.verdict([{...blocker,candidates:['D1','D1']}]), /each candidate once/);
  f.write('seat-1.md','changed');
  assert.throws(() => f.verdict([blocker]), /inputs changed/);
  f.write('seat-1.json',f.text('seat-2.json'));
  assert.throws(f.collect, /unique candidate/);
});

test('a legacy report carries its limitations and closed decisions require fresh evidence to reopen', t => {
  const f = project(t)();
  f.write('prior.md','First review');
  f.write('prior.json',{decisions:[rejected]});
  f.setup();
  f.collect();
  assert.throws(() => f.verdict([{...blocker,id:'F2'}]), /Missing prior decision F1/);
  assert.throws(() => f.verdict([rejected,{...blocker,id:'F2',claim:' A  RETRY starts another worker '}]), /Keep prior ID F1/);
  assert.throws(() => f.verdict([blocker, rejected]), /unique ID/);
  assert.throws(() => f.verdict([blocker]), /requires new evidence/);
  assert.throws(() => f.verdict([{...blocker,new_evidence:rejected.evidence}]), /requires new evidence/);
  f.verdict([{...blocker,new_evidence:'Retry runs before the lock is acquired'}]);
  assert.match(f.text('engineering.md'), /no known revision/);
  f.write('prior.json',{decisions:[]});
  assert.throws(f.setup,/inputs changed/);
  assert.throws(() => f.verdict([blocker]), /inputs changed/);
});

test('only the latest successful matching ancestor is imported and a retry keeps the same prior review', t => {
  const make = project(t);
  make().archive('2026-01-01');
  const older = make();
  older.delivery.source_sha = older.base;
  older.archive('2026-01-02');
  make(pr + '0').archive('2026-01-03');
  make().archive('2026-01-04',{contextId:'other'});
  make().archive('2026-01-05',{status:'failed'});
  const other = make();
  other.delivery.source_sha = other.sibling;
  other.archive('2026-01-06');
  const corrupt = make(pr + '0');
  corrupt.archive('2026-01-07');
  corrupt.write('delivery.json','{');
  const f = make();
  f.seed.workflow.version = 7;
  assert.equal(f.setup().prior_run,older.id);
  assert.equal(f.vars.prior_head,f.base);
  assert.deepEqual(f.read('prior.json').decisions,[rejected]);
  make().archive('2026-01-07');
  assert.equal(f.setup().prior_run,older.id);
  const explicit = make();
  explicit.vars.prior_review = other.id;
  assert.throws(explicit.setup,/ancestor/);
});

test('local ranges use explicit history only and verify the saved verdict digest', t => {
  const make = project(t);
  const old = make('');
  old.seed.workflow.version = 1; // a fresh installation with the same review format
  old.archive('2026-01-01');
  assert.equal(make('').setup().prior_run,'');
  const explicit = make('');
  explicit.vars.prior_review = old.id;
  assert.equal(explicit.setup().prior_run,old.id);
  old.write('review.json',{head:old.head,base:old.base,decisions:[]});
  const next = make('');
  next.vars.prior_review = old.id;
  assert.throws(next.setup,/recorded verdict/);
});
