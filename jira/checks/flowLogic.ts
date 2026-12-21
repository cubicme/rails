// The parts of the flow check that decide something, kept apart from the process work so tests can
// run them on synthetic data: the guard that keeps the check off the real Rails, and the comparison of
// what the dashboard listed with what the Jira reader lists directly.

/** Rails' own port on this machine. A check that starts runs must never talk to it. */
const REAL_RAILS_PORT = '3001';
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

export type GuardReason = 'not_loopback' | 'real_rails_port' | 'unreachable' | 'not_a_list' | 'has_runs' | 'has_contexts';

/** The isolated Rails is not safe to write to. Only a fixed reason leaves: no URL, no rows. */
export class GuardRefusal extends Error {
  constructor(readonly reason: GuardReason) {
    super(reason);
    this.name = 'GuardRefusal';
  }
}

/**
 * Refuse unless `apiUrl` is a loopback Rails that is not the real one and has no run and no context.
 * `getJson` must only read. Every refusal comes before any write, and the real port is refused before
 * any request at all.
 */
export async function assertIsolatedRails(apiUrl: string, getJson: (url: string) => Promise<unknown>): Promise<void> {
  let url: URL;
  try {
    url = new URL(apiUrl);
  } catch {
    throw new GuardRefusal('not_loopback');
  }
  if (!LOOPBACK.has(url.hostname)) throw new GuardRefusal('not_loopback');
  if (url.port === REAL_RAILS_PORT) throw new GuardRefusal('real_rails_port');
  const base = `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
  const read = async (list: 'runs' | 'contexts'): Promise<unknown> => {
    try {
      return await getJson(`${base}/${list}`);
    } catch {
      throw new GuardRefusal('unreachable');
    }
  };
  const [runs, contexts] = await Promise.all([read('runs'), read('contexts')]);
  if (!Array.isArray(runs) || !Array.isArray(contexts)) throw new GuardRefusal('not_a_list');
  if (runs.length > 0) throw new GuardRefusal('has_runs');
  if (contexts.length > 0) throw new GuardRefusal('has_contexts');
}

export type Comparison = 'equal' | 'reordered' | 'drift';

/**
 * Compare the pages of issue IDs the dashboard listed with the pages the reader listed directly.
 * Same IDs in another order or split is a defect of the dashboard. Other IDs mean Jira changed between
 * the two reads, which says nothing about the dashboard: the caller reads again.
 */
export function comparePages(app: string[][], direct: string[][]): Comparison {
  if (JSON.stringify(app) === JSON.stringify(direct)) return 'equal';
  const sorted = (pages: string[][]) => pages.flat().sort().join(',');
  return sorted(app) === sorted(direct) ? 'reordered' : 'drift';
}

export interface Row {
  id: string;
  key: string;
  created: string;
}

export interface PageFacts {
  pages: number;
  sizes: string;
  distinct: number;
  ordered: boolean;
  inScope: boolean;
}

/** The list-shaped facts of the pages: no duplicate, newest created first, every key in the project. Fewer than two full pages is `short`. */
export function checkPages(pages: Row[][], pageSize: number, project: string): { outcome: 'pass' | 'fail' | 'short' } & PageFacts {
  const rows = pages.flat();
  const distinct = new Set(rows.map((r) => r.id)).size;
  const ordered = rows.every((r, i) => i === 0 || Date.parse(rows[i - 1].created) >= Date.parse(r.created));
  const inScope = rows.every((r) => r.key.startsWith(`${project}-`));
  const facts = { pages: pages.length, sizes: pages.map((p) => p.length).join(','), distinct, ordered, inScope };
  if (distinct !== rows.length || !ordered || !inScope) return { outcome: 'fail', ...facts };
  if (pages.length < 2 || pages.some((p) => p.length < pageSize)) return { outcome: 'short', ...facts };
  return { outcome: 'pass', ...facts };
}
