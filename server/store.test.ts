import assert from 'node:assert/strict';
import { existsSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { Context, Run, Workflow } from '../shared/types';
import { createStore } from './store';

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
    steps: [
      { id: 's1', name: 'Implement', kind: 'agent', agent: 'claude', dispatch: 'Do it', script: '', position: { x: 0, y: 0 } },
      { id: 's2', name: 'Check', kind: 'script', agent: 'codex', dispatch: '', script: 'npm test', position: { x: 200, y: 0 } },
    ],
    edges: [{ id: 'e1', from: 's1', to: 's2', outcome: '' }],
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
    initialDispatch: 'Add a feature',
    status: 'running',
    vars: { cwd: '/tmp/worktree' },
    pendingStepId: 's1',
    pauseRequested: false,
    history: [],
    tmuxSession: `wf-${id}`,
    createdAt,
    updatedAt: createdAt,
  };
}

describe('store collections', () => {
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

describe('store directories', () => {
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
