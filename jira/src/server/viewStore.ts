// The dashboard's only durable state: one views file per account (design D6), `<dir>/views/<tag>.json`.
// Every operation reads the file, changes it and replaces it atomically, one at a time per file inside
// this process, and answers with the whole file. A reader therefore sees either the old file or the new
// one. Two dashboard processes on one directory can still lose an update between read and replace (D6).

import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { DEFAULT_VIEWS, MAX_VIEWS, parseViewInput, parseViewsFile, type View, type ViewsFile } from '../views';
import { parseJson } from './json';

export type ViewErrorCode = 'invalid_tag' | 'invalid' | 'not_found' | 'last_view' | 'too_many';

/** A refused operation. Nothing was written. */
export class ViewError extends Error {
  constructor(readonly code: ViewErrorCode) {
    super(`views ${code}`);
    this.name = 'ViewError';
  }
}

export interface ViewStore {
  /** The views of an account. The first read writes the defaults. */
  read(tag: string): Promise<ViewsFile>;
  /** `input` is a request body: it goes through the same decoder as a file. */
  create(tag: string, input: unknown): Promise<ViewsFile>;
  update(tag: string, id: string, input: unknown): Promise<ViewsFile>;
  remove(tag: string, id: string): Promise<ViewsFile>;
  select(tag: string, id: string): Promise<ViewsFile>;
}

/** The account tag is a 22-character base64url digest (twg.ts). It is used in a file name, so nothing else is accepted. */
export const TAG = /^[A-Za-z0-9_-]{22}$/;

const freshDefaults = (): ViewsFile => {
  const views: View[] = DEFAULT_VIEWS.map((v) => ({ id: randomUUID(), name: v.name, query: structuredClone(v.query) }));
  return { version: 1, views, selectedId: views[0].id };
};

export function createViewStore(dir: string): ViewStore {
  const viewsDir = path.join(dir, 'views');
  // The tail of each file's queue. It never rejects, so one failed operation does not stop the next.
  const queues = new Map<string, Promise<unknown>>();

  const serial = <T>(tag: string, work: () => Promise<T>): Promise<T> => {
    if (!TAG.test(tag)) return Promise.reject(new ViewError('invalid_tag'));
    const run = (queues.get(tag) ?? Promise.resolve()).then(work);
    const tail = run.catch(() => undefined);
    queues.set(tag, tail);
    void tail.then(() => {
      if (queues.get(tag) === tail) queues.delete(tag);
    });
    return run;
  };

  const fileOf = (tag: string) => path.join(viewsDir, `${tag}.json`);

  /** Replace the file with `value`: written and synced beside it, then renamed over it. */
  const write = async (tag: string, value: ViewsFile): Promise<void> => {
    await mkdir(viewsDir, { recursive: true });
    const tmp = path.join(viewsDir, `${tag}.json.${randomBytes(6).toString('hex')}.tmp`);
    try {
      const handle = await open(tmp, 'wx', 0o600);
      try {
        await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(tmp, fileOf(tag));
    } catch (err) {
      await rm(tmp, { force: true }).catch(() => undefined);
      throw err;
    }
  };

  /** The stored file; a missing or damaged one is replaced by defaults, and a damaged one is kept aside. */
  const load = async (tag: string): Promise<ViewsFile> => {
    const file = fileOf(tag);
    let text: string;
    try {
      text = await readFile(file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      const defaults = freshDefaults();
      await write(tag, defaults);
      return defaults;
    }
    const parsed = parseViewsFile(parseJson(text));
    if (parsed) return parsed;
    // The bytes are the user's data: keep them under a new name rather than overwrite them.
    await rename(file, `${file}.corrupt-${Date.now()}-${randomBytes(3).toString('hex')}`);
    const defaults = freshDefaults();
    await write(tag, defaults);
    return defaults;
  };

  /** Read, change, replace. `change` returns the new file, or throws a ViewError before anything is written. */
  const modify = (tag: string, change: (current: ViewsFile) => ViewsFile) =>
    serial(tag, async () => {
      const next = change(await load(tag));
      await write(tag, next);
      return next;
    });

  const indexOf = (file: ViewsFile, id: string) => {
    const at = file.views.findIndex((v) => v.id === id);
    if (at < 0) throw new ViewError('not_found');
    return at;
  };
  const body = (input: unknown) => {
    const parsed = parseViewInput(input);
    if (!parsed) throw new ViewError('invalid');
    return parsed;
  };

  return {
    read: (tag) => serial(tag, () => load(tag)),
    create: (tag, input) =>
      modify(tag, (file) => {
        const parsed = body(input);
        if (file.views.length >= MAX_VIEWS) throw new ViewError('too_many');
        return { ...file, views: [...file.views, { id: randomUUID(), ...parsed }] };
      }),
    update: (tag, id, input) =>
      modify(tag, (file) => {
        const at = indexOf(file, id);
        const parsed = body(input);
        return { ...file, views: file.views.map((v, i) => (i === at ? { id: v.id, ...parsed } : v)) };
      }),
    remove: (tag, id) =>
      modify(tag, (file) => {
        indexOf(file, id);
        if (file.views.length === 1) throw new ViewError('last_view');
        const views = file.views.filter((v) => v.id !== id);
        return { ...file, views, selectedId: file.selectedId === id ? views[0].id : file.selectedId };
      }),
    select: (tag, id) =>
      modify(tag, (file) => {
        indexOf(file, id);
        return { ...file, selectedId: id };
      }),
  };
}
