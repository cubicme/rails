// Opt-in live check: npm run check:live. It runs with the service's own config and adapters, reads the
// signed-in account, two pages of the default query and both Rails lists, and compares them in memory.
// It prints one JSON line per check with outcomes and counts only: no keys, summaries, cursors or
// account data. Exit 0 only when every check passed. Jira is read, never written; Rails gets GETs only.

import { Failure, type Identity, type IssuePage, type IssueQuery, type JiraReader, type ProjectKey, type Ticket } from '../src/domain';
import { ConfigError, parseConfig, type Config } from '../src/server/config';
import { toJql } from '../src/server/jql';
import { getRailsList } from '../src/server/rails';
import { createTwgReader, queryPage, TICKET_FIELDS, type DecodedPage } from '../src/server/twg';

type Line = { check: string; outcome: 'pass' | 'fail' | 'short' | 'drift' | 'blocked' } & Record<string, string | number | boolean | undefined>;

const PAGE_SIZE = 2;

/** The default view: unfinished UMP tickets the account created, newest first. */
const CREATED_BY_ME_UMP: IssueQuery = {
  scope: { kind: 'projects', keys: ['UMP'] as ProjectKey[] },
  relationship: 'creator',
  sort: 'created',
  hideFinished: true,
};

async function liveCheck(config: Config): Promise<Line[]> {
  const lines: Line[] = [];
  const reader = createTwgReader(config, { pageSize: PAGE_SIZE });

  let identity: Identity | undefined;
  try {
    identity = await reader.identity();
    lines.push({ check: 'identity', outcome: 'pass', site: config.site });
  } catch (err) {
    lines.push(blocked('identity', err));
  }

  if (identity) {
    let pages: Ticket[][] | undefined;
    try {
      pages = await twoReaderPages(reader.search(CREATED_BY_ME_UMP));
      lines.push(comparePages(pages));
    } catch (err) {
      lines.push(blocked('pages', err));
    }
    try {
      lines.push(await compareCreator(config, identity, pages));
    } catch (err) {
      lines.push(blocked('creator', err));
    }
    lines.push(await refusesUnknownProject(reader));
  } else {
    lines.push(
      { check: 'pages', outcome: 'blocked', code: 'no_identity' },
      { check: 'creator', outcome: 'blocked', code: 'no_identity' },
      { check: 'scope', outcome: 'blocked', code: 'no_identity' },
    );
  }

  for (const list of ['contexts', 'workflows'] as const) {
    try {
      lines.push({ check: list, outcome: 'pass', count: (await getRailsList(config.railsApiUrl, list)).length });
    } catch (err) {
      lines.push(blocked(list, err));
    }
  }
  return lines;
}

/** Page one, then page two through the continuation page one returned, if it returned one. */
async function twoReaderPages(firstPage: Promise<IssuePage>): Promise<Ticket[][]> {
  const first = await firstPage;
  return first.next ? [first.items, (await first.next()).items] : [first.items];
}

/** The same, one level lower: the decoded page with its cursor, for the read that adds the creator field. */
async function twoRawPages(read: (after?: DecodedPage['next']) => Promise<DecodedPage>): Promise<Ticket[][]> {
  const first = await read();
  return first.next ? [first.items, (await read(first.next)).items] : [first.items];
}

/** The decoder has already rejected any row from another site. */
function comparePages(pages: Ticket[][]): Line {
  const rows = pages.flat();
  const distinct = new Set(rows.map((r) => r.id)).size;
  const ordered = rows.every((r, i) => i === 0 || Date.parse(rows[i - 1].created) >= Date.parse(r.created));
  const inScope = rows.every((r) => r.key.startsWith('UMP-'));
  const facts = { pages: pages.length, sizes: pages.map((p) => p.length).join(','), distinct, ordered, inScope };
  if (distinct !== rows.length || !ordered || !inScope) return { check: 'pages', outcome: 'fail', ...facts };
  if (pages.length < 2 || rows.length < 2 * PAGE_SIZE) return { check: 'pages', outcome: 'short', ...facts };
  return { check: 'pages', outcome: 'pass', ...facts };
}

/**
 * Read the same pages again with the creator added, and check every row was created by the signed-in
 * account, sits outside the Done category and has no resolution. Different IDs than the first read
 * mean Jira changed between the reads: drift, not a mismatch.
 */
async function compareCreator(config: Config, identity: Identity, pages: Ticket[][] | undefined): Promise<Line> {
  const issues: RawIssue[] = [];
  const sample = await twoRawPages(async (after) => {
    const { raw, page } = await queryPage(config, { jql: toJql(CREATED_BY_ME_UMP), fields: [...TICKET_FIELDS, 'creator'], limit: PAGE_SIZE, after });
    issues.push(...(raw as { data: { issues: RawIssue[] } }).data.issues);
    return page;
  });
  const facts = {
    rows: issues.length,
    sameAccount: issues.length > 0 && issues.every((i) => i.creator?.accountId === identity.accountId),
    unfinished: issues.every((i) => i.status?.statusCategory?.key !== 'done' && i.resolution === null),
  };
  const ids = (ps: Ticket[][]) => ps.flatMap((p) => p.map((t) => t.id)).join(',');
  if (pages && ids(pages) !== ids(sample)) return { check: 'creator', outcome: 'drift', ...facts };
  if (!facts.sameAccount || !facts.unfinished) return { check: 'creator', outcome: issues.length ? 'fail' : 'short', ...facts };
  return { check: 'creator', outcome: 'pass', ...facts };
}

/**
 * A project key the account cannot see must be refused. Jira itself answers such a query with an empty
 * page, so a pass here shows the adapter's own confirmation works against the real site.
 */
async function refusesUnknownProject(reader: JiraReader): Promise<Line> {
  const unknown: IssueQuery = { ...CREATED_BY_ME_UMP, scope: { kind: 'projects', keys: ['ZZQXNOPROJECT'] as ProjectKey[] } };
  try {
    const page = await reader.search(unknown);
    return { check: 'scope', outcome: 'fail', rows: page.items.length };
  } catch (err) {
    if (err instanceof Failure && err.code === 'scope_unavailable') return { check: 'scope', outcome: 'pass' };
    return blocked('scope', err);
  }
}

/** The fields compareCreator reads from a page that queryPage has already decoded. */
interface RawIssue {
  creator?: { accountId?: unknown };
  status?: { statusCategory?: { key?: unknown } };
  resolution?: unknown;
}

function blocked(check: string, err: unknown): Line {
  return err instanceof Failure
    ? { check, outcome: 'blocked', code: err.code, retryAfterSeconds: err.retryAfterSeconds }
    : { check, outcome: 'blocked', code: 'unexpected' };
}

let config: Config | undefined;
try {
  config = parseConfig(process.env);
} catch (err) {
  console.log(JSON.stringify({ check: 'config', outcome: 'blocked', variable: err instanceof ConfigError ? err.variable : 'unknown' }));
  process.exitCode = 1;
}
if (config) {
  const lines = await liveCheck(config);
  for (const line of lines) console.log(JSON.stringify(line));
  process.exitCode = lines.every((l) => l.outcome === 'pass') ? 0 : 1;
}
