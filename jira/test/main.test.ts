// The real composition: `src/server/index.ts` as its own process, with the fake twg and a Rails peer.
// It serves the tab through Vite, answers the API, and keeps one view store for every request.

import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, type TestContext } from 'node:test';
import { RAILS_CONTEXTS, RAILS_WORKFLOWS } from './appHarness';
import { fakeTwg, world } from './fakeTwg';
import { closedPort, railsPeer } from './railsPeer';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

interface Running {
  base: string;
  child: ChildProcess;
  output(): string;
  stop(): Promise<number | null>;
}

async function startMain(t: TestContext): Promise<Running & { dataDir: string }> {
  const fake = await fakeTwg(t, world(`h.emit(h.page([h.issue(1), h.issue(2)], false))`));
  const peer = await railsPeer(t, { contexts: RAILS_CONTEXTS, workflows: RAILS_WORKFLOWS });
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'jira-main-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const port = Number(new URL(await closedPort()).port);
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/server/index.ts'], {
    cwd: ROOT,
    // The whole environment is given: nothing of this process's (colors, tokens) reaches the child.
    env: { HOME: '/home/fictional', PATH: process.env.PATH ?? '/usr/bin:/bin', JIRA_PORT: String(port), JIRA_DATA_DIR: dataDir, TWG_PATH: fake.path, RAILS_API_URL: `${peer.url}/api` },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (c: Buffer) => (out += c));
  child.stderr.on('data', (c: Buffer) => (out += c));
  const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    return exited;
  };
  t.after(stop);
  for (let i = 0; i < 600 && !out.includes('"listening"'); i++) {
    if (child.exitCode !== null) throw new Error(`the process ended: ${out}`);
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(out.includes('"listening"'), `the process did not start: ${out}`);
  return { base: `http://127.0.0.1:${port}`, child, output: () => out, stop, dataDir };
}

test('U03.9 the real process serves the tab, its script and the API, and stops on SIGTERM', async (t) => {
  const main = await startMain(t);
  const page = await fetch(`${main.base}/jira/`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type') ?? '', /text\/html/);
  const html = await page.text();
  const script = /<script[^>]*type="module"[^>]*src="([^"]+)"/.exec(html)?.[1];
  assert.ok(script?.startsWith('/jira/'), `the script URL is under the base path: ${script}`);
  const js = await fetch(`${main.base}${script}`);
  assert.equal(js.status, 200);
  assert.match(js.headers.get('content-type') ?? '', /javascript/);

  const workflows = (await (await fetch(`${main.base}/jira/api/workflows`)).json()) as object[];
  assert.deepEqual(workflows.map((w) => Object.keys(w).sort()), [['id', 'name'], ['id', 'name']], 'exactly id and name');
  const contexts = (await (await fetch(`${main.base}/jira/api/contexts`)).json()) as object[];
  assert.deepEqual(contexts.map((c) => Object.keys(c).sort()), [['cwd', 'id', 'name'], ['cwd', 'id', 'name', 'personal']]);

  const session = (await (await fetch(`${main.base}/jira/api/session`)).json()) as { views: unknown[] };
  assert.equal(session.views.length, 3);
  assert.equal(await main.stop(), 0, 'SIGTERM ends the process cleanly');
  await assert.rejects(fetch(`${main.base}/jira/`), 'the port is closed');
});

test('U03.9 the real process refuses a foreign Host and Origin, also for the tab', async (t) => {
  const main = await startMain(t);
  const url = new URL(main.base);
  const raw = (pathname: string, headers: Record<string, string>) =>
    new Promise<number>((resolve, reject) => {
      http.get({ host: url.hostname, port: url.port, path: pathname, headers, agent: false }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      }).on('error', reject);
    });
  assert.equal(await raw('/jira/', { host: 'evil.example' }), 403);
  assert.equal(await raw('/jira/api/session', { host: 'evil.example' }), 403);
  assert.equal(await raw('/jira/api/session', { origin: 'http://evil.example' }), 403);
  assert.equal(await raw('/jira/', { host: 'localhost:5173' }), 200, 'the Rails web host (its proxy) is allowed');
});

test('U03.9 ten overlapping view creates in the real process are all kept: one view store serves every request', async (t) => {
  const main = await startMain(t);
  const session = (await (await fetch(`${main.base}/jira/api/session`)).json()) as { account: string; views: { query: unknown }[] };
  const query = session.views[1].query;
  const create = (name: string) =>
    fetch(`${main.base}/jira/api/views`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ account: session.account, view: { name, query } }) });
  const names = Array.from({ length: 10 }, (_, i) => `Overlap ${i}`);
  const answers = await Promise.all(names.map(create));
  assert.deepEqual(answers.map((a) => a.status), names.map(() => 200));
  const after = (await (await fetch(`${main.base}/jira/api/session`)).json()) as { views: { name: string }[] };
  assert.equal(after.views.length, 13);
  assert.deepEqual(names.filter((n) => !after.views.some((v) => v.name === n)), [], 'no create was lost');
});

test('U03.9 the process log holds fixed fields and the startup line only', async (t) => {
  const main = await startMain(t);
  await fetch(`${main.base}/jira/api/session`);
  await fetch(`${main.base}/jira/api/issues`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query: { scope: { kind: 'all' }, relationship: 'creator', sort: 'created', hideFinished: true } }) });
  await main.stop();
  const lines = main.output().split('\n').filter((l) => l.trim().startsWith('{')).map((l) => JSON.parse(l) as Record<string, unknown>);
  assert.ok(lines.some((l) => 'listening' in l));
  for (const line of lines.filter((l) => !('listening' in l))) assert.ok(Object.keys(line).every((k) => ['method', 'route', 'status', 'ms', 'code'].includes(k)), JSON.stringify(line));
  for (const secret of ['acct-fictional', 'Fictional ticket', 'person@example.test', '/home/fictional']) assert.ok(!main.output().includes(secret), secret);
});
