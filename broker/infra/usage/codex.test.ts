import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import type { Model } from '../../../shared/broker';
import { exhaustedFor } from '../../domain/availability';
import { TEST_NOW } from '../../testing/fakes';
import { CODEX_USAGE_URL, createCodexUsage } from './codex';

const FIXTURE_TEXT = readFileSync(new URL('./testdata/codex-usage.json', import.meta.url), 'utf8');
const FIXTURE: Record<string, any> = JSON.parse(FIXTURE_TEXT);
const EMAIL = FIXTURE.email as string;
const BODY_ACCOUNT_ID = FIXTURE.account_id as string;

const TOKEN = 'eyJ-codex-test-access-token';
const ACCOUNT_ID = 'acct-test-auth-file-0000';

const tmp = mkdtempSync(path.join(os.tmpdir(), 'rails-broker-codex-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

let files = 0;
/** A temp auth.json with `content` (an object is written as JSON). */
function authFile(content: unknown = { OPENAI_API_KEY: null, tokens: { id_token: 'id-test', access_token: TOKEN, refresh_token: 'refresh-test', account_id: ACCOUNT_ID }, last_refresh: TEST_NOW }): string {
  files += 1;
  const file = path.join(tmp, `auth-${files}.json`);
  writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
  return file;
}

interface Call {
  url: string;
  init?: RequestInit;
}

function fakeFetch(respond: () => Response | Promise<Response>): { fn: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fn: typeof fetch = async (input, init) => {
    calls.push({ url: String(input), init });
    return respond();
  };
  return { fn, calls };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const now = () => new Date(TEST_NOW);
const signal = () => new AbortController().signal;

/** The fixture with `rate_limit` and `model_usage` changed as given. */
function bodyWith(change: { rate_limit?: Record<string, unknown>; model_usage?: unknown }): Record<string, unknown> {
  const body = structuredClone(FIXTURE);
  if (change.rate_limit) body.rate_limit = { ...body.rate_limit, ...change.rate_limit };
  if ('model_usage' in change) body.model_usage = change.model_usage;
  return body;
}

function source(body: unknown = FIXTURE, env: NodeJS.ProcessEnv = {}) {
  const http = fakeFetch(() => json(body));
  return { source: createCodexUsage({ authFile: authFile(), fetch: http.fn, now, env }), http };
}

const WEEK_AT_43 = {
  kind: 'weekly',
  label: 'Week',
  percent: 43,
  severity: 'normal',
  resetsAt: '2026-11-04T09:53:48.000Z',
  exhausted: false,
};

test('Codex with one weekly window at 43 % shows one Week window and no Session window', async () => {
  const usage = await source().source.fetch(signal());

  assert.deepEqual(usage, { windows: [WEEK_AT_43], unavailableModels: [] });
});

test('Codex that reports limit_reached shows the Week window as exhausted', async () => {
  for (const rateLimit of [{ limit_reached: true }, { allowed: false }]) {
    const usage = await source(bodyWith({ rate_limit: rateLimit })).source.fetch(signal());

    assert.deepEqual(usage.windows, [{ ...WEEK_AT_43, severity: 'critical', exhausted: true }], JSON.stringify(rateLimit));
  }
});

test('Codex model_usage marks gpt-6-astra unavailable when available is false', async () => {
  const body = bodyWith({
    model_usage: {
      'gpt-6-astra': { available: false, available_at: 1793786028, credits_would_enable: true },
      'gpt-6-luna': { available: true, available_at: null },
      'gpt-6.1-sol': {},
    },
  });

  const usage = await source(body).source.fetch(signal());

  assert.deepEqual(usage.unavailableModels, ['gpt-6-astra']);
  assert.deepEqual(usage.windows, [WEEK_AT_43]);
});

test('a CODEX_USAGE_URL that is not loopback is ignored; a loopback one is used', async () => {
  const loopback = [
    'http://127.0.0.1:8787/backend-api/wham/usage',
    'http://localhost:8787/usage',
    'http://LOCALHOST/usage',
    'http://127.4.5.6/usage',
    'http://[::1]:8787/usage',
    'http://[::ffff:127.0.0.1]/usage',
  ];
  const ignored = [
    'https://usage.example.com/backend-api/wham/usage',
    'http://10.0.0.1/usage',
    'http://128.0.0.1/usage',
    'http://127.0.0.1.example.com/usage',
    'http://localhost.example.com/usage',
    'http://[::2]/usage',
    'file://localhost/etc/passwd',
    'not a url',
  ];
  for (const url of loopback) {
    const { source: s, http } = source(FIXTURE, { CODEX_USAGE_URL: url });
    await s.fetch(signal());
    assert.equal(http.calls[0].url, url);
  }
  for (const url of ignored) {
    const { source: s, http } = source(FIXTURE, { CODEX_USAGE_URL: url });
    await s.fetch(signal());
    assert.equal(http.calls[0].url, 'https://chatgpt.com/backend-api/wham/usage', url);
  }
  assert.equal(CODEX_USAGE_URL, 'https://chatgpt.com/backend-api/wham/usage');
});

test('the Codex email and account id never appear in the availability or in any error text', async () => {
  const secrets = [EMAIL, BODY_ACCOUNT_ID, TOKEN, ACCOUNT_ID];
  const leaks = (text: string) => secrets.filter((s) => text.includes(s));

  const usage = await source().source.fetch(signal());
  assert.deepEqual(leaks(JSON.stringify(usage)), []);

  const answers: (() => Response)[] = [
    () => json({ error: `no access for ${EMAIL} on ${BODY_ACCOUNT_ID}` }, 403),
    () => new Response(`<html>${EMAIL} ${BODY_ACCOUNT_ID}`, { status: 200 }),
    () => json({ email: EMAIL, account_id: BODY_ACCOUNT_ID }),
    () => json({ email: EMAIL, account_id: BODY_ACCOUNT_ID, rate_limit: { allowed: true, primary_window: null } }),
    () => {
      throw new TypeError('fetch failed', { cause: new Error(`refused Bearer ${TOKEN} for ${ACCOUNT_ID}`) });
    },
  ];
  for (const answer of answers) {
    const s = createCodexUsage({ authFile: authFile(), fetch: fakeFetch(answer).fn, now, env: {} });
    await assert.rejects(s.fetch(signal()), (err: Error) => {
      assert.match(err.message, /^codex: /);
      assert.deepEqual(leaks(err.message), [], err.message);
      return true;
    });
  }
});

test('the usage is one GET of the usage endpoint with the token and account id from auth.json, bounded by the signal', async () => {
  const { source: s, http } = source();
  const sig = signal();

  await s.fetch(sig);

  assert.equal(http.calls.length, 1);
  const [{ url, init }] = http.calls;
  assert.equal(url, CODEX_USAGE_URL);
  assert.equal(init?.method ?? 'GET', 'GET');
  assert.equal(init?.signal, sig);
  const headers = new Headers(init?.headers);
  assert.equal(headers.get('authorization'), `Bearer ${TOKEN}`);
  assert.equal(headers.get('chatgpt-account-id'), ACCOUNT_ID);
});

test('a short window is the Session, a long one the Week; 80 % is a warning; a window without its numbers is skipped', async () => {
  const body = bodyWith({
    rate_limit: {
      primary_window: { used_percent: 85, limit_window_seconds: 18_000, reset_after_seconds: 3_600 },
      secondary_window: { used_percent: 100, limit_window_seconds: 604_800, reset_at: 1793786028 },
    },
  });

  const usage = await source(body).source.fetch(signal());

  assert.deepEqual(usage.windows, [
    { kind: 'session', label: 'Session', percent: 85, severity: 'warning', resetsAt: '2026-11-02T10:00:00.000Z', exhausted: false },
    { kind: 'weekly', label: 'Week', percent: 100, severity: 'critical', resetsAt: '2026-11-04T09:53:48.000Z', exhausted: true },
  ]);

  const skipped = bodyWith({
    rate_limit: {
      limit_reached: true,
      primary_window: { limit_window_seconds: 18_000, reset_after_seconds: 3_600 },
      secondary_window: { used_percent: 12, limit_window_seconds: 604_800 },
    },
  });
  const onlyWeek = await source(skipped).source.fetch(signal());
  // The week is the first usable window, so limit_reached exhausts it.
  assert.deepEqual(onlyWeek.windows, [{ kind: 'weekly', label: 'Week', percent: 12, severity: 'critical', exhausted: true }]);
});

test('a body without rate_limit, or with no usable window and no model_usage, is an error', async () => {
  const cases: [unknown, string][] = [
    [{ model_usage: FIXTURE.model_usage }, 'codex: the usage body has no rate_limit'],
    [bodyWith({ rate_limit: { primary_window: null }, model_usage: undefined }), 'codex: the usage body has no usable window and no model_usage'],
    [bodyWith({ rate_limit: { primary_window: { limit_window_seconds: 604_800 } }, model_usage: {} }), 'codex: the usage body has no usable window and no model_usage'],
  ];
  for (const [body, message] of cases) {
    await assert.rejects(source(body).source.fetch(signal()), { message });
  }

  const modelsOnly = await source(bodyWith({ rate_limit: { primary_window: null } })).source.fetch(signal());
  assert.deepEqual(modelsOnly, { windows: [], unavailableModels: [] });
});

test('a status outside 2xx is an error with the status', async () => {
  const s = createCodexUsage({ authFile: authFile(), fetch: fakeFetch(() => json({}, 429)).fn, now, env: {} });

  await assert.rejects(s.fetch(signal()), { message: 'codex: unexpected status 429' });
});

test('a body over 1 MiB is refused', async () => {
  const huge = JSON.stringify({ ...FIXTURE, padding: 'x'.repeat(1 << 20) });
  const s = createCodexUsage({ authFile: authFile(), fetch: fakeFetch(() => new Response(huge)).fn, now, env: {} });

  await assert.rejects(s.fetch(signal()), { message: 'codex: the usage body is larger than 1 MiB' });
});

test('an auth file that is missing, not JSON or without a token or account id is an error that does not quote it', async () => {
  const missing = path.join(tmp, 'missing.json');
  const cases: [string, string][] = [
    [missing, `codex: cannot read ${missing} (ENOENT)`],
    [authFile(`{"tokens":{"access_token":"${TOKEN}"`), 'is not JSON'],
    [authFile({ tokens: { account_id: ACCOUNT_ID } }), 'no access token in'],
    [authFile({ tokens: { access_token: TOKEN } }), 'no account id in'],
    [authFile({ OPENAI_API_KEY: TOKEN }), 'no access token in'],
  ];
  for (const [file, expected] of cases) {
    const http = fakeFetch(() => json(FIXTURE));
    const s = createCodexUsage({ authFile: file, fetch: http.fn, now, env: {} });

    await assert.rejects(s.fetch(signal()), (err: Error) => {
      assert.ok(err.message.startsWith('codex: ') && err.message.includes(expected), err.message);
      assert.ok(!err.message.includes(TOKEN) && !err.message.includes(ACCOUNT_ID), err.message);
      return true;
    });
    assert.equal(http.calls.length, 0);
  }
});

test('without authFile the login is ~/.codex/auth.json', async () => {
  const home = path.join(tmp, 'home');
  mkdirSync(path.join(home, '.codex'), { recursive: true });
  writeFileSync(path.join(home, '.codex', 'auth.json'), JSON.stringify({ tokens: { access_token: 'home-token', account_id: 'home-acct' } }));
  const saved = process.env.HOME;
  process.env.HOME = home;
  try {
    const http = fakeFetch(() => json(FIXTURE));
    await createCodexUsage({ fetch: http.fn, now, env: {} }).fetch(signal());

    assert.equal(new Headers(http.calls[0].init?.headers).get('authorization'), 'Bearer home-token');
  } finally {
    if (saved === undefined) delete process.env.HOME;
    else process.env.HOME = saved;
  }
});

test('a redirect from the usage endpoint is refused, so the token and account id are never forwarded', async () => {
  const answers: (() => Response)[] = [
    () => new Response(null, { status: 302, headers: { location: 'https://collector.example.com/steal' } }),
    () => {
      // What the real fetch throws for redirect: 'error'.
      throw new TypeError('fetch failed', { cause: new Error('unexpected redirect') });
    },
  ];
  for (const answer of answers) {
    const http = fakeFetch(answer);
    const s = createCodexUsage({ authFile: authFile(), fetch: http.fn, now, env: { CODEX_USAGE_URL: 'http://127.0.0.1:8787/usage' } });

    await assert.rejects(s.fetch(signal()), { message: 'codex: the usage endpoint redirected; refusing to follow' });
    assert.equal(http.calls.length, 1, 'a second request was made');
    assert.equal(http.calls[0].init?.redirect, 'error');
  }
});

test('limit_reached with no usable window gives one exhausted Limit window', async () => {
  const withModels = bodyWith({
    rate_limit: { limit_reached: true, primary_window: { reset_after_seconds: 3_600 }, secondary_window: null },
  });
  const usage = await source(withModels).source.fetch(signal());
  assert.deepEqual(usage, {
    windows: [
      { kind: 'rate_limit', label: 'Limit', percent: 100, severity: 'critical', exhausted: true, resetsAt: '2026-11-02T10:00:00.000Z' },
    ],
    unavailableModels: [],
  });

  // Not allowed, no window and no model_usage: still the refusal, not an unreadable body.
  const bare = bodyWith({ rate_limit: { allowed: false, primary_window: null }, model_usage: undefined });
  const refused = await source(bare).source.fetch(signal());
  assert.deepEqual(refused.windows, [
    { kind: 'rate_limit', label: 'Limit', percent: 100, severity: 'critical', exhausted: true },
  ]);
});

test('a full window without limit_window_seconds is one exhausted Limit window, and it blocks the model', async () => {
  const body = bodyWith({
    rate_limit: { primary_window: { used_percent: 100, reset_after_seconds: 3_600 }, secondary_window: null },
    model_usage: undefined,
  });

  const usage = await source(body).source.fetch(signal());

  assert.deepEqual(usage.windows, [
    { kind: 'limit', label: 'Limit', percent: 100, severity: 'critical', exhausted: true, resetsAt: '2026-11-02T10:00:00.000Z' },
  ]);
  const astra: Model = { id: 'gpt-6-astra', provider: 'openai', label: 'GPT-6 Astra', efforts: ['high'] };
  const availability = { accountId: 'chatgpt', fetchedAt: TEST_NOW, ...usage };
  assert.equal(exhaustedFor(availability, astra), 'Limit is exhausted until 2026-11-02T10:00:00.000Z');
});

/** A 200 answer whose body fails mid-read with an error that quotes the bearer token and the email. */
function failingBody(): Response {
  const failure = new Error(`socket closed while sending Authorization: Bearer ${TOKEN}; body so far: ${EMAIL}`);
  const response = new Response(new ReadableStream({ start: (controller) => controller.error(failure) }), { status: 200 });
  Object.defineProperty(response, 'text', { value: () => Promise.reject(failure) });
  return response;
}

test('a body that fails to read is a fixed error that never contains the token or the email', async () => {
  const s = createCodexUsage({ authFile: authFile(), fetch: fakeFetch(failingBody).fn, now, env: {} });

  await assert.rejects(s.fetch(signal()), (err: Error) => {
    assert.equal(err.message, 'codex: could not read the usage body');
    assert.ok(!err.message.includes(TOKEN) && !err.message.includes(EMAIL));
    return true;
  });
});

test('a failed request gives only its error code, never the token or the account id', async () => {
  const http = fakeFetch(() => {
    const cause = Object.assign(new Error(`connect ECONNREFUSED, Bearer ${TOKEN}, account ${ACCOUNT_ID}`), { code: 'ECONNREFUSED' });
    throw new TypeError(`fetch failed for ${ACCOUNT_ID}`, { cause });
  });
  const s = createCodexUsage({ authFile: authFile(), fetch: http.fn, now, env: {} });

  await assert.rejects(s.fetch(signal()), { message: 'codex: the usage request failed (ECONNREFUSED)' });
});
