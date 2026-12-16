// Opt-in live flow check: npm run check:flow. It starts the dashboard as a child process and drives it over
// HTTP only, with an isolated Rails instance (FLOW_RAILS_API_URL) that starts harmless script-only runs,
// and the real Jira through the signed-in twg. It reads Jira and never writes to it.
//
// It prints one JSON line per check with outcomes and counts only: no key, summary, note or request text.
// Exit 0 only when every check passed; 2 when nothing failed but a check was short, drifted or skipped;
// 1 for a failure or a blocked step. The dashboard child and its data folder are always removed.

import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { composeRequest, Failure, type IssueKey } from '../src/domain';
import { parseConfig, SITE } from '../src/server/config';
import { parseJson } from '../src/server/json';
import { createTwgReader } from '../src/server/twg';
import { DEFAULT_VIEWS } from '../src/views';
import { assertIsolatedRails, checkPages, comparePages, GuardRefusal, type Row } from './flowLogic';

type Verdict = 'pass' | 'fail' | 'short' | 'drift' | 'blocked' | 'skipped';
type Line = { check: string; outcome: Verdict } & Record<string, string | number | boolean | undefined>;

const PAGE_SIZE = 2;
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const QUERY = DEFAULT_VIEWS[0].query;
const NOTE = 'Flow check note.';
const WORKFLOW_DEFAULT = { check_default: 'from-workflow' };

/** A step could not be completed: the check is blocked there, not failed. */
class Blocked extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

interface Answer {
  status: number;
  json: any;
}

async function call(method: string, url: string, body?: unknown, timeoutMs = 60_000): Promise<Answer> {
  const res = await fetch(url, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  return { status: res.status, json: parseJson(text) };
}

const getJson = async (url: string): Promise<unknown> => {
  const answer = await call('GET', url, undefined, 10_000);
  if (answer.status !== 200) throw new Error('not 200');
  return answer.json;
};

// ------------------------------------------------------------------------------------ the dashboard child

interface Dashboard {
  base: string;
  stop(): Promise<void>;
}

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

const children = new Set<ChildProcess>();
let dataDirToRemove: string | undefined;
// However this process ends, no dashboard child and no data folder outlives it.
process.on('exit', () => {
  children.forEach((child) => child.kill('SIGKILL'));
  if (dataDirToRemove) rmSync(dataDirToRemove, { recursive: true, force: true });
});

async function spawnDashboard(dataDir: string, railsApi: string, railsWeb: string): Promise<Dashboard> {
  const port = await freePort();
  const env: Record<string, string> = {
    JIRA_PORT: String(port),
    JIRA_DATA_DIR: dataDir,
    JIRA_PAGE_SIZE: String(PAGE_SIZE),
    RAILS_API_URL: railsApi,
    RAILS_WEB_URL: railsWeb,
    PATH: process.env.PATH ?? '/usr/bin:/bin',
  };
  for (const name of ['HOME', 'TWG_PATH', 'TWG_CONFIG_DIR']) if (process.env[name]) env[name] = process.env[name]!;
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/server/index.ts'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'ignore'] });
  children.add(child);
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  const listening = new Promise<void>((resolve, reject) => {
    createInterface({ input: child.stdout! }).on('line', (line) => {
      if (line.includes('"listening"')) resolve();
    });
    child.once('exit', () => reject(new Blocked('dashboard_exited')));
  });
  await Promise.race([listening, delay(60_000, undefined, { ref: false }).then(() => Promise.reject(new Blocked('dashboard_start_timeout')))]).catch(async (err) => {
    child.kill('SIGKILL');
    await exited;
    children.delete(child);
    throw err;
  });
  return {
    base: `http://127.0.0.1:${port}/jira/api`,
    async stop() {
      child.kill('SIGTERM');
      await Promise.race([exited, delay(5000, undefined, { ref: false }).then(() => child.kill('SIGKILL'))]);
      await exited;
      children.delete(child);
    },
  };
}

// ----------------------------------------------------------------------------------------------- the flow

interface State {
  railsApi: string;
  railsWeb: string;
  dataDir: string;
  dash?: Dashboard;
  account?: string;
  views?: { id: string; name: string }[];
  contextId?: string;
  workflowId?: string;
  key?: IssueKey;
  launches: { id: string; outcome: unknown; note: string }[];
}

/** Rows of two pages through the dashboard: the first page, then `more` with the token it returned. */
async function readApp(s: State): Promise<Row[][]> {
  const first = await call('POST', `${s.dash!.base}/issues`, { query: QUERY });
  if (first.status !== 200) throw new Blocked(String(first.json?.error ?? `http_${first.status}`));
  const pages: Row[][] = [first.json.items];
  if (typeof first.json.next === 'string') {
    const second = await call('POST', `${s.dash!.base}/issues/more`, { next: first.json.next });
    if (second.status !== 200) throw new Blocked(String(second.json?.error ?? `http_${second.status}`));
    pages.push(second.json.items);
  }
  return pages;
}

/** The same two pages straight from the Jira reader, with the same page size. */
async function readDirect(): Promise<string[][]> {
  const config = parseConfig({ ...pick(process.env, ['HOME', 'PATH', 'TWG_PATH', 'TWG_CONFIG_DIR']), JIRA_PAGE_SIZE: String(PAGE_SIZE) });
  try {
    const first = await createTwgReader(config).search(QUERY);
    const pages = [first.items.map((t) => t.id as string)];
    if (first.next) pages.push((await first.next()).items.map((t) => t.id as string));
    return pages;
  } catch (err) {
    throw new Blocked(err instanceof Failure ? err.code : 'unexpected');
  }
}

function pick(env: NodeJS.ProcessEnv, names: string[]): Record<string, string> {
  return Object.fromEntries(names.flatMap((n) => (env[n] ? [[n, env[n]!]] : [])));
}

const ids = (pages: Row[][]) => pages.map((p) => p.map((r) => r.id));

async function runFlow(s: State, say: (line: Line) => void): Promise<void> {
  /** Run one step. A thrown Blocked is a blocked line; any other error is a failure with its class only. */
  const step = async (check: string, work: () => Promise<Line | Line[]>): Promise<boolean> => {
    try {
      const lines = [await work()].flat();
      lines.forEach(say);
      return lines.every((l) => l.outcome === 'pass');
    } catch (err) {
      if (err instanceof Blocked) say({ check, outcome: 'blocked', code: err.code });
      else say({ check, outcome: 'fail', error: err instanceof Error ? err.name : 'unexpected' });
      return false;
    }
  };
  const skip = (...checks: string[]) => checks.forEach((check) => say({ check, outcome: 'skipped' }));

  // 1. The guard. Nothing is written before it passes.
  const guarded = await step('guard', async () => {
    try {
      await assertIsolatedRails(s.railsApi, getJson);
    } catch (err) {
      if (!(err instanceof GuardRefusal)) throw err;
      return { check: 'guard', outcome: err.reason === 'unreachable' ? 'blocked' : 'fail', reason: err.reason };
    }
    return { check: 'guard', outcome: 'pass' };
  });
  if (!guarded) return skip('setup', 'session', 'pages', 'compare', 'lists', 'launch_plain', 'launch_note', 'repeat', 'persistence');

  // 2. One context with 65 536 bytes of text, and one script-only workflow (brief: isolated Rails instance).
  const tag = randomBytes(4).toString('hex');
  const made = await step('setup', async () => {
    const [context, workflow] = await Promise.all([
      call('POST', `${s.railsApi}/contexts`, { name: `flow-check ${tag}`, cwd: os.tmpdir(), text: 'x'.repeat(65_536) }),
      call('POST', `${s.railsApi}/workflows`, {
        name: `flow-check ${tag}`,
        initialStepId: 'only',
        variables: [{ name: 'check_default', type: 'string', default: WORKFLOW_DEFAULT.check_default }],
        steps: [{ id: 'only', name: 'Write request', kind: 'script', model: '', dispatch: '', script: 'printf %s "$WF_REQUEST" > "$WF_ARTIFACTS_DIR/request.txt"', position: { x: 0, y: 0 } }],
        edges: [],
      }),
    ]);
    if (context.status !== 201 || workflow.status !== 201) return { check: 'setup', outcome: 'fail', context: context.status, workflow: workflow.status };
    s.contextId = context.json.id;
    s.workflowId = workflow.json.id;
    return { check: 'setup', outcome: 'pass' };
  });
  if (!made) return skip('session', 'pages', 'compare', 'lists', 'launch_plain', 'launch_note', 'repeat', 'persistence');

  s.dash = await spawnDashboard(s.dataDir, s.railsApi, s.railsWeb);

  // 3. Session, then two pages of the default view.
  const session = await step('session', async () => {
    const answer = await call('GET', `${s.dash!.base}/session`);
    if (answer.status !== 200) throw new Blocked(String(answer.json?.error ?? `http_${answer.status}`));
    s.account = answer.json.account;
    s.views = answer.json.views;
    const first = answer.json.views[0];
    const selected = answer.json.selectedId === first.id;
    return { check: 'session', outcome: selected && s.views!.length === 3 ? 'pass' : 'fail', views: s.views!.length, defaultSelected: selected };
  });
  if (!session) return skip('pages', 'compare', 'lists', 'launch_plain', 'launch_note', 'repeat', 'persistence');

  let appPages: Row[][] = [];
  await step('pages', async () => {
    appPages = await readApp(s);
    const { outcome, ...facts } = checkPages(appPages, PAGE_SIZE, 'UMP');
    s.key = appPages[0]?.[0]?.key as IssueKey | undefined;
    return { check: 'pages', outcome, ...facts };
  });

  // 4. The same two pages directly from the reader. Other IDs mean Jira changed: read both again, once.
  if (appPages.length === 0) skip('compare');
  else await step('compare', async () => {
    let verdict = comparePages(ids(appPages), await readDirect());
    let repeated = false;
    if (verdict === 'drift') {
      repeated = true;
      appPages = await readApp(s);
      verdict = comparePages(ids(appPages), await readDirect());
    }
    return { check: 'compare', outcome: verdict === 'equal' ? 'pass' : verdict === 'drift' ? 'drift' : 'fail', verdict, repeated };
  });

  // 5. Both Rails lists through the dashboard show the pair that was created.
  await step('lists', async () => {
    const [contexts, workflows] = await Promise.all([call('GET', `${s.dash!.base}/contexts`), call('GET', `${s.dash!.base}/workflows`)]);
    const hasContext = Array.isArray(contexts.json) && contexts.json.some((c: any) => c.id === s.contextId && c.name === `flow-check ${tag}`);
    const hasWorkflow = Array.isArray(workflows.json) && workflows.json.some((w: any) => w.id === s.workflowId && w.name === `flow-check ${tag}`);
    return { check: 'lists', outcome: hasContext && hasWorkflow ? 'pass' : 'fail', hasContext, hasWorkflow };
  });

  // 6. One real key, launched without a note and then with one.
  if (!s.key) return skip('launch_plain', 'launch_note', 'repeat', 'persistence');
  for (const [check, note] of [['launch_plain', ''], ['launch_note', NOTE]] as const) {
    await step(check, () => launch(s, check, `flow-${randomBytes(8).toString('hex')}`, note));
  }

  // 7. The first launchId again: the same answer, and Rails still has exactly two runs.
  await step('repeat', async () => {
    const first = s.launches[0];
    if (!first) throw new Blocked('no_first_launch');
    const again = await call('POST', `${s.dash!.base}/launches`, launchBody(s, first.id, first.note));
    const runs = await call('GET', `${s.railsApi}/runs`);
    const same = JSON.stringify(again.json) === JSON.stringify(first.outcome);
    const count = Array.isArray(runs.json) ? runs.json.length : -1;
    return { check: 'repeat', outcome: same && count === 2 ? 'pass' : 'fail', sameOutcome: same, runs: count };
  });

  // 8. A saved view and the selection survive a restart on the same data folder.
  await step('persistence', async () => {
    const account = s.account!;
    const name = `Flow view ${tag}`;
    const created = await call('POST', `${s.dash!.base}/views`, { account, view: { name, query: { ...QUERY, hideFinished: false } } });
    const viewId = created.json?.views?.find((v: any) => v.name === name)?.id;
    if (created.status !== 200 || !viewId) return { check: 'persistence', outcome: 'fail', created: created.status };
    const selected = await call('PUT', `${s.dash!.base}/selection`, { account, id: viewId });
    await s.dash!.stop();
    s.dash = await spawnDashboard(s.dataDir, s.railsApi, s.railsWeb);
    const after = await call('GET', `${s.dash.base}/session`);
    const kept = after.status === 200 && after.json.views.some((v: any) => v.id === viewId && v.name === name);
    const stillSelected = after.status === 200 && after.json.selectedId === viewId;
    return { check: 'persistence', outcome: selected.status === 200 && kept && stillSelected ? 'pass' : 'fail', kept, stillSelected, sameAccount: after.json?.account === account };
  });
}

const launchBody = (s: State, launchId: string, note: string) => ({ launchId, issueKey: s.key, contextId: s.contextId, workflowId: s.workflowId, note });

/** One launch through the dashboard, then what Rails stored for it. Only booleans leave. */
async function launch(s: State, check: string, launchId: string, note: string): Promise<Line> {
  const answer = await call('POST', `${s.dash!.base}/launches`, launchBody(s, launchId, note));
  if (answer.status !== 200 || answer.json?.kind !== 'started') {
    return { check, outcome: 'fail', status: answer.status, kind: String(answer.json?.kind ?? answer.json?.error) };
  }
  s.launches.push({ id: launchId, outcome: answer.json, note });
  const runId: string = answer.json.runId;
  let run: any;
  for (let i = 0; i < 120; i++) {
    run = (await call('GET', `${s.railsApi}/runs/${runId}`)).json;
    if (run?.status === 'done' || run?.status === 'failed' || run?.status === 'cancelled') break;
    await delay(500);
  }
  const requestExact = run?.request === composeRequest(SITE, s.key!, note);
  const choices = run?.contextId === s.contextId && run?.workflowId === s.workflowId;
  const variables = JSON.stringify(run?.variables) === JSON.stringify(WORKFLOW_DEFAULT);
  const done = run?.status === 'done';
  const link = answer.json.runUrl === `${s.railsWeb}/runs/${runId}`;
  const pass = requestExact && choices && variables && done && link;
  return { check, outcome: pass ? 'pass' : 'fail', withNote: note !== '', requestExact, choices, variables, done, link };
}

async function main(): Promise<number> {
  const lines: Line[] = [];
  const say = (line: Line) => {
    lines.push(line);
    console.log(JSON.stringify(line));
  };
  const railsApi = (process.env.FLOW_RAILS_API_URL ?? '').replace(/\/+$/, '');
  if (!railsApi) {
    say({ check: 'config', outcome: 'blocked', variable: 'FLOW_RAILS_API_URL' });
    return 1;
  }
  let railsWeb: string;
  try {
    railsWeb = (process.env.FLOW_RAILS_WEB_URL ?? new URL(railsApi).origin).replace(/\/+$/, '');
  } catch {
    say({ check: 'config', outcome: 'blocked', variable: 'FLOW_RAILS_API_URL' });
    return 1;
  }
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'jira-flow-'));
  dataDirToRemove = dataDir;
  const state: State = { railsApi, railsWeb, dataDir, launches: [] };
  try {
    await runFlow(state, say);
  } catch (err) {
    // A child that would not start ends the flow here, as one blocked line.
    say({ check: 'flow', outcome: err instanceof Blocked ? 'blocked' : 'fail', code: err instanceof Blocked ? err.code : 'unexpected' });
  } finally {
    await state.dash?.stop().catch(() => {});
    await rm(dataDir, { recursive: true, force: true });
  }
  if (lines.every((l) => l.outcome === 'pass')) return 0;
  return lines.some((l) => l.outcome === 'fail' || l.outcome === 'blocked') ? 1 : 2;
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => process.exit(130));
process.exitCode = await main();
