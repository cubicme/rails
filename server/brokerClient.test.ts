import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Assignment, AttemptReport, Catalog, RunnerRequest } from '../shared/broker';
import { BrokerRequestError, createBrokerClient } from './brokerClient';
import { FAKE_CATALOG } from './testing/fakes';

const URL_WITH_SLASH = 'http://127.0.0.1:3002/broker/';
const BASE = 'http://127.0.0.1:3002/broker';

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: unknown;
  redirect?: RequestRedirect;
  signal?: AbortSignal;
}

type Handler = (call: Call) => Response | Promise<Response>;

/** A fetch that records every call and answers with `handler`, which a test may swap. */
function fakeFetch(handler: Handler) {
  const state = { handler, calls: [] as Call[] };
  const fn = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const call: Call = {
      url: String(input),
      method: init.method ?? 'GET',
      headers: Object.fromEntries(new Headers(init.headers).entries()),
      ...(typeof init.body === 'string' ? { body: JSON.parse(init.body) as unknown } : {}),
      ...(init.redirect ? { redirect: init.redirect } : {}),
      ...(init.signal ? { signal: init.signal } : {}),
    };
    state.calls.push(call);
    return state.handler(call);
  };
  return Object.assign(state, { fetch: fn as typeof fetch });
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/** A fetch error as undici raises it when nothing listens on the port. */
function refused(): TypeError {
  const cause = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:3002'), { code: 'ECONNREFUSED' });
  return new TypeError('fetch failed', { cause });
}

/** A clock a test moves by hand. */
function clock(start = Date.parse('2026-11-02T09:00:00.000Z')) {
  const state = { ms: start };
  return Object.assign(state, {
    now: () => new Date(state.ms),
    advance: (ms: number) => {
      state.ms += ms;
    },
  });
}

const catalogA: Catalog = structuredClone(FAKE_CATALOG);
const catalogB: Catalog = { ...structuredClone(FAKE_CATALOG), accounts: [] };

const request: RunnerRequest = { key: 'run-1/0', model: 'opus', effort: 'high', personal: false, needs: ['resume'] };

const runner: Assignment = {
  kind: 'runner',
  runner: {
    assignmentId: 'asg-1',
    key: 'run-1/0',
    harness: 'claude',
    kind: 'claude',
    account: 'claude-work',
    model: 'opus',
    harnessModel: 'claude-opus-5-5',
    effort: 'high',
    driver: 'batch',
    env: {},
    command: { run: 'claude -p {model_args} < "{prompt_file}"', resume: 'claude -p {model_args} --resume "{session}"' },
    modelArgs: "--model 'claude-opus-5-5' --effort high",
    reason: 'preferred: claude on claude-work',
    assignedAt: '2026-11-02T09:00:00.000Z',
  },
};

const none: Assignment = { kind: 'none', reason: 'every account that runs opus is exhausted', retryAt: '2026-11-02T14:00:00.000Z' };

const report: AttemptReport = {
  status: 'failed',
  exitCode: 1,
  failure: { kind: 'capacity', message: 'secret-looking provider text' },
  tokens: { input: 10, output: 5 },
  finishedAt: '2026-11-02T09:05:00.000Z',
};

describe('createBrokerClient', () => {
  it('the catalog is read once and reused within its TTL, then read again', async () => {
    const time = clock();
    const net = fakeFetch(() => json(200, catalogA));
    const client = createBrokerClient(URL_WITH_SLASH, { fetch: net.fetch, now: time.now, catalogTtlMs: 60_000 });

    assert.deepEqual(await client.catalog(), catalogA);
    assert.equal(net.calls.length, 1);
    assert.equal(net.calls[0].url, `${BASE}/catalog`);
    assert.equal(net.calls[0].method, 'GET');

    time.advance(59_999);
    net.handler = () => json(200, catalogB);
    assert.deepEqual(await client.catalog(), catalogA);
    assert.equal(net.calls.length, 1);

    time.advance(1);
    assert.deepEqual(await client.catalog(), catalogB);
    assert.equal(net.calls.length, 2);
  });

  it('a refresh bypasses the TTL and replaces the cached snapshot only on success', async () => {
    const net = fakeFetch(() => json(200, catalogA));
    const client = createBrokerClient(BASE, { fetch: net.fetch });
    assert.deepEqual(await client.catalog(), catalogA);
    net.handler = () => json(503, { error: 'reloading' });
    await assert.rejects(client.catalog({ refresh: true }), /catalog read failed: HTTP 503/);
    assert.deepEqual(await client.catalog(), catalogA);
    net.handler = () => json(200, catalogB);
    const updated = await client.catalog({ refresh: true });
    assert.deepEqual(updated, catalogB);
    updated.models.length = 0;
    assert.deepEqual(await client.catalog(), catalogB);
    assert.equal(net.calls.length, 3);
  });

  it('a refresh after assignment gets a newer snapshot even if an older read finishes last', async () => {
    let finish!: (response: Response) => void;
    const net = fakeFetch(() => new Promise<Response>(resolve => { finish = resolve; }));
    const client = createBrokerClient(BASE, { fetch: net.fetch });
    const older = client.catalog();
    net.handler = () => json(200, catalogB);
    const newer = client.catalog({ refresh: true });
    finish(json(200, catalogA));
    assert.deepEqual(await newer, catalogB);
    assert.deepEqual(await older, catalogA);
    assert.deepEqual(await client.catalog(), catalogB);
    assert.equal(net.calls.length, 2);
  });

  it('two callers during a catalog read share one request, and neither can change the cache', async () => {
    let answer: (r: Response) => void = () => {};
    const net = fakeFetch(() => new Promise<Response>((resolve) => (answer = resolve)));
    const client = createBrokerClient(BASE, { fetch: net.fetch });

    const first = client.catalog();
    const second = client.catalog();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(net.calls.length, 1);
    answer(json(200, catalogA));
    const [a, b] = await Promise.all([first, second]);
    assert.deepEqual(a, catalogA);
    assert.deepEqual(b, catalogA);

    a.models.length = 0;
    assert.deepEqual(await client.catalog(), catalogA);
    assert.equal(net.calls.length, 1);
  });

  it('a failed catalog read throws and keeps the last good catalog until its TTL ends', async () => {
    const time = clock();
    const net = fakeFetch(() => json(200, catalogA));
    const client = createBrokerClient(BASE, { fetch: net.fetch, now: time.now });
    await client.catalog();

    // The broker goes down: the good catalog is still served while its minute lasts.
    net.handler = () => {
      throw refused();
    };
    time.advance(30_000);
    assert.deepEqual(await client.catalog(), catalogA);
    assert.equal(net.calls.length, 1);

    // After the minute a failure throws, and is not cached: the next call asks again.
    time.advance(30_000);
    await assert.rejects(client.catalog(), { message: 'broker: catalog read failed: fetch failed (ECONNREFUSED)' });
    net.handler = () => json(503, { error: 'starting' });
    await assert.rejects(client.catalog(), { message: 'broker: catalog read failed: HTTP 503: starting' });
    net.handler = () => new Response('<html>proxy</html>', { status: 200 });
    await assert.rejects(client.catalog(), { message: 'broker: catalog read failed: the answer is not JSON' });
    net.handler = () => json(200, { models: [] });
    await assert.rejects(client.catalog(), { message: 'broker: catalog read failed: the answer is not a catalog' });
    assert.equal(net.calls.length, 5);

    net.handler = () => json(200, catalogB);
    assert.deepEqual(await client.catalog(), catalogB);
  });

  it('a first catalog read that fails throws, with nothing cached', async () => {
    const net = fakeFetch(() => json(500, { error: 'Internal server error' }));
    const client = createBrokerClient(BASE, { fetch: net.fetch });
    await assert.rejects(client.catalog(), { message: 'broker: catalog read failed: HTTP 500: Internal server error' });
    net.handler = () => json(200, catalogA);
    assert.deepEqual(await client.catalog(), catalogA);
    assert.equal(net.calls.length, 2);
  });

  it("a runner request returns the broker's assignment, runner or none, unchanged", async () => {
    const net = fakeFetch(() => json(200, runner));
    const client = createBrokerClient(URL_WITH_SLASH, { fetch: net.fetch });

    assert.deepEqual(await client.requestRunner(request), runner);
    assert.equal(net.calls[0].url, `${BASE}/runners`);
    assert.equal(net.calls[0].method, 'POST');
    assert.equal(net.calls[0].headers['content-type'], 'application/json');
    assert.equal(net.calls[0].redirect, 'error');
    assert.deepEqual(net.calls[0].body, request);

    net.handler = () => json(200, none);
    assert.deepEqual(await client.requestRunner({ ...request, key: 'run-1/1' }), none);
  });

  it('a refused runner request carries every problem the broker listed', async () => {
    const problems = ['model must be one of: fable, opus, gpt-6-astra, gpt-6-luna (got "gpt-4")', 'effort must be one of: low, medium, high'];
    const net = fakeFetch(() => json(400, { error: 'Invalid runner request', problems }));
    const client = createBrokerClient(BASE, { fetch: net.fetch });

    const err = await client.requestRunner({ ...request, model: 'gpt-4' }).then(
      () => assert.fail('expected the request to be refused'),
      (e: unknown) => e,
    );
    assert.ok(err instanceof BrokerRequestError);
    assert.equal(err.message, 'Invalid runner request');
    assert.deepEqual(err.problems, problems);

    // A refusal without a list still carries an (empty) list.
    net.handler = () => json(400, { error: 'Request body must be a JSON object' });
    await assert.rejects(client.requestRunner(request), (e: unknown) => {
      assert.ok(e instanceof BrokerRequestError);
      assert.deepEqual(e.problems, []);
      return true;
    });
  });

  it('a runner answer without the fields the engine uses fails the request with a message naming the key', async () => {
    const good = runner.kind === 'runner' ? runner.runner : assert.fail('runner fixture');
    const broken: unknown[] = [
      {},
      { ...good, assignmentId: undefined },
      { ...good, harness: 7 },
      { ...good, kind: 'gemini' },
      { ...good, account: null },
      { ...good, model: undefined },
      { ...good, harnessModel: undefined },
      { ...good, driver: 'tmux' },
      { ...good, env: 'CLAUDE_CONFIG_DIR=/x' },
      { ...good, env: { CLAUDE_CONFIG_DIR: 1 } },
      { ...good, command: { resume: 'x {session}' } },
      { ...good, command: { run: 'x', resume: 3 } },
      { ...good, modelArgs: undefined },
      { ...good, reason: undefined },
      { ...good, key: undefined },
      { ...good, assignedAt: undefined },
      { ...good, assignedAt: 'yesterday' },
      { ...good, assignedAt: '2026-02-30T09:00:00.000Z' },
      'runner',
    ];
    const net = fakeFetch(() => json(200, runner));
    const client = createBrokerClient(BASE, { fetch: net.fetch });
    for (const body of broken) {
      net.handler = () => json(200, { kind: 'runner', runner: body });
      await assert.rejects(
        client.requestRunner(request),
        { message: 'broker: request for runner run-1/0 failed: the answer is not a runner' },
        JSON.stringify(body),
      );
    }
    // A runner without a resume template, or with fields the contract does not name, is passed on as given.
    const { resume: _resume, ...noResume } = good.command;
    const lean = { kind: 'runner', runner: { ...good, command: noResume, extra: 'kept' } };
    net.handler = () => json(200, lean);
    assert.deepEqual(await client.requestRunner(request), lean);
  });

  it('a none whose retryAt is not a time is no assignment; a none with a time or without one is passed on', async () => {
    const net = fakeFetch(() => json(200, none));
    const client = createBrokerClient(BASE, { fetch: net.fetch });
    assert.deepEqual(await client.requestRunner(request), none);
    const { retryAt: _retryAt, ...permanent } = none;
    net.handler = () => json(200, permanent);
    assert.deepEqual(await client.requestRunner(request), permanent);
    for (const retryAt of ['soon', 1797280200, '2026-11-02T14:00:00Z', '2026-13-02T14:00:00.000Z', null]) {
      net.handler = () => json(200, { ...none, retryAt });
      await assert.rejects(
        client.requestRunner(request),
        { message: 'broker: request for runner run-1/0 failed: the answer is not an assignment' },
        JSON.stringify(retryAt),
      );
    }
  });

  it('a broker that cannot be reached fails the request with a message naming the key', async () => {
    const net = fakeFetch(() => {
      throw refused();
    });
    const client = createBrokerClient(BASE, { fetch: net.fetch });
    await assert.rejects(client.requestRunner(request), (e: unknown) => {
      assert.ok(e instanceof Error && !(e instanceof BrokerRequestError));
      assert.equal(e.message, 'broker: request for runner run-1/0 failed: fetch failed (ECONNREFUSED)');
      return true;
    });
  });

  it('a broker error, an answer that is not JSON or not an assignment fails the request with a message naming the key', async () => {
    const net = fakeFetch(() => json(500, { error: 'Internal server error' }));
    const client = createBrokerClient(BASE, { fetch: net.fetch });
    await assert.rejects(client.requestRunner(request), {
      message: 'broker: request for runner run-1/0 failed: HTTP 500: Internal server error',
    });
    net.handler = () => new Response('Bad Gateway', { status: 502 });
    await assert.rejects(client.requestRunner(request), { message: 'broker: request for runner run-1/0 failed: HTTP 502' });
    net.handler = () => new Response('not json', { status: 200 });
    await assert.rejects(client.requestRunner(request), {
      message: 'broker: request for runner run-1/0 failed: the answer is not JSON',
    });
    net.handler = () => json(200, { kind: 'maybe' });
    await assert.rejects(client.requestRunner(request), {
      message: 'broker: request for runner run-1/0 failed: the answer is not an assignment',
    });
    net.handler = () => new Response('oops', { status: 400 });
    await assert.rejects(client.requestRunner(request), (e: unknown) => {
      assert.ok(e instanceof Error && !(e instanceof BrokerRequestError));
      assert.equal(e.message, 'broker: request for runner run-1/0 failed: HTTP 400');
      return true;
    });
  });

  it('a report that the broker refuses is logged once and never throws', async () => {
    const lines: string[] = [];
    const net = fakeFetch(() => json(404, { error: 'Runner asg/9 not found' }));
    const client = createBrokerClient(URL_WITH_SLASH, { fetch: net.fetch, log: (line) => lines.push(line) });

    assert.equal(await client.report('asg/9', report), undefined);
    assert.equal(net.calls[0].url, `${BASE}/runners/asg%2F9/report`);
    assert.equal(net.calls[0].method, 'POST');
    assert.deepEqual(net.calls[0].body, report);
    assert.deepEqual(lines, ['[broker] report for asg/9 failed: HTTP 404: Runner asg/9 not found']);

    net.handler = () => {
      throw refused();
    };
    await client.report('asg-2', report);
    assert.deepEqual(lines.slice(1), ['[broker] report for asg-2 failed: fetch failed (ECONNREFUSED)']);

    // A 200 is not the 204 the contract promises.
    net.handler = () => json(200, {});
    await client.report('asg-3', report);
    assert.deepEqual(lines.slice(2), ['[broker] report for asg-3 failed: HTTP 200']);

    // An accepted report logs nothing; no line ever quotes the report.
    net.handler = () => new Response(null, { status: 204 });
    await client.report('asg-4', report);
    assert.equal(lines.length, 3);
    assert.ok(lines.every((line) => !line.includes('secret-looking')));
  });

  it('a slow broker is cut at the timeout', async () => {
    const lines: string[] = [];
    // Never answers, and ignores the abort: only the client's own timer can end the wait.
    const net = fakeFetch(() => new Promise<Response>(() => {}));
    const client = createBrokerClient(BASE, { fetch: net.fetch, timeoutMs: 20, log: (line) => lines.push(line) });

    const started = Date.now();
    await assert.rejects(client.requestRunner(request), {
      message: 'broker: request for runner run-1/0 failed: no answer within 20 ms',
    });
    assert.ok(Date.now() - started < 1_000);
    assert.equal(net.calls[0].signal?.aborted, true);

    await assert.rejects(client.catalog(), { message: 'broker: catalog read failed: no answer within 20 ms' });
    await client.report('asg-1', report);
    assert.deepEqual(lines, ['[broker] report for asg-1 failed: no answer within 20 ms']);

    // A fetch that honours the abort rejects with the abort reason; the message is the same.
    net.handler = (call) =>
      new Promise<Response>((_resolve, reject) => {
        call.signal?.addEventListener('abort', () => reject(call.signal?.reason));
      });
    await assert.rejects(client.requestRunner(request), {
      message: 'broker: request for runner run-1/0 failed: no answer within 20 ms',
    });
  });

  it('a body that arrives too slowly is cut at the timeout too', async () => {
    const net = fakeFetch(
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"kind":'));
              // never closes
            },
          }),
          { status: 200 },
        ),
    );
    const client = createBrokerClient(BASE, { fetch: net.fetch, timeoutMs: 20 });
    await assert.rejects(client.requestRunner(request), {
      message: 'broker: request for runner run-1/0 failed: no answer within 20 ms',
    });
  });
});
