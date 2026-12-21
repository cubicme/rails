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
import { FakeBrokerClient, FakeHarnessAdapters, FakeWorkload } from './testing/fakes';
import { createLegacyWorkload } from './workload/legacy';

const assignments: Record<string, string[]> = {
  inspect: ['review'], focused: ['A1'], comments: ['audit'],
  integration: ['A1', 'journey'], suite: ['project'], mutation: ['A1'],
};

for (const [scenario, name] of [
  ['deliver', 'master loop joins isolated checks and delivers the pinned commit locally'],
  ['resume', 'master loop resumes a failed inspection without repeating the completed focused checks'],
  ['moved', 'master loop joins isolated checks and blocks delivery after HEAD moves'],
  ['contested', 'master loop II challenges a contested plan and brings the architect back for rework'],
  ['revision', 'master loop II consults the architect on a plan adjustment without repeating the round'],
  ['handoff', 'master loop III resumes verification with the owner’s answer and hands off only the blocked store check'],
] as const) {
  test(name, async t => {
    const moved = scenario === 'moved';
    const recover = scenario === 'resume';
    const contested = scenario === 'contested';
    const revision = scenario === 'revision';
    const secondVersion = contested || revision;
    const handoff = scenario === 'handoff';
    const modulePath = handoff ? '../workflows/master-loop-iii/build.mjs'
      : secondVersion ? '../workflows/master-loop-ii/build.mjs' : '../workflows/master-loop/build.mjs';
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
    const workload = new FakeWorkload();
    const harnesses = new FakeHarnessAdapters();
    const dates = { createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
    const workflow = { ...build(), ...dates, id: 'master-loop', version: 1 };
    for (const role of ['reviewer', 'analyst', 'tester']) {
      workflow.variables!.find(v => v.name === role)!.default = 'gpt-6-astra';
    }
    await store.workflows.put(workflow);
    await store.contexts.put({ ...dates, id: 'project', name: 'Local', cwd: repo, text: '' });
    const engine = createEngine({
      store, workload, terminalSocket: 'rails-test', legacy: createLegacyWorkload(),
      broker: new FakeBrokerClient(), harnesses,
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
    let planChecksStarted = false;
    const groups: string[][] = [];
    const issue = { id: 'empty-result', outcome: 'result.txt is empty', evidence: 'result.txt has zero bytes' };
    const requirements = [{ id: 'A1', expected: 'result.txt contains done' }];
    if (handoff) requirements.push({ id: 'A2', expected: 'Store listing shows the uploaded release' });
    const question = 'A2 requires upload. Who will verify it?';
    const reply = 'Defer A2 to me after upload';
    const disposition = { decision: 'decline', reason: 'The writer already owns validation.', evidence: 'result.txt contains done' };
    const assertArchitectureReport = async (prefix: string, sha: string) => {
      const name = prefix + '-architecture-analysis.md';
      assert.equal(await readFile(join(artifacts, name), 'utf8'), 'Keep result validation local to the writer.');
      const report = JSON.parse(await readFile(join(artifacts, prefix + '-architecture-result.json'), 'utf8'));
      assert.equal(report.head, sha);
      assert.equal(report.recommendation, 'local');
    };
    for (let tick = 0; tick < 80; tick++) {
      await engine.tick();
      const run = (await store.runs.get(id))!;
      if (recover && run.status === 'failed') {
        assert.deepEqual(run.resumePoint?.pending.map(p => p.stepId), ['inspect']);
        assert.equal(run.history.find(s => s.stepId === 'focused')?.status, 'succeeded');
        await engine.resume(id, { expectedUpdatedAt: run.updatedAt });
        continue;
      }
      if (run.status === 'done' || run.status === 'failed') break;
      if (run.status === 'waiting') {
        assert.ok(handoff);
        assert.equal(run.requests.length, 1);
        const [request] = run.requests;
        assert.equal(request.title, question);
        assert.equal(request.to, 'user');
        assert.equal(request.runId, id);
        assert.equal(run.history[request.stepIndex].stepId, 'verify');
        await engine.answer(request.id, { text: reply });
        continue;
      }
      // Let the mutation gate run first, then finish one sibling per tick in reverse launch order.
      const active = run.history.filter(s => s.status === 'running');
      const record = active.find(s => s.kind === 'script') ?? active.at(-1);
      assert.ok(record, 'No work running: ' + run.status);
      const step = workload.launched(id, record.index)!;
      const key = record.stepId;
      const vars = record.context.vars;
      if (recover && key === 'inspect' && !record.retry) {
        workload.finish(step, 7);
        continue;
      }
      if (record.kind === 'script') {
        const result = spawnSync('bash', ['-o', 'pipefail', '-c', step.command], {
          env: { ...step.env, ...env }, cwd: step.cwd, encoding: 'utf8',
        });
        if (moved && key === 'checked') assert.equal(result.status, 1);
        else assert.equal(result.status, 0, key + '\n' + result.stdout + result.stderr);
        workload.finish(step, result.status!);
        continue;
      }
      let message = 'done';
      if (!planChecksStarted && (key === 'challenge' || key === 'planArchitect')) {
        assert.deepEqual(active.map(s => s.stepId).sort(), ['challenge', 'planArchitect']);
        planChecksStarted = true;
      }
      if (Object.hasOwn(assignments, key) || key === 'architecture') {
        const group = groups.at(-1)!;
        if (!group.length) {
          const roles = active.map(s => s.stepId);
          assert.equal(roles.length, groups.length === 1 && !handoff ? 2 : 3);
          assert.equal(new Set(roles.map(role => vars['work_' + role])).size, roles.length);
        }
        for (const sibling of group) {
          assert.ok(!run.current.artifacts.some(a => a.name.startsWith(vars.check_key + '-' + sibling + '-')));
        }
        group.push(key);
        assert.equal(step.cwd, vars['work_' + key]);
        assert.notEqual(step.cwd, checkout);
        assert.equal(git(step.cwd, 'rev-parse', 'HEAD'), head);
        assert.equal(vars.check_head, head);
        const dir = join(vars.branch_dir, key);
        await writeFile(join(dir, 'secret.txt'), 'unlisted');
        if (key !== 'architecture') {
          const ids = [...assignments[key]];
          if (key === 'focused' && vars.lap === '2') ids.push('issue:' + issue.id);
          if (handoff && key === 'integration') ids.push('A2');
          const empty = (await readFile(join(step.cwd, 'result.txt'), 'utf8')) === '';
          const evidence = key === 'comments' ? 'report.md' : 'evidence.log';
          await writeFile(join(dir, evidence), key === 'comments' ? 'Remove the license header.' : key);
          await writeFile(join(dir, 'result.json'), JSON.stringify({
            head, summary: 'done', files: [evidence],
            results: ids.map(id => ({ id, status: id === 'A2' ? 'blocked' : empty || id === 'audit' ? 'fail' : 'pass',
              actual: id === 'A2' ? 'awaiting upload' : id === 'audit' ? 'one deletion proposed' : empty ? issue.outcome : 'verified', evidence })),
          }));
        }
      } else switch (key) {
        case 'frame':
          await put('goal.md');
          await put('requirements.json', requirements);
          message = 'VARS: ' + JSON.stringify({ start_revision: base });
          break;
        case 'plan':
          for (const name of ['brief.md', 'design.md', 'unit-1.md']) await put(name);
          await put('plan.json', { units: 1, pending_ends: '1', contested, criteria: requirements.map(({ id }) => ({ id, unit: 1 })) });
          break;
        case 'challenge':
          await put('challenge.md', 'Check that writing an empty result is rejected.');
          break;
        case 'planArchitect':
          assert.equal(vars.source_sha, base);
          break;
        case 'revisionArchitect':
          assert.ok(revision);
          assert.equal(vars.lap, '1');
          assert.equal(vars.check_head, head);
          break;
        case 'settle':
          assert.ok(record.context.artifacts.some(a => a.name === 'challenge.md'));
          assert.ok(record.context.artifacts.some(a => a.name === 'plan-architecture-analysis.md'));
          assert.match(await readFile(join(artifacts, 'challenge.md'), 'utf8'), /Keep result validation local to the writer/);
          await assertArchitectureReport('plan', base);
          break;
        case 'implement':
          checkout = step.cwd;
          assert.equal(git(checkout, 'rev-parse', 'HEAD'), head || base);
          await writeFile(join(checkout, 'result.txt'), contested && vars.lap === '1' ? '' : 'done');
          git(checkout, 'add', 'result.txt');
          git(checkout, 'commit', '-qm', 'Write result');
          head = git(checkout, 'rev-parse', 'HEAD');
          await put('handoff-' + vars.lap + '.md');
          break;
        case 'impact':
        case 'finalImpact': {
          assert.equal(vars.check_head, head);
          if (key === 'impact') assert.equal(vars.check_key, 'round-' + vars.lap);
          else assert.match(vars.check_key, contested ? /^final-2-\d+$/ : /^final-1-\d+$/);
          groups.push([]);
          const checks = [{
            id: 'A1', action: 'new', check: 'Check result.txt', why: 'new output', paths: ['result.txt'],
            ...(key === 'finalImpact' && { mutate: 'remove guard' }),
          }];
          if (key === 'impact' && vars.lap === '2') {
            checks.push({ id: 'issue:' + issue.id, action: 'rerun', check: 'Read output', why: 'empty before', paths: ['result.txt'] });
          }
          if (handoff) {
            checks.push({ id: 'A2', check: 'Inspect store listing', why: 'Requires uploaded release', paths: [],
              action: key === 'impact' ? 'defer' : 'new', ...(key === 'impact' && { until: 'final verification' }) });
          }
          await put('impact-' + vars.check_key + '.json', { head, checks });
          break;
        }
        case 'review':
          if (revision) {
            const reconsidering = run.history.filter(s => s.stepId === 'review').length === 2;
            if (reconsidering) {
              assert.ok(record.context.artifacts.some(a => a.name === 'round-1-architecture-analysis.md'));
              await assertArchitectureReport('round-1', head);
              await put('verdict-1.json', { decision: 'accept', plan_check: 'adjust', issues: [], callers: [], architecture: disposition });
            } else await put('verdict-1.json', { plan_check: 'adjust', proposal: 'Validate the output in the writer.' });
          } else if (contested && vars.lap === '1') {
            assert.equal(vars.architecture_key, '');
            await put('verdict-1.json', { decision: 'rework', plan_check: 'keep',
              issues: [{ ...issue, status: 'open', directive: 'Write done instead of an empty result.' }] });
          } else if (contested) {
            assert.ok(record.context.artifacts.some(a => a.name === 'round-2-architecture-analysis.md'));
            await assertArchitectureReport('round-2', head);
            await put('verdict-2.json', { decision: 'accept', plan_check: 'keep', callers: [],
              issues: [{ ...issue, status: 'fixed', evidence: 'result.txt contains done' }],
              architecture: disposition });
          } else {
            const resolutions = [];
            if (handoff) {
              const entry = JSON.parse(await readFile(join(artifacts, vars.evidence_file), 'utf8'));
              assert.deepEqual(entry.jobs.comments, ['audit']);
              const [audit] = entry.results.comments.observations;
              assert.equal(audit.status, 'fail');
              assert.equal(audit.evidence, 'round-1-comments-report.md');
              await put('exception.md', 'License headers are protected.');
              resolutions.push({ role: 'comments', id: 'audit', reason: 'License exception', evidence: 'exception.md' });
              message = 'OUTCOME: DECIDED';
            }
            await put('verdict-1.json', { decision: 'accept', plan_check: 'keep', issues: [], callers: [], resolutions });
          }
          break;
        case 'clean':
          message = 'OUTCOME: CLEAN';
          break;
        case 'verify': {
          assert.equal(vars.verify_sha, head);
          if (handoff && !record.continues) {
            assert.equal(run.requests.length, 0);
            harnesses.get(record.runner!.kind).session = 'verify-store';
            message = 'ASK: ' + JSON.stringify({ title: question });
            break;
          }
          const evidence = vars.check_key + '-integration-evidence.log';
          const summary = 'verify-' + vars.lap + '.md';
          const criteria = [{ id: 'A1', actual: 'verified', evidence }];
          if (handoff) {
            const [request] = run.requests;
            assert.deepEqual(record.continues, { request: request.id, resumed: true });
            assert.ok((await readFile(join(step.stepDir, 'prompt.md'), 'utf8')).includes(reply));
            const pending = { id: 'A2', actual: 'awaiting upload', evidence, handoff: { step: request.stepIndex, when: 'after upload' } };
            criteria.push(pending);
          }
          await put(summary, handoff ? 'A1 passed. The owner will verify A2 after upload.' : 'evidence');
          await put('verification-' + vars.lap + '.json', {
            head, ...(handoff ? { ready: true } : { pass: true }), evidence: [summary, evidence], findings: [], criteria,
            mutations: [{ id: 'A1', decision: 'caught', reason: 'verified' }],
          });
          message = handoff ? 'OUTCOME: READY' : 'OUTCOME: PASS';
          if (moved) git(checkout, 'commit', '-qm', 'Late change', '--allow-empty');
          break;
        }
        case 'report':
          assert.equal(vars.verified_sha, head);
          if (handoff) assert.equal(vars.pending_verification, '["A2"]');
          break;
        default: assert.fail('Unexpected agent ' + key);
      }
      if (key === 'planArchitect' || key === 'architecture' || key === 'revisionArchitect') {
        const sha = key === 'planArchitect' ? base : head;
        assert.equal(vars.architecture_head, sha);
        assert.equal(vars.architecture_reason, key === 'planArchitect' ? 'plan' : key === 'architecture' ? 'repeat' : 'revision');
        assert.equal(step.cwd, vars.work_architecture);
        assert.notEqual(step.cwd, vars.cwd);
        assert.equal(git(step.cwd, 'rev-parse', 'HEAD'), sha);
        const dir = join(vars.branch_dir, 'architecture');
        await writeFile(join(dir, 'analysis.md'), 'Keep result validation local to the writer.');
        await writeFile(join(dir, 'result.json'), JSON.stringify({
          head: sha, summary: 'One writer already owns the result.', recommendation: 'local', files: ['analysis.md'],
        }));
      }
      if (key === 'review' || key === 'verify') {
        const expected = key === 'verify' ? ['integration', 'mutation', 'suite']
          : handoff ? ['comments', 'focused', 'inspect']
          : vars.lap === '2' ? ['architecture', 'focused', 'inspect'] : ['focused', 'inspect'];
        const group = groups.at(-1)!;
        assert.deepEqual([...group].sort(), expected);
        const joinStep = run.history.filter(s => s.joined).at(-1);
        assert.equal(joinStep?.joined?.length, handoff && key === 'review' ? 4 : secondVersion ? 3 : expected.length);
        const workers = run.history.filter(s => s.context.vars.check_key === vars.check_key && expected.includes(s.stepId));
        if (recover && key === 'review') {
          assert.deepEqual(workers.map(s => [s.stepId, s.exitCode]), [['inspect', 7], ['focused', 0], ['inspect', 0]]);
          assert.equal(workers[2].retry?.of, workers[0].index);
        } else {
          assert.deepEqual(workers.map(s => s.stepId), [...group].reverse());
        }
        for (const role of expected) {
          if (role === 'architecture') continue;
          const name = vars.check_key + '-' + role + (role === 'comments' ? '-report.md' : '-evidence.log');
          assert.ok(record.context.artifacts.some(a => a.name === name), name);
          assert.equal(await readFile(join(artifacts, name), 'utf8'), role === 'comments' ? 'Remove the license header.' : role);
        }
      }
      await writeFile(join(step.stepDir, 'last.md'), message);
      workload.finish(step, 0);
    }
    const saved = (await store.runs.get(id))!;
    assert.equal(saved.status, moved ? 'failed' : 'done', saved.error);
    assert.equal(groups.length, contested ? 3 : 2);
    assert.equal(planChecksStarted, contested);
    if (handoff) {
      const finalSteps = ['finalSplit', 'integration', 'suite', 'mutation', 'finalJoin', 'verify', 'inconclusive', 'checked'];
      assert.deepEqual(saved.history.map(s => s.stepId).filter(id => finalSteps.includes(id)),
        ['finalSplit', 'integration', 'suite', 'mutation', 'finalJoin', 'verify', 'verify', 'checked']);
      assert.equal(saved.requests.length, 1);
      assert.equal(saved.requests[0].answer?.text, reply);
      assert.equal(saved.requests[0].answer?.by, 'user');
      assert.equal(saved.current.vars.pending_verification, '["A2"]');
    }
    if (secondVersion) {
      const ledger = JSON.parse(await readFile(join(artifacts, 'review-ledger.json'), 'utf8'));
      assert.deepEqual(ledger.reviews.at(-1).verdict.architecture, disposition);
      if (contested) {
        assert.equal(saved.history.filter(s => s.stepId === 'settle').length, 1);
        assert.equal(ledger.issues[0].id, issue.id);
        assert.equal(ledger.issues[0].status, 'fixed');
      } else {
        const steps = ['implement', 'inspect', 'focused', 'review', 'revisionArchitect', 'route'];
        assert.deepEqual(saved.history.map(s => s.stepId).filter(id => steps.includes(id)),
          ['implement', 'inspect', 'focused', 'review', 'route', 'revisionArchitect', 'review', 'route']);
        assert.equal(ledger.reviews.length, 1);
      }
    }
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
