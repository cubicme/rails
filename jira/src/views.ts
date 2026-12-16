// The saved-view model and its one decoder, shared by the server and the tab. It holds no Node import.
// The same decoder reads a views file and a request body, so a file and a client can never disagree on
// what a valid view is. The query holds only the dashboard's own controls: there is no query-text field.

import { parseProjectKey, type IssueQuery, type ProjectKey, type Relationship, type Scope, type SortField } from './domain';

export type { Scope } from './domain';

export interface View {
  id: string;
  name: string;
  query: IssueQuery;
}

/** What a client sends to create or replace a view. The store mints the ID. */
export type ViewInput = Pick<View, 'name' | 'query'>;

export interface ViewsFile {
  version: 1;
  /** 1 to MAX_VIEWS views. */
  views: View[];
  /** The ID of one of `views`. */
  selectedId: string;
}

export const MAX_VIEWS = 100;
export const MAX_NAME = 80;
const MAX_BOARD_NAME = 200;
const MAX_KEYS = 50;
const VIEW_ID = /^[A-Za-z0-9_-]{1,64}$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

/** The first-run views, in order. The first one is selected. */
export const DEFAULT_VIEWS: readonly ViewInput[] = [
  {
    name: 'Created by me · UMP',
    query: { scope: { kind: 'projects', keys: ['UMP' as ProjectKey] }, relationship: 'creator', sort: 'created', hideFinished: true },
  },
  {
    name: 'Created by me · All',
    query: { scope: { kind: 'all' }, relationship: 'creator', sort: 'created', hideFinished: true },
  },
  {
    name: 'Assigned to me · UMP + AJNOW',
    query: { scope: { kind: 'projects', keys: ['UMP', 'AJNOW'] as ProjectKey[] }, relationship: 'assignee', sort: 'updated', hideFinished: true },
  },
];

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);
/** True when the record has no field outside `allowed`. Own keys only, so `__proto__` from JSON counts. */
const onlyFields = (v: Rec, allowed: readonly string[]) => Object.keys(v).every((k) => allowed.includes(k));

function parseScope(v: unknown): Scope | undefined {
  if (!isRec(v)) return undefined;
  if (v.kind === 'all') return onlyFields(v, ['kind']) ? { kind: 'all' } : undefined;
  if (v.kind === 'projects') {
    if (!onlyFields(v, ['kind', 'keys']) || !Array.isArray(v.keys)) return undefined;
    if (v.keys.length < 1 || v.keys.length > MAX_KEYS) return undefined;
    const keys = v.keys.map(parseProjectKey);
    if (keys.some((k) => k === undefined) || new Set(keys).size !== keys.length) return undefined;
    return { kind: 'projects', keys: keys as ProjectKey[] };
  }
  if (v.kind === 'board') {
    if (!onlyFields(v, ['kind', 'boardId', 'boardName'])) return undefined;
    const { boardId, boardName } = v;
    if (typeof boardId !== 'number' || !Number.isSafeInteger(boardId) || boardId < 1) return undefined;
    if (typeof boardName !== 'string' || boardName.length < 1 || boardName.length > MAX_BOARD_NAME || CONTROL.test(boardName)) return undefined;
    return { kind: 'board', boardId, boardName };
  }
  return undefined;
}

const RELATIONSHIPS: readonly Relationship[] = ['creator', 'assignee', 'unassigned'];
const SORTS: readonly SortField[] = ['created', 'updated'];

/** The query of a view or of an `issues` request: the same decoder, so a request can never ask what a view cannot hold. */
export function parseIssueQuery(v: unknown): IssueQuery | undefined {
  if (!isRec(v) || !onlyFields(v, ['scope', 'relationship', 'sort', 'hideFinished'])) return undefined;
  const scope = parseScope(v.scope);
  if (!scope) return undefined;
  const relationship = RELATIONSHIPS.find((r) => r === v.relationship);
  const sort = SORTS.find((s) => s === v.sort);
  if (!relationship || !sort || typeof v.hideFinished !== 'boolean') return undefined;
  // A board lists unassigned issues only (design D5): any other relationship has no meaning there.
  if (scope.kind === 'board' && relationship !== 'unassigned') return undefined;
  return { scope, relationship, sort, hideFinished: v.hideFinished };
}

function parseName(v: unknown): string | undefined {
  if (typeof v !== 'string' || CONTROL.test(v)) return undefined;
  const name = v.trim();
  return name.length >= 1 && name.length <= MAX_NAME ? name : undefined;
}

/** A request body for create or update. */
export function parseViewInput(v: unknown): ViewInput | undefined {
  if (!isRec(v) || !onlyFields(v, ['name', 'query'])) return undefined;
  const name = parseName(v.name);
  const query = parseIssueQuery(v.query);
  return name !== undefined && query ? { name, query } : undefined;
}

export function parseView(v: unknown): View | undefined {
  if (!isRec(v) || !onlyFields(v, ['id', 'name', 'query'])) return undefined;
  const { id, ...rest } = v;
  const input = parseViewInput(rest);
  return typeof id === 'string' && VIEW_ID.test(id) && input ? { id, ...input } : undefined;
}

/**
 * A views file. A `selectedId` that names no view is repaired to the first view, because the choice is
 * only a preference; any other defect makes the whole file invalid.
 */
export function parseViewsFile(v: unknown): ViewsFile | undefined {
  if (!isRec(v) || !onlyFields(v, ['version', 'views', 'selectedId']) || v.version !== 1) return undefined;
  if (!Array.isArray(v.views) || v.views.length < 1 || v.views.length > MAX_VIEWS || typeof v.selectedId !== 'string') return undefined;
  const views = v.views.map(parseView);
  if (views.some((view) => view === undefined)) return undefined;
  const ok = views as View[];
  if (new Set(ok.map((view) => view.id)).size !== ok.length) return undefined;
  return { version: 1, views: ok, selectedId: ok.some((view) => view.id === v.selectedId) ? v.selectedId : ok[0].id };
}
