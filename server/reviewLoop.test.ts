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
import { FakeBrokerClient, FakeExecutor, FakeHarnessAdapters } from './testing/fakes';

const modulePath = '../workflows/review-loop/build.mjs';
const prUrl = 'https://gitlab.com/cubicme/rails/-/merge_requests/17';
const prBody = '## Why\nKeep work.\n## What changed\nWait for the work.\n## Verification\nTested recovery.';
const dispositions = '1 fixed, 0 deferred, 0 rejected\n\n| Finding | Disposition | Evidence |\n| --- | --- | --- |\n| F1 | Fixed | Recovery test |';

// Only the provider lookup sees a hosted URL. Every fetch and push uses the bare fixture.
async function gitFixture(root: string, mode: string) {
  const repo = join(root, 'project');
  const origin = join(root, 'origin.git');
  const calls = join(root, 'calls.jsonl');
  const branch = mode === 'feature' ? 'loop/feature' : 'topic';
  const env = {
    HOME: root, PATH: root + ':' + process.env.PATH, REAL_PATH: process.env.PATH,
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: 'file',
    ORIGIN: origin, CALLS: calls, BRANCH: branch, MODE: mode, PR_URL: prUrl,
  };
  await writeFile(calls, '');
  await writeFile(join(root, 'git'), `#!/bin/sh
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
  return { repo, git, origin, base, topic, source, branch, calls, env };
}

for (const mode of ['feature', 'fixes', 'review']) {
  test('review loop in Rails with real script steps and scripted agent responses — ' + mode, async t => {
    const { build } = await import(modulePath) as {build: () => WorkflowInput};
    const root = await mkdtemp(join(tmpdir(), 'rails-loop-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const { repo, git, origin, base, topic, source, branch, calls, env } = await gitFixture(root, mode);
    const remoteHeads = () => git(origin, 'show-ref', '--heads');
    const before = remoteHeads();
    const store = createStore(join(root, 'data'));
    const executor = new FakeExecutor();
    const broker = new FakeBrokerClient();
    const dates = { createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
    const workflow = { ...build(), ...dates, id: 'review-loop', version: 1 };
    workflow.variables!.find(v => v.name === 'reviewer')!.default = 'gpt-6-astra';
    await store.workflows.put(workflow);
    await store.contexts.put({ ...dates, id: 'project', name: 'Local', cwd: repo, text: '' });
    const engine = createEngine({
      store, broker, executor, harnesses: new FakeHarnessAdapters(), scripts: createScriptRunner(), fsm: createFsm(),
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
          assert.ok(request.document && run.current.artifacts.some(a => a.name === request.document));
          const decision = await readFile(join(a, request.document), 'utf8');
          assert.match(decision, /lost-work/);
          assert.match(decision, /work is lost/);
          assert.deepEqual(implementationLaps, [1, 2, 3]);
          await engine.tick();
          assert.equal(executor.steps.length, consumed);
          await engine.answer(request.id, { text: ownerDecision });
          continue;
        }
        assert.equal(mode, 'feature');
        assert.equal(verificationAttempts, 2);
        assert.deepEqual(implementationLaps, [1]);
        await engine.answer(request.id, { text:'The fixture is available again.' });
        continue;
      }
      while (consumed < executor.steps.length) {
        const step = executor.steps[consumed++];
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
              if (mode === 'fixes') await put('findings.md');
              message = 'VARS: ' + JSON.stringify(mode === 'feature' ? { branch }
                : mode === 'fixes' ? { branch, base_branch: 'trunk', pr_url: prUrl, source_ref: topic }
                : { source_ref: source, target_ref: base });
              break;
            case 'plan':
              await put('design.md');
              await put('brief.md');
              await put('unit-1.md');
              await put('plan.json', JSON.stringify({units:1, pending_ends:'1', contested:mode === 'fixes',
                ...(mode === 'fixes' && {finding_ids:['F1']})}));
              break;
            case 'challenge': await put('challenge.md'); break;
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
              const unresolved = mode === 'fixes' ? lap < 4 : key === 'final';
              if (mode === 'fixes' && lap === 5) Object.assign(repair, {id:'new-problem', outcome:'another problem'});
              const issues = mode === 'fixes' || lap > 1 ? [{...repair, status: unresolved ? 'open' : 'fixed'}] : [];
              await put('verdict-' + lap + (key === 'final' ? '-final' : '') + '.json',
                JSON.stringify({decision:unresolved ? 'rework':'accept', plan_check:'keep', issues}));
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
              await put('seat-' + seat + '.json', JSON.stringify({probes:['seat-' + seat + '-result.log']}));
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
                await put('repair-' + lap + '.json', JSON.stringify({issues:[repair]}));
                message = 'OUTCOME: DEFECT';
              } else {
                const report = 'verify-' + lap + '.md';
                await put(report);
                const findings = mode === 'fixes' ? [{id:'F1', expected:'once', actual:'once', evidence:report}] : [];
                await put('verification-' + lap + '.json', JSON.stringify({head:vars.verify_sha,pass:true,evidence:[report],findings}));
                message = 'OUTCOME: PASS';
              }
              break;
            case 'report':
              assert.equal(vars.verified_sha, git(step.cwd, 'rev-parse','HEAD'));
              assert.equal(remoteHeads(), before);
              assert.equal(vars.publish, mode);
              if (mode === 'feature') {
                await put('pr-title.txt', 'Wait for work');
                await put('pr-body.md', prBody);
              } else await put('dispositions.md', dispositions);
              break;
            case 'engineering': await put('engineering.md'); break;
          }
          await writeFile(join(step.stepDir, 'last.md'), message);
        }
        await executor.finish(step.stepDir, 0);
      }
    }
    const saved = (await store.runs.get(id))!;
    assert.equal(saved.status, 'done', JSON.stringify(agents));
    assert.equal(git(repo, 'rev-parse','HEAD'), source);
    const api = (await readFile(calls, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line));
    const writes = api.filter(call => call.method !== 'GET');
    if (mode === 'review') {
      assert.deepEqual(agents, ['frame','designSeat','behaviorSeat','engineering']);
      assert.equal(remoteHeads(), before);
      assert.deepEqual(api, []);
    } else {
      assert.equal(agents.at(-1), 'report');
      assert.equal(saved.history.at(-1)?.stepId, 'deliver');
      assert.equal(saved.current.vars.pr_url, prUrl);
      assert.equal(saved.current.vars.delivery_status, mode === 'feature' ? 'published' : 'commented');
      assert.equal(saved.current.vars.delivered_sha, saved.current.vars.verified_sha);
      assert.equal(git(origin, 'rev-parse', 'refs/heads/' + branch), saved.current.vars.verified_sha);
      assert.equal(git(origin, 'rev-parse', 'refs/heads/trunk'), base);
      assert.equal(writes.length, 1);
      assert.equal(writes[0].method, 'POST');
    }
    if (mode === 'feature') {
      assert.deepEqual(writes[0].body, { title: 'Wait for work', description: prBody, source_branch: branch, target_branch: 'trunk' });
      assert.equal(verificationAttempts, 5);
      assert.deepEqual(implementationLaps, [1, 2, 4]);
      assert.deepEqual(agents.slice(agents.indexOf('opinion') - 1, agents.indexOf('opinion') + 3),
        ['verify', 'opinion', 'final', 'implement']);
      assert.equal(saved.requests.length, 1);
    }
    if (mode === 'fixes') {
      assert.match(writes[0].path, /\/merge_requests\/17\/notes$/);
      assert.ok(writes[0].body.body.includes(dispositions));
      assert.ok(writes[0].body.body.includes(id));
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
