import assert from 'node:assert/strict';
import { existsSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { Context, Run, Workflow } from '../shared/types';
import { createStore } from './store';
import { listRunIndex } from './runIndex';

let dataDir: string;

beforeEach(async () => {
  dataDir = path.join(await mkdtemp(path.join(os.tmpdir(), 'rails-store-')), 'data');
});

afterEach(async () => {
  await rm(path.dirname(dataDir), { recursive: true, force: true });
});

function context(id: string, createdAt = '2026-10-14T09:00:00.000Z'): Context {
  return { id, name: `ctx ${id}`, cwd: '/tmp/repo', text: 'Project notes', createdAt, updatedAt: createdAt };
}

function workflow(id: string): Workflow {
  const now = '2026-10-14T09:00:00.000Z';
  return {
    id,
    name: 'Implement and review',
    version: 1,
    initialStepId: 's1',
    variables: [],
    steps: [
      { id: 's1', name: 'Implement', kind: 'agent', model: 'opus', dispatch: 'Do it', script: '', position: { x: 0, y: 0 } },
      { id: 's2', name: 'Check', kind: 'script', model: '', dispatch: '', script: 'npm test', position: { x: 200, y: 0 } },
    ],
    edges: [{ id: 'e1', from: 's1', to: 's2', rule: { kind: 'always' } }],
    createdAt: now,
    updatedAt: now,
  };
}

function run(id: string, createdAt = '2026-10-14T09:00:00.000Z'): Run {
  const wf = workflow('wf1');
  const ctx = context('ctx1');
  return {
    id,
    workflowId: wf.id,
    workflow: wf,
    contextId: ctx.id,
    context: ctx,
    request: 'Add a feature',
    variables: {},
    current: { vars: { cwd: '/tmp/worktree' }, artifacts: [] },
    status: 'running',
    pending: [{ stepId: 's1' }],
    joins: {},
    pauseRequested: false,
    history: [],
    requests: [],
    createdAt,
    updatedAt: createdAt,
  };
}

describe('store collections', () => {
  it('concurrent polls decode each file once and notice a replacement even with the same updatedAt', async () => {
    const store = createStore(dataDir);
    const a = run('a');
    const b = run('b');
    await store.runs.put(b);
    await store.runs.put(a);
    const reads: string[] = [];
    const get = store.runs.get;
    store.runs.get = async id => { reads.push(id); return get(id); };
    const poll = () => listRunIndex(store.runs);
    for (const rows of await Promise.all([poll(), poll(), poll()])) {
      assert.deepEqual(rows.map(r => [r.id, r.advances]), [['a', true], ['b', true]]);
    }
    await poll();
    assert.deepEqual(reads.sort(), ['a', 'b']);
    const external = createStore(dataDir);
    await external.runs.put({ ...a, status: 'done', pending: [] });
    await external.runs.remove('b');
    const [row] = await poll();
    assert.deepEqual([row.id, row.advances, row.summary.status], ['a', false, 'done']);
    assert.deepEqual((await poll()).map(r => r.id), ['a']);
    assert.deepEqual(reads, ['a', 'b', 'a']);
  });

  it('polling skips unreadable and mismatched records, then retries after repair', async () => {
    const store = createStore(dataDir);
    const file = path.join(store.runDir('a'), 'run.json');
    const poll = () => listRunIndex(store.runs);
    await store.runs.put(run('a'));
    assert.equal((await poll()).length, 1);
    await writeFile(file, '{');
    assert.deepEqual(await poll(), []);
    await writeFile(file, JSON.stringify(run('b')));
    assert.deepEqual(await poll(), []);
    await writeFile(file, JSON.stringify(run('a')));
    assert.equal((await poll())[0].id, 'a');
  });

  it('list() returns [] when the data directory does not exist', async () => {
    const store = createStore(dataDir);
    assert.deepEqual(await store.contexts.list(), []);
    assert.deepEqual(await store.workflows.list(), []);
    assert.deepEqual(await store.runs.list(), []);
    assert.equal(existsSync(dataDir), false, 'listing must not create directories');
  });

  it('get() returns undefined for a missing item', async () => {
    const store = createStore(dataDir);
    assert.equal(await store.contexts.get('nope'), undefined);
    assert.equal(await store.runs.get('nope'), undefined);
  });

  it('round-trips contexts, workflows and runs through one JSON file each', async () => {
    const store = createStore(dataDir);
    const c = context('c1');
    const w = workflow('w1');
    const r = run('r1');
    await store.contexts.put(c);
    await store.workflows.put(w);
    await store.runs.put(r);

    assert.deepEqual(await store.contexts.get('c1'), c);
    assert.deepEqual(await store.workflows.get('w1'), w);
    assert.deepEqual(await store.runs.get('r1'), r);

    assert.deepEqual(JSON.parse(await readFile(path.join(dataDir, 'contexts', 'c1.json'), 'utf8')), c);
    assert.deepEqual(JSON.parse(await readFile(path.join(dataDir, 'workflows', 'w1.json'), 'utf8')), w);
    assert.deepEqual(JSON.parse(await readFile(path.join(dataDir, 'runs', 'r1', 'run.json'), 'utf8')), r);

    assert.deepEqual(await store.contexts.list(), [c]);
    assert.deepEqual(await store.workflows.list(), [w]);
    assert.deepEqual(await store.runs.list(), [r]);

    // A fresh store over the same directory sees the same data.
    assert.deepEqual(await createStore(dataDir).runs.get('r1'), r);
  });

  it('lists items ordered by createdAt', async () => {
    const store = createStore(dataDir);
    await store.contexts.put(context('b', '2026-10-14T10:00:00.000Z'));
    await store.contexts.put(context('a', '2026-10-14T11:00:00.000Z'));
    await store.contexts.put(context('c', '2026-10-14T09:00:00.000Z'));
    assert.deepEqual((await store.contexts.list()).map((x) => x.id), ['c', 'b', 'a']);
  });

  it('overwrites atomically and leaves no temp files behind', async () => {
    const store = createStore(dataDir);
    await store.contexts.put(context('c1'));
    const updated = { ...context('c1'), name: 'renamed', updatedAt: '2026-10-14T12:00:00.000Z' };
    await store.contexts.put(updated);
    assert.deepEqual(await store.contexts.get('c1'), updated);

    // Many concurrent writers of the same id: the file is always one complete document.
    const versions = Array.from({ length: 25 }, (_, i) => ({ ...context('c1'), text: `v${i} `.repeat(2000) }));
    await Promise.all(versions.map((v) => store.contexts.put(v)));
    const final = await store.contexts.get('c1');
    assert.ok(final && versions.some((v) => v.text === final.text));

    assert.deepEqual(await readdir(path.join(dataDir, 'contexts')), ['c1.json']);
    assert.deepEqual((await store.contexts.list()).length, 1);
  });

  it('ignores temp files, stray files and run directories without run.json when listing', async () => {
    const store = createStore(dataDir);
    await store.workflows.put(workflow('w1'));
    await writeFile(path.join(dataDir, 'workflows', 'w2.json.123.abc.tmp'), '{"id":"w2"');
    await writeFile(path.join(dataDir, 'workflows', 'notes.txt'), 'hello');
    await store.runs.put(run('r1'));
    store.stepDir('r2', 0); // directory exists, but no run.json yet
    assert.deepEqual((await store.workflows.list()).map((w) => w.id), ['w1']);
    assert.deepEqual((await store.runs.list()).map((r) => r.id), ['r1']);
  });

  it('skips a corrupt file in list() instead of failing the whole listing', async () => {
    const store = createStore(dataDir);
    await store.contexts.put(context('good'));
    await writeFile(path.join(dataDir, 'contexts', 'bad.json'), '{ not json');
    const warn = console.warn;
    console.warn = () => {};
    try {
      assert.deepEqual((await store.contexts.list()).map((c) => c.id), ['good']);
    } finally {
      console.warn = warn;
    }
  });

  it('remove() deletes an item and is idempotent', async () => {
    const store = createStore(dataDir);
    await store.contexts.put(context('c1'));
    await store.contexts.remove('c1');
    await store.contexts.remove('c1');
    assert.equal(await store.contexts.get('c1'), undefined);
    assert.deepEqual(await store.contexts.list(), []);
  });

  it('remove() of a run deletes its whole directory, including step files', async () => {
    const store = createStore(dataDir);
    await store.runs.put(run('r1'));
    const step = store.stepDir('r1', 0);
    await writeFile(path.join(step, 'log.txt'), 'log');
    await store.runs.remove('r1');
    assert.equal(existsSync(path.join(dataDir, 'runs', 'r1')), false);
    assert.equal(await store.runs.get('r1'), undefined);
  });

  it('rejects ids that would escape the collection directory', async () => {
    const store = createStore(dataDir);
    await store.runs.put(run('r1'));
    for (const bad of ['', '.', '..', '../x', 'a/b', 'a\\b']) {
      await assert.rejects(store.contexts.put({ ...context('x'), id: bad }), /Invalid id/);
      assert.equal(await store.runs.get(bad), undefined);
      await store.runs.remove(bad); // no-op
      assert.throws(() => store.runDir(bad), /Invalid id/);
    }
    assert.equal(existsSync(path.join(dataDir, 'runs', 'r1', 'run.json')), true);
  });
});

describe('store resume points (unit 4)', () => {
  it('F1.L, F3.T: a point, a null point and no point each read back as written, join keys named like Object properties included', async () => {
    const store = createStore(dataDir);
    const joins = JSON.parse('{"__proto__":{"__proto__":0,"constructor":1}}') as Run['joins'];
    const saved: Run = { ...run('with-point'), status: 'failed', pending: [], resumePoint: { pending: [{ stepId: 's1', retry: { kind: 'fresh', stepIndex: 0 } }], joins, reopen: ['q1'] } };
    await store.runs.put(saved);
    await store.runs.put({ ...run('unsafe'), status: 'failed', pending: [], resumePoint: null });
    await store.runs.put({ ...run('older'), status: 'failed', pending: [] });

    const fresh = createStore(dataDir);
    const point = (await fresh.runs.get('with-point'))!.resumePoint!;
    assert.deepEqual(point, saved.resumePoint);
    assert.ok(Object.hasOwn(point.joins, '__proto__') && Object.hasOwn(point.joins.__proto__, '__proto__'));
    assert.equal(Object.getPrototypeOf(point.joins), Object.prototype);
    assert.equal((await fresh.runs.get('unsafe'))!.resumePoint, null, 'null stays null: never resumable');
    const older = (await fresh.runs.get('older'))!;
    assert.equal(Object.hasOwn(older, 'resumePoint'), false, 'no point stays absent: Resume checks the last step');
  });
});

describe('store directories', () => {
  it('artifactsDir is <runDir>/artifacts, absolute and created on demand', async () => {
    const store = createStore(path.relative(process.cwd(), dataDir));
    const dir = store.artifactsDir('r1');
    assert.equal(dir, path.join(dataDir, 'runs', 'r1', 'artifacts'));
    assert.ok(path.isAbsolute(dir));
    assert.ok(statSync(dir).isDirectory());
    assert.equal(store.artifactsDir('r1'), dir);
    for (const bad of ['', '.', '..', '../x', 'a/b']) {
      assert.throws(() => store.artifactsDir(bad), /Invalid id/);
    }
  });

  it('runDir and stepDir are absolute and created on demand', async () => {
    const store = createStore(path.relative(process.cwd(), dataDir));
    const runDir = store.runDir('r1');
    assert.equal(runDir, path.join(dataDir, 'runs', 'r1'));
    assert.ok(statSync(runDir).isDirectory());

    const stepDir = store.stepDir('r1', 3);
    assert.equal(stepDir, path.join(dataDir, 'runs', 'r1', 'steps', '3'));
    assert.ok(path.isAbsolute(stepDir));
    assert.ok(statSync(stepDir).isDirectory());

    // Idempotent and safe when it already exists.
    assert.equal(store.stepDir('r1', 3), stepDir);
  });

  it('stepDir rejects invalid indexes', () => {
    const store = createStore(dataDir);
    for (const bad of [-1, 1.5, Number.NaN]) {
      assert.throws(() => store.stepDir('r1', bad), /Invalid step index/);
    }
  });

  it('putting a run keeps step files created before it', async () => {
    const store = createStore(dataDir);
    const step = store.stepDir('r1', 0);
    await mkdir(step, { recursive: true });
    await writeFile(path.join(step, 'prompt.md'), 'hi');
    await store.runs.put(run('r1'));
    assert.equal(await readFile(path.join(step, 'prompt.md'), 'utf8'), 'hi');
  });
});

describe('store migration of v1 items', () => {
  const t0 = '2026-10-10T09:00:00.000Z';

  function v1Workflow(id: string) {
    return {
      id,
      name: 'Review loop',
      version: 3,
      initialStepId: 's1',
      steps: [
        { id: 's1', name: 'Implement', kind: 'agent', agent: 'claude', dispatch: 'Do it', script: '', position: { x: 0, y: 0 } },
        { id: 's2', name: 'Review', kind: 'agent', agent: 'codex', dispatch: 'Review', script: '', position: { x: 200, y: 0 } },
      ],
      edges: [
        { id: 'e1', from: 's1', to: 's2', outcome: '' },
        { id: 'e2', from: 's2', to: 's1', outcome: 'needs_work' },
        { id: 'e3', from: 's2', to: 's1', outcome: '*' },
      ],
      createdAt: t0,
      updatedAt: t0,
    };
  }

  function v1Run(id: string) {
    return {
      id,
      workflowId: 'w1',
      workflow: v1Workflow('w1'),
      contextId: 'c1',
      context: context('c1', t0),
      initialDispatch: 'Add a feature',
      status: 'running',
      vars: { cwd: '/tmp/worktree', ticket: 'T-1' },
      pendingStepId: null,
      pauseRequested: false,
      history: [
        {
          index: 0,
          stepId: 's1',
          stepName: 'Implement',
          preferredAgent: 'claude',
          agent: 'claude',
          allocationReason: 'preferred agent claude has quota',
          startedAt: t0,
          finishedAt: '2026-10-10T09:05:00.000Z',
          exitCode: 0,
          status: 'succeeded',
          lastMessage: 'Implemented.\nVARS: {"cwd": "/tmp/worktree", "ticket": "T-1"}',
          varsOut: { cwd: '/tmp/worktree', ticket: 'T-1' },
        },
        {
          index: 1,
          stepId: 's2',
          stepName: 'Review',
          preferredAgent: 'codex',
          agent: 'codex',
          allocationReason: 'preferred agent codex has quota',
          startedAt: '2026-10-10T09:06:00.000Z',
          status: 'running',
        },
      ],
      tmuxSession: `wf-${id}`,
      createdAt: t0,
      updatedAt: '2026-10-10T09:06:00.000Z',
    };
  }

  async function writeRaw(file: string, value: unknown): Promise<void> {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify(value, null, 2));
  }

  const workflowFile = (id: string) => path.join(dataDir, 'workflows', `${id}.json`);
  const runFile = (id: string) => path.join(dataDir, 'runs', id, 'run.json');

  it('rejects a different run ID before migration, even when the filesystem resolves the lookup', async () => {
    const store = createStore(dataDir);
    // Simulate an alias on any volume. The lookup reaches real v1 data under a different spelling.
    const file = runFile('case');
    await writeRaw(file, v1Run('Case'));
    const before = await readFile(file);
    assert.equal(await store.runs.get('case'), undefined);
    assert.deepEqual(await store.runs.list(), []);
    assert.deepEqual(await readFile(file), before);
    assert.deepEqual(await readdir(path.dirname(file)), ['run.json']);

    await writeRaw(runFile('MixedCase'), v1Run('MixedCase'));
    assert.equal((await store.runs.get('MixedCase'))?.id, 'MixedCase');
    assert.deepEqual((await store.runs.list()).map((run) => run.id), ['MixedCase']);
  });

  it('get() migrates a v1 workflow and writes it back once', async () => {
    const store = createStore(dataDir);
    await writeRaw(workflowFile('w1'), v1Workflow('w1'));

    const wf = await store.workflows.get('w1');
    assert.deepEqual(wf?.edges, [
      { id: 'e1', from: 's1', to: 's2', rule: { kind: 'always' } },
      { id: 'e2', from: 's2', to: 's1', rule: { kind: 'outcome', label: 'needs_work' } },
      { id: 'e3', from: 's2', to: 's1', rule: { kind: 'fallback' } },
    ]);
    assert.equal(wf?.version, 3, 'migration is not a save');
    assert.deepEqual(JSON.parse(await readFile(workflowFile('w1'), 'utf8')), wf);

    // The next read finds the new shape and does not write again.
    const ino = statSync(workflowFile('w1')).ino;
    assert.deepEqual(await store.workflows.get('w1'), wf);
    assert.deepEqual(await store.workflows.list(), [wf]);
    assert.equal(statSync(workflowFile('w1')).ino, ino);
  });

  it('list() migrates v1 workflows and runs', async () => {
    const store = createStore(dataDir);
    await writeRaw(workflowFile('w1'), v1Workflow('w1'));
    await writeRaw(runFile('r1'), v1Run('r1'));

    const [wf] = await store.workflows.list();
    assert.deepEqual(wf.edges.map((e) => e.rule.kind), ['always', 'outcome', 'fallback']);
    const [r] = await store.runs.list();
    assert.equal(r.request, 'Add a feature');
    assert.deepEqual(r.current.vars, { cwd: '/tmp/worktree', ticket: 'T-1' });
    assert.ok(!('vars' in r) && !('initialDispatch' in r) && !('tmuxSession' in r));
    assert.deepEqual(JSON.parse(await readFile(runFile('r1'), 'utf8')), r);
  });

  it('get() migrates a v1 run, writes its message artifact and writes the run back', async () => {
    const store = createStore(dataDir);
    await writeRaw(runFile('r1'), v1Run('r1'));

    const r = await store.runs.get('r1');
    assert.ok(r);
    const artifacts = path.join(dataDir, 'runs', 'r1', 'artifacts');
    assert.equal(r.history[0].messageArtifact, '0-implement.md');
    assert.equal(
      await readFile(path.join(artifacts, '0-implement.md'), 'utf8'),
      v1Run('r1').history[0].lastMessage,
    );
    assert.deepEqual(r.current.artifacts.map((a) => a.name), ['0-implement.md']);
    assert.equal(r.history[0].protocol.artifactsDir, artifacts);
    assert.deepEqual(r.history[1].protocol.outcomes, ['needs_work']);
    assert.equal(r.history[1].messageArtifact, undefined);
    assert.deepEqual(
      r.history.map((rec) => [rec.runner?.harness, rec.runner?.account, rec.runner?.model]),
      [['claude', 'claude-work', 'opus'], ['codex', 'chatgpt', 'gpt-6-astra']],
    );
    assert.deepEqual(r.workflow.steps.map((s) => s.model), ['opus', 'gpt-6-astra']);
    assert.deepEqual(JSON.parse(await readFile(runFile('r1'), 'utf8')), r);

    const ino = statSync(runFile('r1')).ino;
    assert.deepEqual(await store.runs.get('r1'), r);
    assert.equal(statSync(runFile('r1')).ino, ino, 'already migrated: no second write');
  });

  it('get() gives a round-4 run requests and the pending list, writes it back once, and round-trips it', async () => {
    const store = createStore(dataDir);
    const { requests: _requests, pending: _pending, joins: _joins, ...rest } = run('r1');
    const round4 = { ...rest, pendingStepId: 's1' };
    await writeRaw(runFile('r1'), round4);

    const r = await store.runs.get('r1');
    assert.deepEqual(r, run('r1'));
    assert.deepEqual(JSON.parse(await readFile(runFile('r1'), 'utf8')), r);

    const ino = statSync(runFile('r1')).ino;
    assert.deepEqual(await store.runs.get('r1'), r);
    assert.equal(statSync(runFile('r1')).ino, ino, 'already migrated: no second write');
  });

  it('reading new-shape items never writes', async () => {
    const store = createStore(dataDir);
    await store.workflows.put(workflow('w1'));
    await store.runs.put(run('r1'));
    const inoW = statSync(workflowFile('w1')).ino;
    const inoR = statSync(runFile('r1')).ino;
    await store.workflows.get('w1');
    await store.workflows.list();
    await store.runs.get('r1');
    await store.runs.list();
    assert.equal(statSync(workflowFile('w1')).ino, inoW);
    assert.equal(statSync(runFile('r1')).ino, inoR);
    assert.equal(existsSync(path.join(dataDir, 'runs', 'r1', 'artifacts')), false);
  });

  it('a put that lands while a v1 item is being migrated is not overwritten', async () => {
    const store = createStore(dataDir);
    for (let i = 0; i < 20; i++) {
      await writeRaw(workflowFile('w1'), v1Workflow('w1'));
      const newer = { ...workflow('w1'), name: `saved ${i}`, version: 4 };
      const [, , got] = await Promise.all([store.workflows.get('w1'), store.workflows.put(newer), store.workflows.get('w1')]);
      assert.ok(got);
      assert.deepEqual(JSON.parse(await readFile(workflowFile('w1'), 'utf8')), newer);
    }
  });

  it('a remove while a v1 run is being migrated is not undone', async () => {
    const store = createStore(dataDir);
    for (let i = 0; i < 20; i++) {
      await writeRaw(runFile('r1'), v1Run('r1'));
      await Promise.all([store.runs.get('r1'), store.runs.remove('r1')]);
      assert.equal(existsSync(runFile('r1')), false);
      assert.deepEqual(await store.runs.list(), []);
    }
  });

  it('a v1 run that cannot be migrated is skipped by list() and throws from get()', async () => {
    const store = createStore(dataDir);
    await store.runs.put(run('good'));
    // Its artifacts directory is a file, so the message artifact cannot be written.
    await writeRaw(runFile('bad'), v1Run('bad'));
    await writeFile(path.join(dataDir, 'runs', 'bad', 'artifacts'), 'not a directory');
    const warn = console.warn;
    console.warn = () => {};
    try {
      assert.deepEqual((await store.runs.list()).map((r) => r.id), ['good']);
      await assert.rejects(store.runs.get('bad'));
    } finally {
      console.warn = warn;
    }
  });
});
