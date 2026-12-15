import assert from 'node:assert/strict';
import { chmodSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { createViewStore, ViewError } from '../src/server/viewStore';
import { DEFAULT_VIEWS, parseViewsFile, type ViewInput } from '../src/views';

const TAG_A = 'AAAAAAAAAAAAAAAAAAAAAA';
const TAG_B = 'BBBBBBBBBBBBBBBBBBBBBB';

/** A fresh directory, removed after the test. The views directory may be read-only or absent by then. */
const safeTempDir = async (t: TestContext) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'jira-views-'));
  t.after(async () => {
    try {
      chmodSync(path.join(dir, 'views'), 0o700);
    } catch {
      /* never created */
    }
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
};

const input = (name: string): ViewInput => ({
  name,
  query: { scope: { kind: 'all' }, relationship: 'assignee', sort: 'updated', hideFinished: false },
});
const fileOf = (dir: string, tag = TAG_A) => path.join(dir, 'views', `${tag}.json`);
const names = (f: { views: { name: string }[] }) => f.views.map((v) => v.name);
const rejectsWith = (code: string) => (err: unknown) => {
  assert.ok(err instanceof ViewError, `a ViewError, got ${String(err)}`);
  assert.equal(err.code, code);
  return true;
};

test('U02.1 the first read of a new account returns the three defaults, first selected, and writes the file', async (t) => {
  const dir = await safeTempDir(t);
  const store = createViewStore(dir);
  assert.equal(existsSync(fileOf(dir)), false);
  const file = await store.read(TAG_A);
  assert.deepEqual(names(file), DEFAULT_VIEWS.map((v) => v.name));
  assert.equal(file.selectedId, file.views[0].id);
  assert.deepEqual(file.views.map((v) => v.query), DEFAULT_VIEWS.map((v) => v.query));
  assert.equal(new Set(file.views.map((v) => v.id)).size, 3);
  assert.deepEqual(JSON.parse(readFileSync(fileOf(dir), 'utf8')), file, 'the file holds what was returned');
  assert.deepEqual(await store.read(TAG_A), file, 'a second read changes nothing');
});

test('U02.2 a second store on the same directory returns created, renamed and selected views unchanged', async (t) => {
  const dir = await safeTempDir(t);
  const first = createViewStore(dir);
  const base = await first.read(TAG_A);
  const created = await first.create(TAG_A, input('Mine'));
  const mineId = created.views[3].id;
  await first.update(TAG_A, base.views[1].id, input('Renamed'));
  const last = await first.select(TAG_A, mineId);
  const restarted = createViewStore(dir);
  assert.deepEqual(await restarted.read(TAG_A), last);
  assert.deepEqual(names(last), ['Created by me · UMP', 'Renamed', 'Assigned to me · UMP + AJNOW', 'Mine']);
  assert.equal(last.selectedId, mineId);
  assert.equal(last.views[1].id, base.views[1].id, 'an update keeps the ID');
});

test('U02.3 two accounts never see each other\'s views', async (t) => {
  const dir = await safeTempDir(t);
  const store = createViewStore(dir);
  await store.read(TAG_A);
  await store.read(TAG_B);
  await store.create(TAG_A, input('Only A'));
  assert.equal((await store.read(TAG_A)).views.length, 4);
  assert.equal((await store.read(TAG_B)).views.length, 3);
  const b = await store.read(TAG_B);
  await assert.rejects(store.select(TAG_A, b.views[0].id), rejectsWith('not_found'), "B's view ID means nothing to A");
  await assert.rejects(store.remove(TAG_A, b.views[0].id), rejectsWith('not_found'));
});

test('U02.4 twenty overlapping creates on one account all survive, and the file is valid JSON at every observed moment', async (t) => {
  const dir = await safeTempDir(t);
  const store = createViewStore(dir);
  await store.read(TAG_A);
  let watching = true;
  let observed = 0;
  const bad: string[] = [];
  const watcher = (async () => {
    while (watching) {
      for (const name of readdirSync(path.join(dir, 'views'))) {
        if (name !== `${TAG_A}.json`) continue;
        observed += 1;
        if (!parseViewsFile(JSON.parse(readFileSync(path.join(dir, 'views', name), 'utf8')))) bad.push(name);
      }
      await tick();
    }
  })().catch((err) => bad.push(String(err)));
  const results = await Promise.all(Array.from({ length: 20 }, (_, i) => store.create(TAG_A, input(`v${i}`))));
  watching = false;
  await watcher;
  assert.deepEqual(bad, []);
  assert.ok(observed > 0, 'the file was observed while writes ran');
  const final = await store.read(TAG_A);
  assert.equal(final.views.length, 23);
  assert.deepEqual(new Set(names(final)), new Set([...DEFAULT_VIEWS.map((v) => v.name), ...Array.from({ length: 20 }, (_, i) => `v${i}`)]));
  assert.equal(new Set(results.map((r) => r.views.length)).size, 20, 'each create saw the one before it');
  assert.deepEqual(readdirSync(path.join(dir, 'views')), [`${TAG_A}.json`], 'no temporary file is left');
});

test('U02.5 removing the selected view selects the first remaining one; removing another keeps the selection', async (t) => {
  const dir = await safeTempDir(t);
  const store = createViewStore(dir);
  const base = await store.read(TAG_A);
  const [v0, v1, v2] = base.views;
  const keep = await store.select(TAG_A, v1.id);
  const other = await store.remove(TAG_A, v2.id);
  assert.equal(other.selectedId, v1.id, 'a removal of another view keeps the selection');
  assert.deepEqual(keep.views.length, 3);
  const after = await store.remove(TAG_A, v1.id);
  assert.deepEqual(after.views.map((v) => v.id), [v0.id]);
  assert.equal(after.selectedId, v0.id);
});

test('U02.5 the last view cannot be removed and the file stays as it was', async (t) => {
  const dir = await safeTempDir(t);
  const store = createViewStore(dir);
  const base = await store.read(TAG_A);
  await store.remove(TAG_A, base.views[1].id);
  const one = await store.remove(TAG_A, base.views[2].id);
  const before = readFileSync(fileOf(dir), 'utf8');
  await assert.rejects(store.remove(TAG_A, one.views[0].id), rejectsWith('last_view'));
  assert.equal(readFileSync(fileOf(dir), 'utf8'), before);
  assert.equal((await store.read(TAG_A)).views.length, 1);
});

test('U02.6 an invalid JSON file, an unknown version and an invalid view each become a .corrupt file with the bytes intact', async (t) => {
  const good = JSON.stringify({ version: 1, views: [{ id: 'a', ...input('Kept') }], selectedId: 'a' });
  const cases: Record<string, string> = {
    'invalid json': '{"version": 1, "views": [',
    'unknown version': JSON.stringify({ version: 2, views: [{ id: 'a', ...input('X') }], selectedId: 'a' }),
    'invalid view': JSON.stringify({ version: 1, views: [{ id: 'a', name: '', query: input('x').query }], selectedId: 'a' }),
    'a jql field': JSON.stringify({ version: 1, views: [{ id: 'a', ...input('X'), query: { ...input('X').query, jql: 'project = X' } }], selectedId: 'a' }),
    'empty file': '',
  };
  for (const [label, bytes] of Object.entries(cases)) {
    const dir = await safeTempDir(t);
    await createViewStore(dir).read(TAG_A);
    writeFileSync(fileOf(dir), bytes);
    const file = await createViewStore(dir).read(TAG_A);
    assert.deepEqual(names(file), DEFAULT_VIEWS.map((v) => v.name), label);
    const aside = readdirSync(path.join(dir, 'views')).filter((n) => n.includes('.corrupt-'));
    assert.equal(aside.length, 1, label);
    assert.match(aside[0], new RegExp(`^${TAG_A}\\.json\\.corrupt-`));
    assert.equal(readFileSync(path.join(dir, 'views', aside[0]), 'utf8'), bytes, `${label}: bytes intact`);
    assert.deepEqual(JSON.parse(readFileSync(fileOf(dir), 'utf8')), file, `${label}: defaults are stored`);
  }
  // Control: a valid file is never moved aside.
  const dir = await safeTempDir(t);
  await createViewStore(dir).read(TAG_A);
  writeFileSync(fileOf(dir), good);
  assert.deepEqual(names(await createViewStore(dir).read(TAG_A)), ['Kept']);
  assert.deepEqual(readdirSync(path.join(dir, 'views')), [`${TAG_A}.json`]);
});

test('U02.6 two damaged files in a row are both kept', async (t) => {
  const dir = await safeTempDir(t);
  const store = createViewStore(dir);
  await store.read(TAG_A);
  writeFileSync(fileOf(dir), 'first');
  await store.read(TAG_A);
  writeFileSync(fileOf(dir), 'second');
  await store.read(TAG_A);
  const aside = readdirSync(path.join(dir, 'views')).filter((n) => n.includes('.corrupt-'));
  assert.deepEqual(aside.map((n) => readFileSync(path.join(dir, 'views', n), 'utf8')).sort(), ['first', 'second']);
});

test('U02.8 a failed write leaves the previous file intact and rejects', { skip: process.getuid?.() === 0 && 'root ignores directory permissions' }, async (t) => {
  const dir = await safeTempDir(t);
  const store = createViewStore(dir);
  const base = await store.read(TAG_A);
  const before = readFileSync(fileOf(dir), 'utf8');
  chmodSync(path.join(dir, 'views'), 0o500);
  await assert.rejects(store.create(TAG_A, input('Lost')), (err: unknown) => (err as NodeJS.ErrnoException).code === 'EACCES');
  await assert.rejects(store.select(TAG_A, base.views[1].id));
  chmodSync(path.join(dir, 'views'), 0o700);
  assert.equal(readFileSync(fileOf(dir), 'utf8'), before);
  assert.deepEqual(readdirSync(path.join(dir, 'views')), [`${TAG_A}.json`], 'no temporary file remains');
  assert.deepEqual(await store.read(TAG_A), base, 'the store still works afterwards');
  assert.equal((await store.create(TAG_A, input('Kept'))).views.length, 4, 'control: with the directory writable the same create succeeds');
});

test('U02 a refused operation writes nothing, and the store keeps serving later calls', async (t) => {
  const dir = await safeTempDir(t);
  const store = createViewStore(dir);
  const base = await store.read(TAG_A);
  const before = readFileSync(fileOf(dir), 'utf8');
  await assert.rejects(store.create(TAG_A, { name: '', query: input('x').query }), rejectsWith('invalid'));
  await assert.rejects(store.create(TAG_A, { ...input('x'), id: 'mine' }), rejectsWith('invalid'));
  await assert.rejects(store.update(TAG_A, base.views[0].id, { name: 'x' }), rejectsWith('invalid'));
  await assert.rejects(store.update(TAG_A, 'missing', input('x')), rejectsWith('not_found'));
  await assert.rejects(store.select(TAG_A, 'missing'), rejectsWith('not_found'));
  assert.equal(readFileSync(fileOf(dir), 'utf8'), before);
  assert.equal((await store.create(TAG_A, input('Fine'))).views.length, 4);
});

test('U02 the store mints the ID of a created view and never takes one from the client', async (t) => {
  const dir = await safeTempDir(t);
  const store = createViewStore(dir);
  const file = await store.create(TAG_A, input('New'));
  assert.match(file.views[3].id, /^[A-Za-z0-9_-]{1,64}$/);
  assert.notEqual(file.views[3].id, 'New');
});

test('U02 a tag that is not 22 base64url characters is refused before any path is built', async (t) => {
  const dir = await safeTempDir(t);
  const store = createViewStore(dir);
  for (const bad of ['', '../../etc/passwd', `${TAG_A}x`, TAG_A.slice(1), 'A'.repeat(21) + '/', 'A'.repeat(21) + '.']) {
    await assert.rejects(store.read(bad), rejectsWith('invalid_tag'), JSON.stringify(bad));
    await assert.rejects(store.create(bad, input('x')), rejectsWith('invalid_tag'));
  }
  assert.equal(existsSync(path.join(dir, 'views')), false, 'nothing was created');
});

test('U02 a hundred views is the limit', async (t) => {
  const dir = await safeTempDir(t);
  const store = createViewStore(dir);
  await store.read(TAG_A);
  await Promise.all(Array.from({ length: 97 }, (_, i) => store.create(TAG_A, input(`v${i}`))));
  await assert.rejects(store.create(TAG_A, input('one too many')), rejectsWith('too_many'));
  assert.equal((await store.read(TAG_A)).views.length, 100);
});
