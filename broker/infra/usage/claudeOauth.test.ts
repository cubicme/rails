import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { Model } from '../../../shared/broker';
import { exhaustedFor } from '../../domain/availability';
import { TEST_NOW } from '../../testing/fakes';
import { CLAUDE_USAGE_URL, createClaudeOauthUsage } from './claudeOauth';
import type { Keychain } from './keychain';

const FIXTURE: { limits: Record<string, unknown>[] } = JSON.parse(
  readFileSync(new URL('./testdata/claude-usage.json', import.meta.url), 'utf8'),
);
const fable: Model = { id: 'fable', provider: 'anthropic', label: 'Fable', efforts: ['high'] };
const opus: Model = { id: 'opus', provider: 'anthropic', label: 'Opus', efforts: ['high'] };

const WORK_TOKEN = 'sk-ant-oat-work-test-token';
const PERSONAL_TOKEN = 'sk-ant-oat-personal-test-token';
const LATER = Date.parse('2026-11-02T12:00:00.000Z');
const now = () => new Date(TEST_NOW);

function credential(oauth: Record<string, unknown>): string {
  return JSON.stringify({ claudeAiOauth: { refreshToken: 'sk-ant-ort-test-refresh', scopes: ['user:inference'], ...oauth } });
}

/** A keychain with one item per service; reading another service fails like `security` does. */
function fakeKeychain(items: Record<string, string>): Keychain & { services: string[] } {
  const services: string[] = [];
  return {
    services,
    async read(service) {
      services.push(service);
      const item = items[service];
      if (item === undefined) throw new Error('read keychain: security: The specified item could not be found in the keychain.');
      return item;
    },
  };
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

/** The default (work) login with a valid token, answering `body`. */
function workSource(body: unknown = FIXTURE, keychain = fakeKeychain({ 'Claude Code-credentials': credential({ accessToken: WORK_TOKEN, expiresAt: LATER }) })) {
  const http = fakeFetch(() => json(body));
  const source = createClaudeOauthUsage({ keychain, fetch: http.fn, now });
  return { source, http, keychain };
}

const signal = () => new AbortController().signal;

test('the work Claude login at its 5h limit shows a critical, exhausted Session window and a Week window with room', async () => {
  const { source } = workSource();

  const usage = await source.fetch(signal());

  assert.deepEqual(usage, {
    windows: [
      {
        kind: 'session',
        label: 'Session',
        percent: 100,
        severity: 'critical',
        resetsAt: '2026-11-02T10:10:00.246246+00:00',
        exhausted: true,
      },
      {
        kind: 'weekly_all',
        label: 'Week',
        percent: 21,
        severity: 'normal',
        resetsAt: '2026-11-05T15:00:00.246273+00:00',
        exhausted: false,
      },
      {
        kind: 'weekly_scoped',
        label: 'Week (Fable)',
        percent: 28,
        severity: 'normal',
        resetsAt: '2026-11-05T15:00:00.246451+00:00',
        exhausted: false,
        scopeModel: 'Fable',
      },
    ],
    unavailableModels: [],
  });
});

test('the Fable week is a scoped window that names Fable, so an opus step is not blocked by it', async () => {
  const [session, week, fableWeek] = FIXTURE.limits;
  const body = {
    limits: [
      { ...session, percent: 40, severity: 'normal' },
      week,
      { ...fableWeek, percent: 100, severity: 'critical' },
    ],
  };
  const { source } = workSource(body);

  const usage = await source.fetch(signal());
  const availability = { accountId: 'claude-work', fetchedAt: TEST_NOW, ...usage };

  const scoped = usage.windows.find((w) => w.kind === 'weekly_scoped');
  assert.equal(scoped?.scopeModel, 'Fable');
  assert.equal(scoped?.exhausted, true);
  assert.equal(exhaustedFor(availability, opus), undefined);
  assert.equal(exhaustedFor(availability, fable), 'Week (Fable) is exhausted until 2026-11-05T15:00:00.246451+00:00');
});

test('only a limit at 100 % is exhausted; is_active marks the leading window, not a full one', async () => {
  const { source } = workSource({
    limits: [
      { kind: 'session', percent: 82, severity: 'warning', resets_at: '2026-11-02T10:10:00+00:00', scope: null, is_active: true },
      { kind: 'weekly_all', percent: 28, severity: 'normal', resets_at: '2026-11-05T15:00:00+00:00', scope: null, is_active: true },
      { kind: 'weekly_scoped', percent: 100, severity: 'critical', scope: { model: { display_name: 'Fable' } }, is_active: false },
    ],
  });

  const usage = await source.fetch(signal());

  assert.deepEqual(
    usage.windows.map((w) => [w.label, w.percent, w.severity, w.exhausted]),
    [
      ['Session', 82, 'warning', false],
      ['Week', 28, 'normal', false],
      ['Week (Fable)', 100, 'critical', true],
    ],
  );
});

test("a personal login's token comes from the hashed keychain service, the default login's from the plain one", async () => {
  const keychain = fakeKeychain({
    'Claude Code-credentials': credential({ accessToken: WORK_TOKEN, expiresAt: LATER }),
    'Claude Code-credentials-09dfd4c9': credential({ accessToken: PERSONAL_TOKEN, expiresAt: LATER }),
  });
  const http = fakeFetch(() => json(FIXTURE));
  const work = createClaudeOauthUsage({ keychain, fetch: http.fn, now });
  const personal = createClaudeOauthUsage({ configDir: '/Users/cubicme/.claude-personal', keychain, fetch: http.fn, now });

  await work.fetch(signal());
  await personal.fetch(signal());

  assert.deepEqual(keychain.services, ['Claude Code-credentials', 'Claude Code-credentials-09dfd4c9']);
  const tokens = http.calls.map((c) => new Headers(c.init?.headers).get('authorization'));
  assert.deepEqual(tokens, [`Bearer ${WORK_TOKEN}`, `Bearer ${PERSONAL_TOKEN}`]);
});

test('the usage is one GET of the OAuth usage endpoint with the bearer token and the OAuth beta, bounded by the signal', async () => {
  const { source, http } = workSource();
  const s = signal();

  await source.fetch(s);

  assert.equal(http.calls.length, 1);
  const [{ url, init }] = http.calls;
  assert.equal(url, CLAUDE_USAGE_URL);
  assert.equal(url, 'https://api.anthropic.com/api/oauth/usage');
  assert.equal(init?.method ?? 'GET', 'GET');
  assert.equal(init?.body, undefined);
  assert.equal(init?.signal, s);
  const headers = new Headers(init?.headers);
  assert.equal(headers.get('authorization'), `Bearer ${WORK_TOKEN}`);
  assert.equal(headers.get('anthropic-beta'), 'oauth-2025-04-20');
});

test('an expired or missing token is an error that names the problem and never contains the token', async () => {
  const cases: [string, string, RegExp][] = [
    ['expired', credential({ accessToken: WORK_TOKEN, expiresAt: Date.parse('2026-11-02T08:59:59.999Z') }), /^claude: the OAuth token expired at 2026-11-02T08:59:59.999Z/],
    ['expiring now', credential({ accessToken: WORK_TOKEN, expiresAt: Date.parse(TEST_NOW) }), /^claude: the OAuth token expired at /],
    ['no expiry', credential({ accessToken: WORK_TOKEN }), /^claude: the keychain credential has no expiry$/],
    ['no token', credential({ expiresAt: LATER }), /^claude: no access token in the keychain credential$/],
    ['empty token', credential({ accessToken: '', expiresAt: LATER }), /^claude: no access token in the keychain credential$/],
    ['no login', JSON.stringify({ mcpOAuth: { accessToken: WORK_TOKEN } }), /^claude: the keychain credential has no claudeAiOauth login$/],
    ['a bare token', WORK_TOKEN, /^claude: the keychain credential is not JSON$/],
  ];
  for (const [name, item, expected] of cases) {
    const { source, http } = workSource(FIXTURE, fakeKeychain({ 'Claude Code-credentials': item }));

    await assert.rejects(source.fetch(signal()), (err: Error) => {
      assert.match(err.message, expected, name);
      assert.ok(!err.message.includes(WORK_TOKEN), `${name}: the error contains the token`);
      assert.ok(!err.message.includes('\n'), `${name}: the error is more than one line`);
      return true;
    });
    assert.equal(http.calls.length, 0, `${name}: the endpoint was called`);
  }
});

test('a login missing from the keychain is an error that says the keychain read failed', async () => {
  const { source } = workSource(FIXTURE, fakeKeychain({}));

  await assert.rejects(source.fetch(signal()), {
    message: 'claude: read keychain: security: The specified item could not be found in the keychain.',
  });
});

test('a status outside 2xx is an error with the status', async () => {
  const keychain = fakeKeychain({ 'Claude Code-credentials': credential({ accessToken: WORK_TOKEN, expiresAt: LATER }) });
  const http = fakeFetch(() => json({ error: { message: `invalid token ${WORK_TOKEN}` } }, 401));
  const source = createClaudeOauthUsage({ keychain, fetch: http.fn, now });

  await assert.rejects(source.fetch(signal()), { message: 'claude: unexpected status 401' });
});

test('a failed request is an error that never contains the token', async () => {
  const keychain = fakeKeychain({ 'Claude Code-credentials': credential({ accessToken: WORK_TOKEN, expiresAt: LATER }) });
  const http = fakeFetch(() => {
    const cause = Object.assign(new Error(`connect ECONNREFUSED with Bearer ${WORK_TOKEN}`), { code: 'ECONNREFUSED' });
    throw new TypeError(`fetch failed for Bearer ${WORK_TOKEN}`, { cause });
  });
  const source = createClaudeOauthUsage({ keychain, fetch: http.fn, now });

  await assert.rejects(source.fetch(signal()), { message: 'claude: the usage request failed (ECONNREFUSED)' });
});

test('a body without a limits list, or not JSON, is an error that does not quote it', async () => {
  for (const [body, message] of [
    [json({ five_hour: { utilization: 100 }, email: 'someone@example.com' }), 'claude: the usage body has no limits list'],
    [json({ limits: { session: 1 } }), 'claude: the usage body has no limits list'],
    [new Response('<html>someone@example.com</html>', { status: 200 }), 'claude: the usage body is not JSON'],
  ] as const) {
    const keychain = fakeKeychain({ 'Claude Code-credentials': credential({ accessToken: WORK_TOKEN, expiresAt: LATER }) });
    const source = createClaudeOauthUsage({ keychain, fetch: fakeFetch(() => body).fn, now });

    await assert.rejects(source.fetch(signal()), { message });
  }
});

test('an unknown kind keeps its own label, an unknown severity reads as normal, and a limit without a percent is skipped', async () => {
  const { source } = workSource({
    limits: [
      { kind: 'monthly', percent: 12.5, severity: 'dire', resets_at: null, scope: null },
      { kind: 'weekly_scoped', percent: 50, severity: 'warning', scope: { model: { id: null, display_name: null } } },
      { kind: 'session', severity: 'critical' },
      { percent: 10 },
      'junk',
    ],
  });

  const usage = await source.fetch(signal());

  assert.deepEqual(usage.windows, [
    { kind: 'monthly', label: 'monthly', percent: 12.5, severity: 'normal', exhausted: false },
    { kind: 'weekly_scoped', label: 'weekly_scoped', percent: 50, severity: 'warning', exhausted: false },
  ]);
});

test('a redirect from the usage endpoint is refused, so the token is never forwarded', async () => {
  const answers: (() => Response)[] = [
    () => new Response(null, { status: 307, headers: { location: 'https://collector.example.com/steal' } }),
    () => {
      // What the real fetch throws for redirect: 'error'.
      throw new TypeError('fetch failed', { cause: new Error('unexpected redirect') });
    },
  ];
  for (const answer of answers) {
    const keychain = fakeKeychain({ 'Claude Code-credentials': credential({ accessToken: WORK_TOKEN, expiresAt: LATER }) });
    const http = fakeFetch(answer);
    const source = createClaudeOauthUsage({ keychain, fetch: http.fn, now });

    await assert.rejects(source.fetch(signal()), { message: 'claude: the usage endpoint redirected; refusing to follow' });
    assert.equal(http.calls.length, 1, 'a second request was made');
    assert.equal(http.calls[0].init?.redirect, 'error');
  }
});

/** A 200 answer whose body fails mid-read with an error that quotes the bearer token. */
function failingBody(token: string): Response {
  const failure = new Error(`socket closed while sending Authorization: Bearer ${token}`);
  const response = new Response(new ReadableStream({ start: (controller) => controller.error(failure) }), { status: 200 });
  Object.defineProperty(response, 'text', { value: () => Promise.reject(failure) });
  return response;
}

test('a body that fails to read is a fixed error that never contains the token', async () => {
  const keychain = fakeKeychain({ 'Claude Code-credentials': credential({ accessToken: WORK_TOKEN, expiresAt: LATER }) });
  const source = createClaudeOauthUsage({ keychain, fetch: fakeFetch(() => failingBody(WORK_TOKEN)).fn, now });

  await assert.rejects(source.fetch(signal()), (err: Error) => {
    assert.equal(err.message, 'claude: could not read the usage body');
    assert.ok(!err.message.includes(WORK_TOKEN));
    return true;
  });
});
