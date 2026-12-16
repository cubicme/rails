import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { WorkflowInput } from '../shared/api';
import { createEngine } from './engine';
import { createFsm } from './fsm';
import { createScriptRunner } from './harness';
import { createStore } from './store';
import { FakeBrokerClient, FakeExecutor, FakeHarnessAdapters } from './testing/fakes';

const modulePath = '../workflows/master-loop/build.mjs';
const assignments: Record<string, string[]> = {
  inspect: ['review'], focused: ['A1'],
  integration: ['A1', 'journey'], suite: ['project'], mutation: ['A1'],
};

for (const moved of [false, true]) {
  test('master loop joins isolated checks and ' + (moved ? 'blocks delivery after HEAD moves' : 'delivers the pinned commit locally'), async t => {
    const { build } = await import(modulePath) as { build: () => WorkflowInput };
    const root = await mkdtemp(join(tmpdir(), 'rails-master-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const repo = join(root, 'project');
    const env = {
      HOME: root, PATH: process.env.PATH, GIT_ALLOW_PROTOCOL: 'file',
      GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    };
    const git = (cwd: string, ...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.org', ...args], { cwd, env, encoding: 'utf8' }).trim();
    git(root, 'init', '-q', '-b', 'main', repo);
    git(repo, 'commit', '-qm', 'base', '--allow-empty');
    const base = git(repo, 'rev-parse', 'HEAD');
    const store = createStore(join(root, 'data'));
    const executor = new FakeExecutor();
    const dates = { createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
    const workflow = { ...build(), ...dates, id: 'master-loop', version: 1 };
    for (const role of ['reviewer', 'analyst', 'tester']) {
      workflow.variables!.find(v => v.name === role)!.default = 'gpt-6-astra';
    }
    await store.workflows.put(workflow);
    await store.contexts.put({ ...dates, id: 'project', name: 'Local', cwd: repo, text: '' });
    const engine = createEngine({
      store, executor, broker: new FakeBrokerClient(), harnesses: new FakeHarnessAdapters(),
      scripts: createScriptRunner(), fsm: createFsm(),
      config: { port: 0, tickMs: 1, maxStepsPerRun: 80, maxParallel: 3, quotaAskAfterMs: 600_000, broker: { url: 'fake' } },
    });
    const { id } = await engine.start({
      workflowId: workflow.id, contextId: 'project', request: 'Write result.txt',
      variables: { mode: 'feature', delivery: 'local', interrogate: 'never' },
    });
    const artifacts = store.artifactsDir(id);
    const put = (name: string, value: unknown = 'evidence') =>
      writeFile(join(artifacts, name), typeof value === 'string' ? value : JSON.stringify(value));
    let head = '';
    let checkout = '';
    const groups: string[][] = [];
    for (let tick = 0; tick < 80; tick++) {
      await engine.tick();
      const run = (await store.runs.get(id))!;
      if (run.status === 'done' || run.status === 'failed') break;
      // Let the mutation gate run first, then finish one sibling per tick in reverse launch order.
      const active = run.history.filter(s => s.status === 'running');
      const record = active.find(s => s.kind === 'script') ?? active.at(-1);
      assert.ok(record, 'No work running: ' + run.status);
      const step = executor.launched(id, record.index)!;
      const key = record.stepId;
      const vars = record.context.vars;
      if (record.kind === 'script') {
        const result = spawnSync('bash', ['-o', 'pipefail', '-c', step.command], {
          env: { ...step.env, ...env }, cwd: step.cwd, encoding: 'utf8',
        });
        if (moved && key === 'checked') assert.equal(result.status, 1);
        else assert.equal(result.status, 0, key + '\n' + result.stdout + result.stderr);
        await executor.finish(step.stepDir, result.status!);
        continue;
      }
      let message = 'done';
      if (Object.hasOwn(assignments, key)) {
        const group = groups.at(-1)!;
        if (!group.length) {
          const roles = active.map(s => s.stepId);
          assert.equal(roles.length, groups.length === 1 ? 2 : 3);
          assert.equal(new Set(roles.map(role => vars['work_' + role])).size, roles.length);
        }
        for (const sibling of group) {
          assert.ok(!run.current.artifacts.some(a => a.name === vars.check_key + '-' + sibling + '-evidence.log'));
        }
        group.push(key);
        assert.equal(step.cwd, vars['work_' + key]);
        assert.notEqual(step.cwd, checkout);
        assert.equal(git(step.cwd, 'rev-parse', 'HEAD'), head);
        assert.equal(vars.check_head, head);
        const dir = join(vars.branch_dir, key);
        await writeFile(join(dir, 'secret.txt'), 'unlisted');
        await writeFile(join(dir, 'evidence.log'), key);
        await writeFile(join(dir, 'result.json'), JSON.stringify({
          head, summary: 'done', files: ['evidence.log'],
          results: assignments[key].map(id => ({ id, status: 'pass', actual: 'verified', evidence: 'evidence.log' })),
        }));
      } else switch (key) {
        case 'frame':
          await put('goal.md');
          await put('requirements.json', [{ id: 'A1', expected: 'result.txt exists' }]);
          message = 'VARS: ' + JSON.stringify({ start_revision: base });
          break;
        case 'plan':
          for (const name of ['brief.md', 'design.md', 'unit-1.md']) await put(name);
          await put('plan.json', { units: 1, pending_ends: '1', contested: false, criteria: [{ id: 'A1', unit: 1 }] });
          break;
        case 'implement':
          checkout = step.cwd;
          assert.equal(git(checkout, 'rev-parse', 'HEAD'), base);
          await writeFile(join(checkout, 'result.txt'), 'done');
          git(checkout, 'add', 'result.txt');
          git(checkout, 'commit', '-qm', 'Write result');
          head = git(checkout, 'rev-parse', 'HEAD');
          await put('handoff-1.md');
          break;
        case 'impact':
        case 'finalImpact':
          assert.equal(vars.check_head, head);
          assert.match(vars.check_key, key === 'impact' ? /^round-1$/ : /^final-1-\d+$/);
          groups.push([]);
          await put('impact-' + vars.check_key + '.json', { head, checks: [{
            id: 'A1', action: 'new', check: 'Check result.txt', why: 'new output', paths: ['result.txt'],
            ...(key === 'finalImpact' && { mutate: 'remove guard' }),
          }] });
          break;
        case 'review':
          await put('verdict-1.json', { decision: 'accept', plan_check: 'keep', issues: [], callers: [] });
          break;
        case 'clean':
          message = 'OUTCOME: CLEAN';
          break;
        case 'verify': {
          assert.equal(vars.verify_sha, head);
          const evidence = vars.check_key + '-integration-evidence.log';
          await put('verify-1.md');
          await put('verification-1.json', {
            head, pass: true, evidence: ['verify-1.md', evidence], findings: [],
            criteria: [{ id: 'A1', actual: 'verified', evidence }],
            mutations: [{ id: 'A1', decision: 'caught', reason: 'verified' }],
          });
          message = 'OUTCOME: PASS';
          if (moved) git(checkout, 'commit', '-qm', 'Late change', '--allow-empty');
          break;
        }
        case 'report':
          assert.equal(vars.verified_sha, head);
          break;
        default: assert.fail('Unexpected agent ' + key);
      }
      if (key === 'review' || key === 'verify') {
        const expected = key === 'review' ? ['focused', 'inspect'] : ['integration', 'mutation', 'suite'];
        const group = groups.at(-1)!;
        assert.deepEqual([...group].sort(), expected);
        const joinStep = run.history.filter(s => s.joined).at(-1);
        assert.equal(joinStep?.joined?.length, expected.length);
        assert.deepEqual(run.history.filter(s => expected.includes(s.stepId)).map(s => s.stepId), [...group].reverse());
        for (const role of expected) {
          const name = vars.check_key + '-' + role + '-evidence.log';
          assert.ok(record.context.artifacts.some(a => a.name === name), name);
          assert.equal(await readFile(join(artifacts, name), 'utf8'), role);
        }
      }
      await writeFile(join(step.stepDir, 'last.md'), message);
      await executor.finish(step.stepDir, 0);
    }
    const saved = (await store.runs.get(id))!;
    assert.equal(saved.status, moved ? 'failed' : 'done', saved.error);
    assert.equal(groups.length, 2);
    assert.deepEqual((await readdir(artifacts)).filter(name => name.endsWith('secret.txt')), []);
    assert.equal(git(repo, 'rev-parse', 'HEAD'), base);
    if (moved) {
      assert.equal(saved.history.at(-1)?.stepId, 'checked');
      assert.ok(!saved.history.some(s => ['report', 'deliver'].includes(s.stepId)));
    } else {
      assert.deepEqual(saved.history.slice(-3).map(s => s.stepId), ['checked', 'report', 'deliver']);
      assert.equal(saved.current.vars.verified_sha, head);
      assert.equal(saved.current.vars.delivery_status, 'local');
    }
  });
}
