// A stand-in for the twg executable. Each fake lives in its own temporary directory with a scenario:
// a CommonJS function of (args, helpers) that writes what twg would write and sets the exit code.
// Every call appends its argv, environment and pid to calls.jsonl, so a test can read what reached
// the child. All tickets and accounts here are fictional.

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { SITE } from '../src/server/config';

export { SITE };

/** The fictional projects a fake site shows to its account by default. */
export const VISIBLE_PROJECTS = ['AJNOW', 'OTHER', 'UMP'];

/** A scenario where `twg user get` answers with the fictional account and every search runs `search`. */
export const signedIn = (search: string) => `(args, h) => args[0] === 'user' ? h.emit(h.me('acct-fictional-1')) : ${search}`;

/** Like signedIn, and `jira space query` lists these projects through the real paging arguments. */
export const world = (search: string, projects: readonly string[] = VISIBLE_PROJECTS) =>
  `(args, h) => args[0] === 'user' ? h.emit(h.me('acct-fictional-1')) : args[1] === 'space' ? h.emit(h.spaces(${JSON.stringify(projects)}, args)) : ${search}`;

/** Like signedIn, and `jira board query` lists these boards through the real paging arguments. */
export const withBoards = (boards: ReadonlyArray<{ id: number; name: string; type: string; key?: string }>, search = `h.emit(h.page([], false))`) =>
  `(args, h) => args[0] === 'user' ? h.emit(h.me('acct-fictional-1')) : args[1] === 'board' ? h.emit(h.boards(${JSON.stringify(boards)}, args)) : ${search}`;

export interface Call {
  args: string[];
  env: Record<string, string>;
  pid: number;
}

export interface FakeTwg {
  /** Absolute path of the executable. */
  path: string;
  dir: string;
  calls(): Call[];
  /** Replace the scenario between calls. */
  scenario(source: string): void;
}

const LIB = String.raw`
const SITE = ${JSON.stringify(SITE)};
const emit = (value, code = 0) => {
  process.stdout.write(typeof value === 'string' ? value : JSON.stringify(value));
  process.exitCode = code;
};
const me = (accountId) => ({
  apiVersion: 'v2', command: 'user.get', request: { accountId: null },
  data: { accountId, name: 'Fictional Person', email: 'person@example.test', nickname: 'fp' }, meta: {},
});
const issue = (n, over = {}) => ({
  expand: '', id: String(10000 + n), self: 'https://api.atlassian.com/ex/jira/x/rest/api/3/issue/' + (10000 + n),
  key: 'UMP-' + n, summary: 'Fictional ticket ' + n,
  status: { name: 'In Progress', id: '3', statusCategory: { key: 'indeterminate', name: 'In Progress' } },
  resolution: null,
  created: new Date(Date.UTC(2026, 0, 1) + (1000 - n) * 3600e3).toISOString().replace('Z', '+0000'),
  updated: new Date(Date.UTC(2026, 1, 1) + (1000 - n) * 3600e3).toISOString().replace('Z', '+0000'),
  creator: { accountId: 'acct-fictional-1' },
  url: 'https://' + SITE + '/browse/UMP-' + n,
  ...over,
});
const page = (issues, next, site = SITE) => ({
  apiVersion: 'v2', command: 'jira.workitem.query',
  request: { jql: 'x', site, maxResults: issues.length, fields: [] },
  data: { issues },
  ...(next === undefined ? {} : { pageInfo: next ? { hasNextPage: true, nextCursor: next } : { hasNextPage: false } }),
  meta: {},
});
const spaces = (keys, args) => {
  const start = Number(arg(args, '--start-at') || 0);
  const limit = Number(arg(args, '--limit') || 50);
  return {
    apiVersion: 'v2', command: 'jira.space.query', request: { site: SITE, maxResults: limit },
    data: {
      projects: keys.slice(start, start + limit).map((key, i) => ({ id: String(20000 + start + i), key, name: key + ' project' })),
      total: keys.length, startAt: start, maxResults: limit, isLast: start + limit >= keys.length,
    },
    meta: {},
  };
};
// A page of jira board query, with the paging arguments the reader sends (--start-at, --max-results).
const boards = (list, args) => {
  const start = Number(arg(args, '--start-at') || 0);
  const limit = Number(arg(args, '--max-results') || 50);
  return {
    apiVersion: 'v2', command: 'jira.board.query', request: { site: SITE },
    data: {
      boards: list.slice(start, start + limit).map((b) => ({
        id: b.id, self: 'https://api.atlassian.com/x', name: b.name, type: b.type, isPrivate: false,
        ...(b.key ? { location: { projectId: 1, displayName: b.key, projectName: b.key, projectKey: b.key, projectTypeKey: 'software', name: b.key } } : {}),
      })),
      total: list.length, startAt: start, maxResults: limit, isLast: start + limit >= list.length,
    },
    meta: {},
  };
};
const fail = (statusCode, code, message, exit = 1) =>
  emit({ ok: false, error: { code, kind: 'twg', statusCode, message, feedback: { url: 'https://example.test/?email=person%40example.test' } } }, exit);
const arg = (args, name) => { const hit = args.find((a) => a.startsWith(name + '=')); return hit && hit.slice(name.length + 1); };
const hang = () => setInterval(() => {}, 1000);
// Run the callback once as many search children as project-list children have recorded their call. The
// parent aborts the search the moment the project list answers, so a test that needs the search child to
// exist makes the list wait for it. A list child has recorded its own call already, so it counts itself.
const afterSearchStarted = (then) => {
  const file = require('node:path').join(__dirname, 'calls.jsonl');
  const started = () => {
    try {
      const lines = require('node:fs').readFileSync(file, 'utf8').split('\n');
      lines.pop();
      const count = (word) => lines.filter((line) => JSON.parse(line).args[1] === word).length;
      return count('workitem') >= count('space');
    } catch {
      return false;
    }
  };
  const poll = () => (started() ? then() : setTimeout(poll, 10));
  poll();
};
module.exports = { SITE, emit, me, issue, page, spaces, boards, fail, arg, hang, afterSearchStarted };
`;

export async function fakeTwg(t: TestContext, source: string, dirName = 'fake twg'): Promise<FakeTwg> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'jira-twg-'));
  // A child the test did not wait for may still be writing its call record: retry the removal.
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const dir = path.join(root, dirName);
  mkdirSync(dir);
  const bin = path.join(dir, 'twg');
  writeFileSync(path.join(dir, 'lib.cjs'), LIB);
  writeFileSync(
    bin,
    `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
// Load the scenario before recording the call: a test that rewrites the scenario as soon as it sees the
// call must not change what this child runs.
const scenario = require(path.join(__dirname, 'scenario.cjs'));
const lib = require(path.join(__dirname, 'lib.cjs'));
fs.appendFileSync(path.join(__dirname, 'calls.jsonl'), JSON.stringify({ args, env: process.env, pid: process.pid }) + '\\n');
scenario(args, lib);
`,
  );
  chmodSync(bin, 0o755);
  const fake: FakeTwg = {
    path: bin,
    dir,
    calls: () => {
      const file = path.join(dir, 'calls.jsonl');
      if (!existsSync(file)) return [];
      // A child may still be appending: keep only records that end in a newline.
      const lines = readFileSync(file, 'utf8').split('\n');
      lines.pop();
      return lines.map((line) => JSON.parse(line) as Call);
    },
    scenario: (src) => writeFileSync(path.join(dir, 'scenario.cjs'), `module.exports = ${src};\n`),
  };
  fake.scenario(source);
  return fake;
}

async function waitFor<T>(probe: () => T, done: (value: T) => boolean, ms: number): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = probe();
    if (done(value) || Date.now() > end) return value;
    await delay(20);
  }
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Wait until a process has exited. False when it is still running at the deadline. */
export const gone = async (pid: number, ms = 3000): Promise<boolean> => !(await waitFor(() => alive(pid), (a) => !a, ms));

/** Wait until the fake has recorded at least n calls. */
export const calledTimes = (fake: FakeTwg, n: number, ms = 3000): Promise<Call[]> => waitFor(fake.calls, (calls) => calls.length >= n, ms);
