// Starts the dashboard app on an ephemeral loopback port with a fake reader, the real view store on a
// temporary folder and the real Rails list reader against a synthetic peer. Requests go through
// node:http, so a test controls the Host, Origin and content-type headers exactly.

import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import type { AccountTag, JiraReader } from '../src/domain';
import type { LogEntry, RailsReads } from '../src/server/app';
import { parseConfig } from '../src/server/config';
import { parseJson } from '../src/server/json';
import { getRailsList, startRun } from '../src/server/rails';
import { startDashboard } from '../src/server/start';
import { accountTag } from '../src/server/account';
import { createViewStore, type ViewStore } from '../src/server/viewStore';
import { createFakeReader, type FakeReader } from './fakeReader';
import { SITE } from './fakeTwg';
import { railsPeer, type RailsPeer } from './railsPeer';

export interface Answer {
  status: number;
  headers: http.IncomingHttpHeaders;
  text: string;
  /** The body parsed as JSON, or undefined when it is not JSON. */
  json: any;
}

export interface Harness {
  port: number;
  fake: FakeReader;
  logs: LogEntry[];
  /** The Rails peer the default lists and starts go to; undefined when the test gave its own `rails`. */
  peer: RailsPeer | undefined;
  /** The folder the real view store writes to. */
  dataDir: string;
  /** Every answer this harness received, for checks that span a whole test. */
  answers: Answer[];
  /** The account tag of the fake's current login. */
  tag(): AccountTag;
  send(request: Request): Promise<Answer>;
  get(path: string, headers?: Headers): Promise<Answer>;
  post(path: string, body: unknown, headers?: Headers): Promise<Answer>;
  put(path: string, body: unknown, headers?: Headers): Promise<Answer>;
  del(path: string, body: unknown, headers?: Headers): Promise<Answer>;
}

/** A header set to null is not sent. */
export type Headers = Record<string, string | null>;

export interface Request {
  method: string;
  path: string;
  body?: unknown;
  headers?: Headers;
}

export interface HarnessOptions {
  views?: ViewStore;
  rails?: RailsReads;
  /** The peer's answer to `POST /api/runs`. */
  runs?: Parameters<typeof railsPeer>[1]['runs'];
  /** The deadline of a start, in milliseconds. */
  startDeadlineMs?: number;
  dataDir?: string;
  /** Extra environment for the config, such as the REST login and JIRA_VERIFIED_BOARDS. */
  env?: Record<string, string>;
  /** A reader to use instead of the fake one (the fake stays on the harness for its account). */
  reader?: JiraReader;
  now?: () => number;
  ui?: (req: http.IncomingMessage, res: http.ServerResponse) => void;
}

/** Contexts and workflows with extra fields, so a test sees them trimmed. `text` and `steps` are the private ones. */
export const RAILS_CONTEXTS = [
  { id: 'c1', name: 'Context one', cwd: '/work/one', text: 'PRIVATE-CONTEXT-TEXT', createdAt: 'x', updatedAt: 'y' },
  { id: 'c2', name: 'Personal', cwd: '/work/two', text: 'more text', personal: true, tools: [], createdAt: 'x', updatedAt: 'y' },
];
export const RAILS_WORKFLOWS = [
  { id: 'w1', name: 'Workflow one', steps: [{ id: 's1', script: 'PRIVATE-STEP' }], edges: [], version: 1 },
  { id: 'w2', name: 'Workflow two', steps: [], edges: [], version: 1 },
];

export async function startApp(t: TestContext, options: HarnessOptions = {}): Promise<Harness> {
  const dataDir = options.dataDir ?? (await mkdtemp(path.join(os.tmpdir(), 'jira-app-')));
  if (!options.dataDir) t.after(() => rm(dataDir, { recursive: true, force: true }));
  const fake = createFakeReader();
  const logs: LogEntry[] = [];
  const peer = options.rails ? undefined : await railsPeer(t, { contexts: RAILS_CONTEXTS, workflows: RAILS_WORKFLOWS, runs: options.runs });
  const config = parseConfig({
    HOME: '/home/fictional',
    JIRA_PORT: '3101',
    JIRA_DATA_DIR: dataDir,
    ...options.env,
    ...(peer ? { RAILS_API_URL: `${peer.url}/api` } : {}),
  });
  const dashboard = await startDashboard({
    config: { ...config, port: 0 },
    reader: options.reader ?? fake,
    views: options.views ?? createViewStore(dataDir),
    rails: options.rails ?? {
      list: (name, signal) => getRailsList(config.railsApiUrl, name, { signal }),
      start: (input) => startRun(config, input, { deadlineMs: options.startDeadlineMs }),
    },
    log: (entry) => logs.push(entry),
    now: options.now,
    ui: options.ui,
  });
  t.after(() => dashboard.close());

  const answers: Answer[] = [];
  const send = (request: Request) =>
    new Promise<Answer>((resolve, reject) => {
      const text = request.body === undefined ? undefined : typeof request.body === 'string' ? request.body : JSON.stringify(request.body);
      const headers: Record<string, string> = {};
      // node:http sends a DELETE body without a length unless told: a browser's fetch always sends one.
      if (text !== undefined) headers['content-length'] = String(Buffer.byteLength(text));
      if (text !== undefined && request.method !== 'GET') headers['content-type'] = 'application/json';
      for (const [name, value] of Object.entries(request.headers ?? {})) {
        if (value === null) delete headers[name];
        else headers[name] = value;
      }
      const req = http.request({ host: '127.0.0.1', port: dashboard.port, method: request.method, path: request.path, headers, agent: false }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          const answer: Answer = { status: res.statusCode ?? 0, headers: res.headers, text: body, json: parseJson(body) };
          answers.push(answer);
          resolve(answer);
        });
      });
      req.on('error', reject);
      req.end(text);
    });

  const api = (p: string) => `/jira/api/${p}`;
  return {
    port: dashboard.port,
    fake,
    peer,
    logs,
    dataDir,
    answers,
    tag: () => accountTag(SITE, fake.account) as AccountTag,
    send,
    get: (p, headers) => send({ method: 'GET', path: api(p), headers }),
    post: (p, body, headers) => send({ method: 'POST', path: api(p), body, headers }),
    put: (p, body, headers) => send({ method: 'PUT', path: api(p), body, headers }),
    del: (p, body, headers) => send({ method: 'DELETE', path: api(p), body, headers }),
  };
}

