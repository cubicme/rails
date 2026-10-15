// JSON-file persistence. One file per item:
//   <dataDir>/contexts/<id>.json
//   <dataDir>/workflows/<id>.json
//   <dataDir>/runs/<id>/run.json   (plus per-step files under <dataDir>/runs/<id>/steps/<index>)
// Writes are atomic: the JSON is written to a temp file in the same directory, fsynced, then renamed.

import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { mkdir, open, readdir, readFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import type { Context, Run, Workflow } from '../shared/types';
import type { Collection, Store } from './interfaces';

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

async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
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
async function readJson<T>(file: string): Promise<T | undefined> {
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

function createCollection<T extends { id: string }>(name: string, layout: Layout): Collection<T> {
  return {
    async list() {
      const ids = await layout.listIds();
      const items = await Promise.all(
        ids.map(async (id): Promise<unknown> => {
          try {
            return await readJson<unknown>(layout.file(id));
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
      return readJson<T>(layout.file(id));
    },

    async put(item) {
      assertSafeId(item?.id);
      await writeJsonAtomic(layout.file(item.id), item);
    },

    async remove(id) {
      if (!isSafeId(id)) return;
      await rm(layout.removeTarget(id), { recursive: true, force: true });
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

  return {
    contexts: createCollection<Context>('context', flatLayout(path.join(root, 'contexts'))),
    workflows: createCollection<Workflow>('workflow', flatLayout(path.join(root, 'workflows'))),
    runs: createCollection<Run>('run', dirLayout(runsDir, 'run.json')),
    runDir,
    stepDir,
  };
}
