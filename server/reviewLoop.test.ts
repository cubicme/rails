import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { WorkflowInput } from '../shared/api';
import { createEngine } from './engine';
import { createFsm } from './fsm';
import { createScriptRunner } from './harness';
import { createStore } from './store';
import { FakeBrokerClient, FakeHarnessAdapters, FakeWorkload } from './testing/fakes';
import { createLegacyWorkload } from './workload/legacy';

const modulePath = '../workflows/review-loop/build.mjs';
const prUrl = 'https://gitlab.com/cubicme/rails/-/merge_requests/17';
const prBody = '## Why\nKeep work.\n## What changed\nWait for the work.\n## Verification\nTested recovery.';

// Only the provider lookup sees a hosted URL. Every fetch and push uses the bare fixture.
async function gitFixture(root: string, mode: string) {
  const repo = join(root, 'project');
  const origin = join(root, 'origin.git');
  const calls = join(root, 'calls.jsonl');
  const pushes = join(root, 'pushes.log');
  const branch = mode === 'feature' ? 'loop/feature' : 'topic';
  const env = {
    HOME: root, PATH: root + ':' + process.env.PATH, REAL_PATH: process.env.PATH,
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: 'file',
    ORIGIN: origin, CALLS: calls, PUSHES: pushes, BRANCH: branch, MODE: mode, PR_URL: prUrl,
  };
  await writeFile(calls, '');
  await writeFile(join(root, 'git'), `#!/bin/sh
if [ "$1" = push ]; then echo "$@" >> "$PUSHES"; fi
if [ "$1" = remote ] && [ "$2" = get-url ]; then
  echo git@gitlab.com:cubicme/rails.git
else
  PATH="$REAL_PATH" exec git "$@"
fi
`, { mode: 0o755 });
  await writeFile(join(root, 'glab'), String.raw`#!/usr/bin/env node
const { execFileSync } = require('node:child_process');
const { appendFileSync, readFileSync } = require('node:fs');
const { ORIGIN, CALLS, MODE, BRANCH, PR_URL } = process.env;
const [api, flag, host, verb, method, path, input, stdin] = process.argv.slice(2);
if (api !== 'api' || flag !== '--hostname' || host !== 'gitlab.com' || verb !== '--method') process.exit(1);
const body = input === '--input' && stdin === '-' ? JSON.parse(readFileSync(0, 'utf8')) : null;
const created = MODE === 'fixes' || readFileSync(CALLS, 'utf8').includes('"method":"POST"');
appendFileSync(CALLS, JSON.stringify({ method, path, body }) + '\n');
const resource = path.split('?')[0];
const mrs = '/projects/cubicme%2Frails/merge_requests';
function mr() {
  const sha = execFileSync('git', ['--git-dir', ORIGIN, 'rev-parse', 'refs/heads/' + BRANCH], {encoding: 'utf8'}).trim();
  return { iid: 17, web_url: PR_URL, state: 'opened', draft: false, source_project_id: 1, target_project_id: 1,
    source_branch: BRANCH, target_branch: 'trunk', sha };
}
if (resource === mrs && method === 'GET') console.log(JSON.stringify(created ? [mr()] : []));
else if (resource === mrs && method === 'POST' && !created) console.log(JSON.stringify(mr()));
else if (resource === mrs + '/17' && method === 'GET' && created) console.log(JSON.stringify(mr()));
else if (resource === mrs + '/17/notes' && created) console.log(JSON.stringify(method === 'GET' ? [] : body));
else process.exit(1);
`, { mode: 0o755 });
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-c','user.name=Test','-c','user.email=test@example.org', ...args], { cwd, env, encoding: 'utf8' }).trim();
  git(root, 'init', '-q', '--bare', '-b', 'trunk', origin);
  git(root, 'init', '-q', '-b', 'local-only', repo);
  git(repo, 'remote', 'add', 'origin', origin);
  git(repo, 'commit', '-qm', 'base', '--allow-empty');
  const base = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'push', '-q', 'origin', 'HEAD:refs/heads/trunk');
  git(repo, 'commit', '-qm', 'existing MR', '--allow-empty');
  const topic = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'push', '-q', 'origin', 'HEAD:refs/heads/topic');
  git(repo, 'commit', '-qm', 'unrelated local work', '--allow-empty');
  const source = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'update-ref', 'refs/remotes/origin/trunk', source);
  await writeFile(pushes, '');
  return { repo, git, origin, base, topic, source, branch, calls, pushes, env };
}

for (const scenario of ['feature', 'fixes', 'review', 'contested zero fixes']) {
  const zeroFixes = scenario === 'contested zero fixes';
  const mode = zeroFixes ? 'fixes' : scenario;
  test('review loop in Rails with real script steps and scripted agent responses — ' + scenario, async t => {
    const { build } = await import(modulePath) as {build: () => WorkflowInput};
    const root = await mkdtemp(join(tmpdir(), 'rails-loop-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const { repo, git, origin, base, topic, source, branch, calls, pushes, env } = await gitFixture(root, mode);
    const remoteHeads = () => git(origin, 'show-ref', '--heads');
    const before = remoteHeads();
    const store = createStore(join(root, 'data'));
    const workload = new FakeWorkload();
    const broker = new FakeBrokerClient();
    const dates = { createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
    const workflow = { ...build(), ...dates, id: 'review-loop', version: 1 };
    workflow.variables!.find(v => v.name === 'reviewer')!.default = 'gpt-6-astra';
    await store.workflows.put(workflow);
    await store.contexts.put({ ...dates, id: 'project', name: 'Local', cwd: repo, text: '' });
    const engine = createEngine({
      store, broker, workload, terminalSocket: 'rails-test', legacy: createLegacyWorkload(),
      harnesses: new FakeHarnessAdapters(), scripts: createScriptRunner(), fsm: createFsm(),
      config: { port: 0, tickMs: 1, maxStepsPerRun: 120, maxParallel: 2, quotaAskAfterMs: 600_000, broker: { url: 'fake' } },
    });
    // Override one of the two Opus defaults at a time to catch coupled model bindings.
    const override = mode === 'feature' ? 'architect' : 'builder';
    const { id } = await engine.start({
      workflowId: workflow.id, contextId: 'project', request: 'Test', variables: { mode, [override]: 'gpt-6-luna' },
    });
    const a = store.artifactsDir(id);
    const put = (file: string, value = 'evidence') => writeFile(join(a, file), value);
    const agents: string[] = [];
    const repair = {id:'lost-work', outcome:'work is lost', evidence:'repro', directive:'keep prior work'};
    const ownerQuestion = {
      kind: 'requirement',
      question: 'May a workload transfer ownership before it exits?',
      reason: 'The original requirement does not specify whether a handoff counts as completion.',
    };
    const ownerDecision = 'A workload must wait for the work it starts. Keep recovery conservative after a crash.';
    let consumed = 0;
    let verificationAttempts = 0;
    const implementationLaps: number[] = [];
    for (let tick = 0; tick < 100; tick++) {
      await engine.tick();
      const run = (await store.runs.get(id))!;
      assert.notEqual(run.status, 'failed', run.error);
      if (run.status === 'done') break;
      if (run.status === 'waiting') {
        assert.equal(run.requests.length, 1);
        const request = run.requests[0];
        if (mode === 'fixes') {
          assert.equal(run.history[request.stepIndex].stepId, 'route');
          assert.equal(run.history[request.stepIndex].exitCode, 0);
          assert.equal(request.status, 'open');
          assert.equal(request.to, 'user');
          assert.equal(request.title, ownerQuestion.question);
          assert.ok(request.document && run.current.artifacts.some(a => a.name === request.document));
          const decision = await readFile(join(a, request.document), 'utf8');
          assert.ok(decision.includes(ownerQuestion.question));
          assert.ok(decision.includes(ownerQuestion.reason));
          assert.match(decision, /lost-work/);
          assert.match(decision, /work is lost/);
          assert.deepEqual(implementationLaps, [1, 2, 3]);
          await engine.tick();
          assert.equal(workload.steps.length, consumed);
          await engine.answer(request.id, { text: ownerDecision });
          continue;
        }
        assert.equal(mode, 'feature');
        assert.equal(run.history[request.stepIndex].stepId, 'inconclusive');
        assert.equal(verificationAttempts, 2);
        assert.deepEqual(implementationLaps, [1]);
        await engine.answer(request.id, { text:'The fixture is available again.' });
        continue;
      }
      while (consumed < workload.steps.length) {
        const step = workload.steps[consumed++];
        const record = run.history[step.stepIndex];
        const key = record.stepId;
        const vars = record.context.vars;
        const lap = Number(vars.lap);
        if (mode === 'fixes' && lap >= 4) assert.equal(vars.owner_round, '3', key);
        if (record.kind === 'script') {
          const result = spawnSync('bash', ['-o','pipefail','-c',step.command], {
            env: { ...step.env, ...env }, cwd: step.cwd, encoding: 'utf8',
          });
          assert.equal(result.status, 0, key + '\n' + result.stdout + result.stderr);
        } else {
          agents.push(key);
          if (key === 'frame' || key === 'plan') {
            assert.equal(record.runner?.model, override === 'architect' ? 'gpt-6-luna' : 'opus', key);
          }
          if (key === 'implement' || key === 'clean') {
            assert.equal(record.runner?.model, override === 'builder' ? 'gpt-6-luna' : 'opus', key);
          }
          if (key === 'behaviorSeat') assert.equal(record.runner?.model, 'fable', key);
          if (key === 'designSeat' || key === 'final') assert.equal(record.runner?.model, 'gpt-6-astra', key);
          if (mode === 'fixes' && lap === 4 && (key === 'implement' || key === 'review')) {
            const ledger = JSON.parse(await readFile(join(a, 'review-ledger.json'), 'utf8'));
            const { owner } = ledger.reviews.at(-1);
            assert.equal(owner.requestId, run.requests[0].id);
            assert.deepEqual(owner.ids, ['lost-work']);
            assert.equal(owner.text, ownerDecision);
            assert.equal(ledger.issues[0].status, 'open');
            const prompt = JSON.stringify(record.prompt);
            assert.match(prompt, /review-ledger\.json/);
            assert.match(prompt, /owner_round/);
            assert.equal(vars.owner_guidance, ownerDecision);
            assert.ok(prompt.includes(ownerDecision));
          }
          let message = 'done';
          switch (key) {
            case 'frame':
              await put('goal.md');
              if (mode === 'feature') await put('requirements.json', JSON.stringify([{id:'A1',expected:'recover'}]));
              if (mode === 'fixes') {
                await put('findings.md', 'F1 blocking: recovery loses work');
                await put('findings.json', JSON.stringify([{id:'F1', severity:'blocking'}]));
              }
              message = 'VARS: ' + JSON.stringify(mode === 'feature' ? { branch }
                : mode === 'fixes' ? { branch, base_branch: 'trunk', pr_url: prUrl, source_ref: topic }
                : { source_ref: source, target_ref: base });
              break;
            case 'plan':
              await put('design.md');
              if (!zeroFixes) {
                await put('brief.md');
                await put('unit-1.md');
              }
              if (mode === 'fixes') {
                await put('triage.json', JSON.stringify([{id:'F1', status:zeroFixes ? 'disproved' : 'active', evidence:'repro'}]));
              }
              await put('plan.json', JSON.stringify({
                units:zeroFixes ? 0 : 1, pending_ends:zeroFixes ? '' : '1',
                // Dismissing a blocker must trigger review even if the planner marked the work uncontested.
                contested:mode === 'fixes' && !zeroFixes,
                criteria:mode === 'feature' ? [{id:'A1',unit:1}, {id:'C1',unit:1,caller:'job retry',expected:'recovers'}] : [],
                ...(mode === 'fixes' && {finding_ids:zeroFixes ? [] : ['F1']}),
              }));
              break;
            case 'challenge': await put('challenge.md'); break;
            case 'settle':
              assert.equal(record.runner?.model, 'gpt-6-astra');
              if (zeroFixes) await put('design.md', 'The recovery test disproved F1.');
              break;
            case 'implement':
              implementationLaps.push(lap);
              if (lap === 1) assert.equal(git(step.cwd, 'rev-parse', 'HEAD'), mode === 'feature' ? base : topic);
              await writeFile(join(step.cwd, 'result.txt'), 'lap ' + lap);
              git(step.cwd, 'add', 'result.txt');
              git(step.cwd, 'commit', '-qm', 'lap ' + lap);
              await put('handoff-' + lap + '.md');
              break;
            case 'review':
            case 'final': {
              // Both cases need more work after a binding verdict. Only the fixes case has a product decision.
              const unresolved = mode === 'fixes' ? lap < 4 : key === 'final' || lap === 4;
              if (mode === 'fixes' && lap === 5) Object.assign(repair, {id:'new-problem', outcome:'another problem'});
              const issues = mode === 'fixes' || lap > 1 ? [{
                ...repair, status: unresolved ? 'open' : 'fixed',
                ...(mode === 'fixes' && lap === 3 && {owner_decision:ownerQuestion}),
              }] : [];
              const callers = mode === 'feature' && !unresolved
                ? [{id:'C1', disposition:'updated', evidence:'handoff-1.md'}] : [];
              await put('verdict-' + lap + (key === 'final' ? '-final' : '') + '.json',
                JSON.stringify({decision:unresolved ? 'rework':'accept', plan_check:'keep', issues, callers}));
              break;
            }
            case 'opinion':
              if (mode === 'feature') {
                assert.equal(lap, 3);
                assert.equal(vars.directive, 'repair-2.json');
                assert.deepEqual(implementationLaps, [1, 2]);
              }
              await put('opinion-' + lap + '.md');
              break;
            case 'designSeat':
            case 'behaviorSeat': {
              const seat = key === 'designSeat' ? '1' : '2';
              assert.equal(step.cwd, vars['wt_' + seat]);
              await put('seat-' + seat + '.md');
              await put('seat-' + seat + '-result.log');
              await put('seat-' + seat + '.json', JSON.stringify({probes:['seat-' + seat + '-result.log'], candidates:[]}));
              break;
            }
            case 'reconcile':
              if (mode === 'feature') {
                message = 'OUTCOME: CLEAR';
                break;
              }
              await put('repair-' + lap + '.json', JSON.stringify({issues:[{...repair, id:'new-problem',outcome:'another problem'}]}));
              message = 'OUTCOME: REPAIR';
              break;
            case 'clean': message = 'OUTCOME: CLEAN'; break;
            case 'verify':
              verificationAttempts++;
              if (mode === 'feature' && verificationAttempts <= 2) {
                await put('inconclusive-' + lap + '.md', 'Test fixture unavailable');
                message = 'OUTCOME: INCONCLUSIVE';
              } else if (mode === 'feature' && lap <= 2) {
                const issue = lap === 1 ? repair : {...repair, new_evidence:'Fresh probe lost work during a retry.'};
                await put('repair-' + lap + '.json', JSON.stringify({issues:[issue]}));
                message = 'OUTCOME: DEFECT';
              } else {
                const report = 'verify-' + lap + '.md';
                await put(report);
                const findings = mode === 'fixes' ? [{id:'F1', expected:'once', actual:'once', evidence:report}] : [];
                const criteria = mode === 'feature' ? [
                  {id:'A1',actual:'ok',evidence:report}, {id:'C1',actual:'ok',evidence:report,disposition:'updated'},
                ] : [];
                await put('verification-' + lap + '.json', JSON.stringify({head:vars.verify_sha,pass:true,evidence:[report],findings,criteria}));
                message = 'OUTCOME: PASS';
              }
              break;
            case 'report':
              assert.equal(zeroFixes ? topic : vars.verified_sha, git(step.cwd, 'rev-parse','HEAD'));
              assert.equal(remoteHeads(), before);
              assert.equal(vars.publish, mode);
              if (mode === 'feature') {
                await put('pr-title.txt', 'Wait for work');
                await put('pr-body.md', prBody);
              } else {
                const item = zeroFixes ? {status:'disproved'} : {status:'fixed',commit:vars.verified_sha};
                await put('dispositions.json', JSON.stringify([{id:'F1', evidence:'Recovery test', ...item}]));
              }
              break;
            case 'engineering':
              await put('engineering.json', JSON.stringify({head:vars.panel_head, summary:'coverage checked', decisions:[]}));
              break;
          }
          await writeFile(join(step.stepDir, 'last.md'), message);
        }
        workload.finish(step, 0);
      }
    }
    const saved = (await store.runs.get(id))!;
    assert.equal(saved.status, 'done', JSON.stringify(agents));
    assert.equal(git(repo, 'rev-parse','HEAD'), source);
    const api = (await readFile(calls, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line));
    const writes = api.filter(call => call.method !== 'GET');
    const pushCalls = (await readFile(pushes, 'utf8')).split('\n').filter(Boolean);
    assert.equal(pushCalls.length, mode === 'review' || zeroFixes ? 0 : 1);
    if (mode === 'review') {
      assert.deepEqual(agents, ['frame','designSeat','behaviorSeat','engineering']);
      assert.match(await readFile(join(a,'engineering.md'), 'utf8'), /coverage checked/);
      assert.equal(remoteHeads(), before);
      assert.deepEqual(api, []);
    } else {
      assert.equal(agents.at(-1), 'report');
      assert.equal(saved.history.at(-1)?.stepId, 'deliver');
      assert.equal(saved.current.vars.pr_url, prUrl);
      assert.equal(saved.current.vars.delivery_status, mode === 'feature' ? 'published' : 'commented');
      const delivered = zeroFixes ? topic : saved.current.vars.verified_sha;
      assert.equal(saved.current.vars.delivered_sha, delivered);
      assert.equal(git(origin, 'rev-parse', 'refs/heads/' + branch), delivered);
      assert.equal(git(origin, 'rev-parse', 'refs/heads/trunk'), base);
      assert.equal(writes.length, 1);
      assert.equal(writes[0].method, 'POST');
    }
    if (mode === 'feature') {
      assert.deepEqual(writes[0].body, { title: 'Wait for work', description: prBody, source_branch: branch, target_branch: 'trunk' });
      assert.equal(verificationAttempts, 5);
      assert.deepEqual(implementationLaps, [1, 2, 4, 5]);
      assert.deepEqual(agents.slice(agents.indexOf('opinion') - 1, agents.indexOf('opinion') + 6),
        ['verify', 'opinion', 'final', 'implement', 'review', 'implement', 'review']);
      assert.equal(saved.requests.length, 1);
      assert.equal(saved.history[saved.requests[0].stepIndex].stepId, 'inconclusive');
    }
    if (mode === 'fixes') {
      assert.match(writes[0].path, /\/merge_requests\/17\/notes$/);
      const dispositions = (await readFile(join(a,'dispositions.md'), 'utf8')).trim();
      const disposition = zeroFixes ? 'disproved | -' : 'fixed | ' + saved.current.vars.verified_sha;
      assert.ok(dispositions.includes('| F1 | blocking | ' + disposition + ' | Recovery test |'));
      assert.ok(writes[0].body.body.includes(dispositions));
      assert.ok(writes[0].body.body.includes(id));
      if (zeroFixes) {
        assert.deepEqual(agents, ['frame', 'plan', 'challenge', 'settle', 'report']);
        assert.equal(saved.history.find(s => s.stepId === 'settled')?.report?.outcome, 'NONE');
        assert.equal(verificationAttempts, 0);
        assert.deepEqual(implementationLaps, []);
        assert.equal(remoteHeads(), before);
        return;
      }
      assert.deepEqual(implementationLaps, [1, 2, 3, 4, 5]);
      assert.equal(saved.requests.length, 1);
      assert.equal(saved.requests[0].status, 'answered');
      const continuation = saved.history[saved.requests[0].stepIndex + 1];
      assert.equal(continuation.stepId, 'route');
      assert.equal(continuation.report?.outcome, 'REWORK');
      assert.equal(agents.filter(x => x === 'opinion').length, 1);
      assert.equal(agents.filter(x => x === 'designSeat').length, 1);
      assert.ok(agents.indexOf('final') < agents.indexOf('reconcile'));
      assert.ok(agents.indexOf('reconcile') < agents.indexOf('clean'));
      const ledger = JSON.parse(await readFile(join(a,'review-ledger.json'), 'utf8'));
      assert.equal(ledger.issues[0].status, 'fixed');
    }
  });
}
