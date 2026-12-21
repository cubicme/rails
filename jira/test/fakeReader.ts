// An in-memory JiraReader over synthetic issues. It applies the meaning of an IssueQuery the way Jira
// does: the creator or assignee field, the Done category and a resolution hide an issue, and the result
// is ordered by the chosen date, newest first, in pages. Every call is recorded, a failure can be queued
// for the next call of an operation, and a hook can hold a call until the test lets it go.

import { Failure, type Board, type AccountId, type AccountTag, type FailureCode, type Identity, type IssueId, type IssueKey, type IssuePage, type IssueQuery, type JiraReader, type Project, type ProjectKey, type Site, type Ticket } from '../src/domain';
import { accountTag } from '../src/server/account';
import { SITE } from './fakeTwg';

export const ME = 'acct-me' as AccountId;
export const OTHER = 'acct-other' as AccountId;

export interface SynthIssue {
  key: string;
  creator: AccountId;
  assignee: AccountId | null;
  category: 'new' | 'indeterminate' | 'done';
  resolved: boolean;
  /** Day of January 2026 (created) and of February 2026 (updated). A larger number is newer. */
  created: number;
  updated: number;
}

/**
 * Ten issues, built so that the creation order and the update order differ and every filter hides
 * something. The expected lists in the tests are written by hand from this table:
 *
 *   key        creator  assignee  category       resolved  created  updated
 *   UMP-1      me       none      new            no        1        20
 *   UMP-2      me       me        indeterminate  no        2        10
 *   UMP-3      me       none      done           no        3        30
 *   UMP-4      me       me        indeterminate  yes       4        5
 *   UMP-5      other    me        indeterminate  no        5        15
 *   UMP-6      me       none      new            no        6        25
 *   AJNOW-1    me       me        new            no        7        12
 *   AJNOW-2    other    me        done           no        8        40
 *   AJNOW-3    other    none      new            no        9        18
 *   OTHER-1    me       me        new            no        10       11
 */
export const ISSUES: SynthIssue[] = [
  { key: 'UMP-1', creator: ME, assignee: null, category: 'new', resolved: false, created: 1, updated: 20 },
  { key: 'UMP-2', creator: ME, assignee: ME, category: 'indeterminate', resolved: false, created: 2, updated: 10 },
  { key: 'UMP-3', creator: ME, assignee: null, category: 'done', resolved: false, created: 3, updated: 30 },
  { key: 'UMP-4', creator: ME, assignee: ME, category: 'indeterminate', resolved: true, created: 4, updated: 5 },
  { key: 'UMP-5', creator: OTHER, assignee: ME, category: 'indeterminate', resolved: false, created: 5, updated: 15 },
  { key: 'UMP-6', creator: ME, assignee: null, category: 'new', resolved: false, created: 6, updated: 25 },
  { key: 'AJNOW-1', creator: ME, assignee: ME, category: 'new', resolved: false, created: 7, updated: 12 },
  { key: 'AJNOW-2', creator: OTHER, assignee: ME, category: 'done', resolved: false, created: 8, updated: 40 },
  { key: 'AJNOW-3', creator: OTHER, assignee: null, category: 'new', resolved: false, created: 9, updated: 18 },
  { key: 'OTHER-1', creator: ME, assignee: ME, category: 'new', resolved: false, created: 10, updated: 11 },
];

export type Operation = 'identity' | 'projects' | 'boards' | 'search' | 'next';

export interface FakeReader extends JiraReader {
  /** Every call, in order. `query` is kept for `search` only. */
  calls: { op: Operation; query?: IssueQuery; signal?: AbortSignal }[];
  count(op: Operation): number;
  /** The next call of `op` rejects with this failure. Queue as many as you like. */
  fail(op: Operation, code: FailureCode, retryAfterSeconds?: number): void;
  /** The next call of `op` throws this value as it is (an error that is not a Failure). */
  crash(op: Operation, error: unknown): void;
  /** The next call of `op` waits for this promise before it reads. */
  hold(op: Operation, until: Promise<void>): void;
  /** Whose login the reader reports from now on. */
  login(account: AccountId): void;
  readonly account: AccountId;
  /** What `boards()` answers. A test fills it. */
  readonly boardList: Board[];
  /** The issue keys Jira would list for each board ID, written by the test (the fake never derives membership). */
  readonly members: Map<number, string[]>;
}

/** Ids are the position in the table, so they are unique and need no decoding. */
const ticket = (issue: SynthIssue): Ticket => ({
  site: SITE as Site,
  id: String(10_000 + ISSUES.indexOf(issue)) as IssueId,
  key: issue.key as IssueKey,
  summary: `Synthetic summary of ${issue.key}`,
  status: issue.category === 'done' ? 'Done' : 'In Progress',
  created: new Date(Date.UTC(2026, 0, issue.created)).toISOString(),
  updated: new Date(Date.UTC(2026, 1, issue.updated)).toISOString(),
});

const PAGE_SIZE = 2;
const VISIBLE_PROJECTS = ['AJNOW', 'OTHER', 'UMP'];

export function createFakeReader(): FakeReader {
  let account = ME;
  const boardList: Board[] = [];
  const members = new Map<number, string[]>();
  const calls: FakeReader['calls'] = [];
  const queued: Record<Operation, (() => Promise<void> | void)[]> = { identity: [], projects: [], boards: [], search: [], next: [] };

  /** Record the call, then run the next queued action for it (a failure, or a wait). */
  const enter = async (op: Operation, signal?: AbortSignal, query?: IssueQuery) => {
    calls.push({ op, signal, ...(query ? { query } : {}) });
    await queued[op].shift()?.();
  };

  const matches = (query: IssueQuery) => (issue: SynthIssue) => {
    const project = issue.key.split('-')[0];
    if (query.scope.kind === 'projects' && !query.scope.keys.includes(project as ProjectKey)) return false;
    if (query.scope.kind === 'board' && !(members.get(query.scope.boardId) ?? []).includes(issue.key)) return false;
    if (query.relationship === 'creator' && issue.creator !== account) return false;
    if (query.relationship === 'assignee' && issue.assignee !== account) return false;
    if (query.relationship === 'unassigned' && issue.assignee !== null) return false;
    if (query.hideFinished && (issue.category === 'done' || issue.resolved)) return false;
    return true;
  };

  const pageOf = (rows: SynthIssue[], from: number): IssuePage => {
    const page: IssuePage = { items: rows.slice(from, from + PAGE_SIZE).map(ticket) };
    if (from + PAGE_SIZE < rows.length) {
      page.next = async (signal) => {
        await enter('next', signal);
        return pageOf(rows, from + PAGE_SIZE);
      };
    }
    return page;
  };

  return {
    calls,
    count: (op) => calls.filter((c) => c.op === op).length,
    fail: (op, code, retryAfterSeconds) => {
      queued[op].push(() => {
        throw new Failure(op === 'next' ? 'search' : op, code, retryAfterSeconds);
      });
    },
    crash: (op, error) => {
      queued[op].push(() => {
        throw error;
      });
    },
    hold: (op, until) => queued[op].push(() => until),
    login: (next) => {
      account = next;
    },
    get account() {
      return account;
    },
    boardList,
    members,
    async identity(signal): Promise<Identity> {
      await enter('identity', signal);
      return { site: SITE as Site, accountId: account, tag: accountTag(SITE as Site, account) as AccountTag };
    },
    async projects(signal): Promise<Project[]> {
      await enter('projects', signal);
      return VISIBLE_PROJECTS.map((key) => ({ key: key as ProjectKey, name: `${key} project` }));
    },
    async boards(signal): Promise<Board[]> {
      await enter('boards', signal);
      return boardList;
    },
    async search(query, signal) {
      await enter('search', signal, query);
      if (query.scope.kind === 'projects' && query.scope.keys.some((k) => !VISIBLE_PROJECTS.includes(k))) throw new Failure('search', 'scope_unavailable');
      const rows = ISSUES.filter(matches(query)).sort((a, b) => (query.sort === 'created' ? b.created - a.created : b.updated - a.updated));
      return pageOf(rows, 0);
    },
  };
}
