// JSON-file persistence. One file per item:
//   <dataDir>/contexts/<id>.json
//   <dataDir>/workflows/<id>.json
//   <dataDir>/runs/<id>/run.json   (plus per-step files under <dataDir>/runs/<id>/steps/<index>
//                                   and artifacts under <dataDir>/runs/<id>/artifacts)
// Writes are atomic: the JSON is written to a temp file in the same directory, fsynced, then renamed.
//
// Workflows and runs written before domain v2 are migrated when read (see migrations.ts). A
// migrated item is written back once, so the next read finds the new shape. Reads of migrated
// collections, puts and removes of one id are serialized, so a migration (its write-back and a
// run's message artifacts) never overwrites a newer put or resurrects a removed item.

import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { mkdir, open, readdir, readFile, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import type { Context, Run, Workflow } from '../shared/types';
import type { Collection, Store } from './interfaces';
import { migrateRun, migrateWorkflow } from './migrations';

function hasCode(err: unknown, code: string): boolean {
  return typeof err === 'object' && err !== null && (err as NodeJS.ErrnoException).code === code;
}

/** Ids become path segments, so reject anything that could escape the collection directory. */
function isSafeId(id: unknown): id is string {
  return (
    typeof id === 'string' && id.length > 0 && id !== '.' && id !== '..' && !/[/\\\0]/.test(id)
  );
}

function assertSafeId(id: unknown): asserts id is string {
  if (!isSafeId(id)) throw new Error(`Invalid id: ${JSON.stringify(id)}`);
}

export async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    const fh = await open(tmp, 'w');
    try {
      await fh.writeFile(`${JSON.stringify(value, null, 2)}\n`, 'utf8');
      await fh.sync();
    } finally {
      await fh.close();
    }
    await rename(tmp, file);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

/** Parsed JSON, or undefined when the file does not exist. Throws on unreadable or invalid JSON. */
export async function readJson<T>(file: string): Promise<T | undefined> {
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (err) {
    if (hasCode(err, 'ENOENT') || hasCode(err, 'ENOTDIR')) return undefined;
    throw err;
  }
  return JSON.parse(raw) as T;
}

async function readDirOrEmpty(dir: string) {
  try {
    return await readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (hasCode(err, 'ENOENT') || hasCode(err, 'ENOTDIR')) return [];
    throw err;
  }
}

interface Layout {
  /** JSON file holding the item. */
  file(id: string): string;
  /** Path deleted by remove(): the file, or the item's whole directory. */
  removeTarget(id: string): string;
  /** Candidate ids found on disk. */
  listIds(): Promise<string[]>;
}

function byCreatedAt(a: { id: string }, b: { id: string }): number {
  const ca = String((a as { createdAt?: unknown }).createdAt ?? '');
  const cb = String((b as { createdAt?: unknown }).createdAt ?? '');
  if (ca !== cb) return ca < cb ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Returns the item in the current shape: `raw` itself when it already is, otherwise a new
 * object. May write side files (a run's message artifacts) but never the item's JSON.
 */
type Migrate<T> = (raw: object, id: string) => T | Promise<T>;

function createCollection<T extends { id: string }>(
  name: 'context' | 'workflow' | 'run',
  layout: Layout,
  migrate?: Migrate<T>,
): Collection<T> {
  // Per-id FIFO lock: puts, removes and migrating reads of one id never interleave.
  const tails = new Map<string, Promise<void>>();

  async function exclusive<R>(id: string, fn: () => Promise<R>): Promise<R> {
    const prev = tails.get(id) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const tail = prev.then(() => gate);
    tails.set(id, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (tails.get(id) === tail) tails.delete(id);
    }
  }

  /** Reads one item, migrating it (and writing it back once) when it is in an old shape. */
  async function load(id: string): Promise<T | undefined> {
    if (!migrate) return readJson<T>(layout.file(id));
    return exclusive(id, async () => {
      const raw = await readJson<unknown>(layout.file(id));
      // A case-insensitive volume can resolve two lock keys to one run. Only the stored
      // spelling may reach migration (which can write artifacts) or a run decision.
      if (name === 'run' && (!isObject(raw) || !('id' in raw) || raw.id !== id)) return undefined;
      if (!isObject(raw)) return raw as T | undefined;
      const item = await migrate(raw, id);
      if (item !== raw) {
        // Best effort: the item is still served if the write-back fails; the next read retries.
        await writeJsonAtomic(layout.file(id), item).catch((err: Error) => {
          console.warn(`[store] could not write back migrated ${name} ${id}: ${err.message}`);
        });
      }
      return item;
    });
  }

  return {
    async list() {
      const ids = await layout.listIds();
      const items = await Promise.all(
        ids.map(async (id): Promise<unknown> => {
          try {
            return await load(id);
          } catch (err) {
            console.warn(`[store] skipping unreadable ${name} ${id}: ${(err as Error).message}`);
            return undefined;
          }
        }),
      );
      return items
        .filter((item): item is T => typeof item === 'object' && item !== null && !Array.isArray(item))
        .sort(byCreatedAt);
    },

    async get(id) {
      if (!isSafeId(id)) return undefined;
      return load(id);
    },

    async put(item) {
      assertSafeId(item?.id);
      const id = item.id;
      await exclusive(id, () => writeJsonAtomic(layout.file(id), item));
    },

    async remove(id) {
      if (!isSafeId(id)) return;
      await exclusive(id, () => rm(layout.removeTarget(id), { recursive: true, force: true }));
    },
  };
}

/** `<dir>/<id>.json` */
function flatLayout(dir: string): Layout {
  const file = (id: string) => path.join(dir, `${id}.json`);
  return {
    file,
    removeTarget: file,
    async listIds() {
      const entries = await readDirOrEmpty(dir);
      return entries
        .filter((e) => e.isFile() && e.name.endsWith('.json'))
        .map((e) => e.name.slice(0, -'.json'.length))
        .filter(isSafeId);
    },
  };
}

/** `<dir>/<id>/run.json`; the whole `<dir>/<id>` directory belongs to the item. */
function dirLayout(dir: string, fileName: string): Layout {
  return {
    file: (id) => path.join(dir, id, fileName),
    removeTarget: (id) => path.join(dir, id),
    async listIds() {
      const entries = await readDirOrEmpty(dir);
      return entries.filter((e) => e.isDirectory()).map((e) => e.name).filter(isSafeId);
    },
  };
}

export function createStore(dataDir: string): Store {
  const root = path.resolve(dataDir);
  const runsDir = path.join(root, 'runs');
  const layout = dirLayout(runsDir, 'run.json');

  async function versions(): Promise<Map<string, string>> {
    const versions = new Map<string, string>();
    await Promise.all((await layout.listIds()).map(async (id) => {
      try {
        // An atomic replacement can keep both updatedAt and file size. Also notice edits in place.
        const s = await stat(layout.file(id), { bigint: true });
        versions.set(id, `${s.dev}:${s.ino}:${s.ctimeNs}:${s.mtimeNs}:${s.size}`);
      } catch (err) {
        if (!hasCode(err, 'ENOENT')) console.warn(`[store] cannot stat run ${id}:`, err);
      }
    }));
    return versions;
  }

  function runDir(runId: string): string {
    assertSafeId(runId);
    const dir = path.join(runsDir, runId);
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  function stepDir(runId: string, index: number): string {
    if (!Number.isInteger(index) || index < 0) {
      throw new Error(`Invalid step index: ${String(index)}`);
    }
    const dir = path.join(runDir(runId), 'steps', String(index));
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  function artifactsDir(runId: string): string {
    const dir = path.join(runDir(runId), 'artifacts');
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  return {
    contexts: createCollection<Context>('context', flatLayout(path.join(root, 'contexts'))),
    workflows: createCollection<Workflow>('workflow', flatLayout(path.join(root, 'workflows')), (raw) =>
      migrateWorkflow(raw),
    ),
    // Not artifactsDir(): reading must not create directories; migrateRun creates it only
    // when it writes a message artifact.
    runs: {
      ...createCollection<Run>('run', layout, (raw, id) => migrateRun(raw, path.join(runsDir, id, 'artifacts'))),
      versions,
    },
    runDir,
    stepDir,
    artifactsDir,
  };
}
