// The board check's work (design D5): read the board's configuration through twg, compute the documented
// membership rule a second way, ask the dashboard for the board's complete list and judge the two. It has
// no process side effects, so tests can run it with a fake twg and a dashboard on synthetic data.
//
// The cross-check is independent of the dashboard's code: its query text is composed here, from IDs that
// were validated as numbers, and it goes through twg (another login path, another search).

import { Failure, parseProjectKey, type ProjectKey } from '../src/domain';
import type { Config } from '../src/server/config';
import { isRecord } from '../src/server/json';
import { queryPage, readTwg, TICKET_FIELDS } from '../src/server/twg';
import { inconclusive, judgeBoard, type Evidence, type Judgement, type Row, type Sort } from './boardLogic';

const HIDE_FINISHED = 'statusCategory != Done AND resolution IS EMPTY';
const NUMERIC_ID = /^[1-9][0-9]{0,18}$/;
export const MAX_PAGES = 300;
const SORTS: readonly Sort[] = ['created', 'updated'];

export interface BoardScope {
  type: 'scrum' | 'kanban';
  filterId: string;
  /** The status IDs mapped to each column, left to right. */
  columns: string[][];
  projectKey?: ProjectKey;
}

/** The board's configuration through `twg jira board scope query`. Anything that does not fit is malformed. */
export async function readBoardScope(config: Pick<Config, 'site' | 'twg'>, boardId: number): Promise<BoardScope> {
  const malformed = () => new Failure('boards', 'malformed');
  const raw = await readTwg(config, 'boards', ['jira', 'board', 'scope', 'query', `--board-id=${boardId}`, `--site=${config.site}`, '--output=json', '--output-summary=none']);
  if (!isRecord(raw) || raw.apiVersion !== 'v2' || raw.command !== 'jira.board.scope.query' || !isRecord(raw.data)) throw malformed();
  const { data } = raw;
  if (data.id !== boardId || (data.type !== 'scrum' && data.type !== 'kanban')) throw malformed();
  const filter = isRecord(data.filter) ? data.filter.id : undefined;
  if (typeof filter !== 'string' || !NUMERIC_ID.test(filter)) throw malformed();
  const columnConfig = isRecord(data.columnConfig) ? data.columnConfig : undefined;
  if (!columnConfig || !Array.isArray(columnConfig.columns) || columnConfig.columns.length === 0) throw malformed();
  const columns = columnConfig.columns.map((column) => {
    const statuses = isRecord(column) && Array.isArray(column.statuses) ? column.statuses.map((s) => (isRecord(s) ? s.id : undefined)) : undefined;
    if (!statuses || statuses.some((id) => typeof id !== 'string' || !NUMERIC_ID.test(id))) throw malformed();
    return statuses as string[];
  });
  if (columns[0].length === 0 || columns.flat().length === 0) throw malformed();
  const location = isRecord(data.location) && data.location.type === 'project' ? data.location : undefined;
  const projectKey = location ? parseProjectKey(location.key) : undefined;
  return { type: data.type, filterId: filter, columns, ...(projectKey ? { projectKey } : {}) };
}

/** The documented rule: the board's saved filter, the statuses mapped to its columns, no epics on a scrum board, unassigned, unfinished. */
export function membershipJql(scope: BoardScope, statusIds: readonly string[]): string {
  const epics = scope.type === 'scrum' ? ' AND issuetype != Epic' : '';
  return `filter = ${scope.filterId} AND status IN (${statusIds.join(',')})${epics} AND assignee IS EMPTY AND ${HIDE_FINISHED} ORDER BY created DESC, key DESC`;
}

export const projectJql = (key: ProjectKey): string => `project = "${key}" AND assignee IS EMPTY AND ${HIDE_FINISHED} ORDER BY created DESC, key DESC`;

/** Every issue ID of a query, page after page. Undefined when a read failed or the pages did not end. */
export async function readIds(config: Pick<Config, 'site' | 'twg'>, jql: string): Promise<string[] | undefined> {
  const all: string[] = [];
  let after: Parameters<typeof queryPage>[1]['after'];
  try {
    for (let pages = 0; pages < MAX_PAGES; pages++) {
      const { page } = await queryPage(config, { jql: jql as never, fields: TICKET_FIELDS, limit: 100, after });
      all.push(...page.items.map((t) => t.id));
      if (!page.next) return all;
      after = page.next;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/** One request to the dashboard's API: the route under /jira/api and a JSON body. */
export type Post = (route: string, body: unknown) => Promise<{ status: number; json: unknown }>;

/** Every row of every page the dashboard lists for the board (hide finished on). Undefined when any page failed or the pages did not end. */
export async function readBoardList(post: Post, boardId: number, sort: Sort): Promise<Row[] | undefined> {
  const rows: Row[] = [];
  try {
    let answer = await post('issues', { query: { scope: { kind: 'board', boardId, boardName: 'check' }, relationship: 'unassigned', sort, hideFinished: true } });
    for (let pages = 0; pages < MAX_PAGES; pages++) {
      const body = answer.json as { items?: Row[]; next?: unknown } | undefined;
      if (answer.status !== 200 || !Array.isArray(body?.items)) return undefined;
      rows.push(...body.items.map(({ id, created, updated }) => ({ id, created, updated })));
      if (body.next === undefined) return rows;
      answer = await post('issues/more', { next: body.next });
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export interface BoardCheckDeps {
  config: Pick<Config, 'site' | 'twg'>;
  boardId: number;
  /** Every row of every page the dashboard lists for the board (hide finished on). Undefined when a page was missing. */
  readApp(sort: Sort): Promise<Row[] | undefined>;
  /** Replaces the twg id reader. Tests only. */
  readIds?(jql: string): Promise<string[] | undefined>;
}

export interface BoardCheckResult {
  judgement: Judgement;
  /** How many times the whole read ran: 2 when Jira changed during the first. */
  attempts: number;
}

const unreadable = (reason: string): BoardCheckResult => ({ judgement: inconclusive(reason), attempts: 1 });

export async function runBoardCheck(deps: BoardCheckDeps): Promise<BoardCheckResult> {
  const ids = deps.readIds ?? ((jql: string) => readIds(deps.config, jql));
  let scope: BoardScope;
  try {
    scope = await readBoardScope(deps.config, deps.boardId);
  } catch {
    return unreadable('scope_unreadable');
  }
  if (!scope.projectKey) return unreadable('board_has_no_project');
  const member = membershipJql(scope, scope.columns.flat());
  const firstColumn = membershipJql(scope, scope.columns[0]);
  const project = projectJql(scope.projectKey);

  // The two witnesses do not take part in the drift test, so a second attempt does not read them again.
  const inFirstColumn = await ids(firstColumn);
  const projectWide = await ids(project);

  const once = async (): Promise<Judgement> => {
    // The cross-check is read before and after the dashboard: Jira changing in between shows as a difference.
    const before = await ids(member);
    const app = new Map<Sort, Row[] | undefined>();
    for (const sort of SORTS) app.set(sort, await deps.readApp(sort));
    const after = await ids(member);
    const evidence: Evidence = {
      reads: SORTS.map((sort) => ({ sort, app: app.get(sort), expectedBefore: before, expectedAfter: after })),
      inFirstColumn,
      projectWide,
    };
    return judgeBoard(evidence);
  };

  const first = await once();
  // Jira changed under the check: read once more, and call it inconclusive if it changes again.
  if (first.reason !== 'jira_changed_between_reads') return { judgement: first, attempts: 1 };
  return { judgement: await once(), attempts: 2 };
}

/**
 * The whole environment of the dashboard child: only this board is enabled, and the owner's REST login is
 * handed over (it is the child's own, and the child never gives it to a twg process). Nothing else of the
 * caller's environment is passed on.
 */
export function boardChildEnv(source: Record<string, string | undefined>, boardId: number, dataDir: string): Record<string, string> {
  const env: Record<string, string> = { PATH: source.PATH ?? '/usr/bin:/bin', JIRA_DATA_DIR: dataDir, JIRA_PAGE_SIZE: '100', JIRA_VERIFIED_BOARDS: String(boardId) };
  for (const name of ['HOME', 'TWG_PATH', 'TWG_CONFIG_DIR', 'JIRA_EMAIL', 'JIRA_API_TOKEN']) {
    const value = source[name];
    if (value) env[name] = value;
  }
  return env;
}
