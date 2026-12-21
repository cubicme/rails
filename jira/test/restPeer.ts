// A loopback HTTP peer that stands in for Jira's REST API (the board search, design D5). It records every
// request with its headers, and answers each route from a table the test can change. The default answers
// are a healthy site: the account is `acct-fictional-1` (the fake twg's), board 186 has filter 777, and the
// board's issue list is the issues the test gave it, in the order it gave them, split into pages by token.
// Every value here is fictional.

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { TestContext } from 'node:test';

export interface RestRequest {
  method: string;
  path: string;
  /** The raw query string, exactly as it was sent. */
  rawQuery: string;
  query: URLSearchParams;
  headers: http.IncomingHttpHeaders;
}

export type Responder = (res: http.ServerResponse, req: RestRequest) => void;

/** One issue as Jira's REST answers it, with the fields the dashboard asks for. */
export function restIssue(n: number, over: { fields?: Record<string, unknown>; [key: string]: unknown } = {}) {
  const { fields, ...rest } = over;
  return {
    id: String(30000 + n),
    key: `UMP-${n}`,
    fields: {
      summary: `Fictional board issue ${n}`,
      status: { name: 'To Do', statusCategory: { key: 'new' } },
      resolution: null,
      created: `2026-01-${String((n % 27) + 1).padStart(2, '0')}T09:00:00.000+0000`,
      updated: `2026-02-${String((n % 27) + 1).padStart(2, '0')}T09:00:00.000+0000`,
      ...fields,
    },
    ...rest,
  };
}

export interface RestPeer {
  /** Origin, such as http://127.0.0.1:54321. */
  origin: string;
  requests: RestRequest[];
  /** Requests whose path is not under /rest/software (the confirmations). */
  confirmations(): RestRequest[];
  /** Requests to the board's issue list. */
  issueReads(): RestRequest[];
  /** Replace the answer for an exact path. */
  answer(path: string, responder: Responder): void;
  /** Replace the issues the issue list serves for a board. */
  setIssues(boardId: number, issues: unknown[]): void;
  /** Answer JSON with a status. */
  json(status: number, body: unknown, headers?: Record<string, string>): Responder;
}

const json =
  (status: number, body: unknown, headers: Record<string, string> = {}): Responder =>
  (res) =>
    void res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(typeof body === 'string' ? body : JSON.stringify(body));

export interface RestPeerOptions {
  account?: string;
  /** The tokens of a page are the offset of the next one, so a test can see which page a request asked for. */
  pageSizeCap?: number;
}

export async function restPeer(t: TestContext, options: RestPeerOptions = {}): Promise<RestPeer> {
  const account = options.account ?? 'acct-fictional-1';
  const requests: RestRequest[] = [];
  const answers = new Map<string, Responder>();
  const issues = new Map<number, unknown[]>();

  const servePage = (boardId: number): Responder => (res, req) => {
    const all = issues.get(boardId) ?? [];
    const size = Math.min(Number(req.query.get('maxResults') ?? 50), options.pageSizeCap ?? 1000);
    const token = req.query.get('nextPageToken');
    const from = token === null ? 0 : Number(Buffer.from(token, 'base64url').toString('utf8'));
    const rows = all.slice(from, from + size);
    const more = from + size < all.length;
    json(200, { issues: rows, ...(more ? { nextPageToken: Buffer.from(String(from + size)).toString('base64url'), isLast: false } : { isLast: true }) })(res, req);
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://peer.test');
    const seen: RestRequest = { method: req.method ?? '', path: url.pathname, rawQuery: url.search.slice(1), query: url.searchParams, headers: req.headers };
    requests.push(seen);
    const exact = answers.get(url.pathname);
    if (exact) return exact(res, seen);
    if (url.pathname === '/rest/api/3/myself') return json(200, { accountId: account, emailAddress: 'owner@example.test', displayName: 'Fictional Person' })(res, seen);
    const board = /^\/rest\/agile\/1\.0\/board\/(\d+)\/configuration$/.exec(url.pathname);
    if (board) return json(200, { id: Number(board[1]), name: 'Fictional board', type: 'kanban', filter: { id: '777', self: 'x' } })(res, seen);
    if (url.pathname === '/rest/api/3/filter/777') return json(200, { id: '777', name: 'Fictional filter', jql: 'project = UMP' })(res, seen);
    const list = /^\/rest\/software\/1\.0\/board\/(\d+)\/issue$/.exec(url.pathname);
    if (list) return servePage(Number(list[1]))(res, seen);
    json(404, { errorMessages: ['not found'] })(res, seen);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });

  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    confirmations: () => requests.filter((r) => !r.path.startsWith('/rest/software/')),
    issueReads: () => requests.filter((r) => r.path.startsWith('/rest/software/')),
    answer: (path, responder) => void answers.set(path, responder),
    setIssues: (boardId, list) => void issues.set(boardId, list),
    json,
  };
}
