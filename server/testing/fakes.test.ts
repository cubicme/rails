import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Effort } from '../../shared/broker';
import { BrokerRequestError } from '../brokerClient';
import type { AttemptRef } from '../interfaces';
import { openFor, terminalHostContract, workloadContract, type WorkloadStage } from './contracts';
import { FAKE_CATALOG, FakeBrokerClient, FakeTerminalHost, FakeWorkload } from './fakes';

terminalHostContract('the fake terminal host', async () => {
  const host = new FakeTerminalHost(), socket = 's';
  let replaced = false;
  return {
    host, socket,
    async show(runId, label) {
      const opened = await openFor(host, { socket, runId, label, cwd: '/', argv: ['reader'] });
      assert.ok(opened.kind === 'opened', JSON.stringify(opened));
      return opened.window;
    },
    typed: async (window) => host.windowsOf(window).find((w) => w.pane === window.pane)!.typed,
    labels: async (terminal) => host.windowsOf(terminal).map((w) => w.label),
    nameOf: async ({ session }) => host.sessionsOn(socket).find((s) => s.session === session)?.name,
    names: async () => host.sessionsOn(socket).map((s) => s.name),
    lose: async () => { host.lose(socket); },
    freeze: async () => { host.freeze(socket); },
    thaw: async () => { host.thaw(socket); },
    end: async () => { host.end(socket); },
    replace: async (name, made) => { host.replace(socket, name, made); replaced = true; },
    endReplaced: async () => { host.endDisplaced(); },
    split: async () => undefined, // it has no windows with several panes
    synchronize: async (window, on) => { host.synchronize(window, on); },
    isSynchronized: async (window) => host.windowsOf(window).find((w) => w.pane === window.pane)!.synchronized,
    strayKeys: async () => (replaced ? host.sessionsOn(socket).flatMap((s) => s.windows.flatMap((w) => w.typed)) : []),
    close: async () => {},
  };
});

workloadContract('the fake workload', async () => {
  const workload = new FakeWorkload();
  let n = 0;
  const stage: WorkloadStage = {
    workload, restarted: () => workload,
    plan: { socket: 's', runId: 'r', label: '0-x', cwd: '/' },
    attempt: () => stage.attemptIn('/'),
    async attemptIn(cwd) {
      const ref: AttemptRef = { stepDir: `/steps/${n++}`, attemptId: 'a' };
      await workload.prepare(ref, { cwd, command: 'true' });
      return ref;
    },
    unprepared: () => ({ stepDir: `/steps/${n++}`, attemptId: 'a' }),
    finish: async (ref, code) => { workload.finish(ref, code); },
    starts: (ref) => workload.of(ref)?.starts ?? 0,
    freeze: async () => { workload.terminal = 'frozen'; },
    thaw: async () => { workload.thaw(); },
    hold: async () => { workload.terminal = 'frozen'; },
    release: async () => { workload.thaw(); },
    deny: async (_ref, what) => { workload.unclear = `${what} is missing`; },
    allow: async () => { workload.unclear = undefined; },
    writers: (refs) => refs.map((ref) => workload.of(ref)).filter((a) => a?.claimedAt !== undefined && !a.ended && !a.lost).length,
    close: async () => {},
  };
  return stage;
});

describe('FakeBrokerClient', () => {
  it('the fake broker picks the first catalog harness that runs the model, with its default driver', async () => {
    const catalog = structuredClone(FAKE_CATALOG);
    const claude = catalog.harnesses.find((h) => h.id === 'claude');
    assert.ok(claude);
    claude.id = 'claude-next';
    claude.defaultDriver = 'interactive';
    for (const account of catalog.accounts) {
      account.harnesses = account.harnesses.map((h) => (h === 'claude' ? 'claude-next' : h));
    }
    const broker = new FakeBrokerClient(catalog);

    const answer = await broker.requestRunner({ key: 'run-1/0', model: 'opus' });
    assert.equal(answer.kind, 'runner');
    assert.equal(answer.runner.harness, 'claude-next');
    assert.equal(answer.runner.kind, 'claude');
    assert.equal(answer.runner.driver, 'interactive');
    assert.equal(answer.runner.account, 'claude-work');
    assert.equal(answer.runner.harnessModel, 'claude-opus-5-5');
  });

  it('the fake broker refuses a personal step pinned to a work-only account', async () => {
    const broker = new FakeBrokerClient();
    const answer = await broker.requestRunner({
      key: 'run-1/1',
      model: 'opus',
      personal: true,
      pin: { harness: 'claude', account: 'claude-work' },
    });
    assert.equal(answer.kind, 'none');
    assert.match(answer.reason, /claude-work serves only work steps/);
  });

  it('the fake broker refuses an unknown model or effort with problems, as the broker does', async () => {
    const broker = new FakeBrokerClient();
    const refusal = async (request: Parameters<FakeBrokerClient['requestRunner']>[0]) => {
      const err = await broker.requestRunner(request).then(
        () => assert.fail('expected a refusal'),
        (e: unknown) => e,
      );
      assert.ok(err instanceof BrokerRequestError);
      return err;
    };

    const both = await refusal({ key: 'run-1/2', model: 'gpt-4', effort: 'ultra' as Effort });
    assert.deepEqual(both.problems, ['unknown model "gpt-4"', 'effort must be one of low, medium, high, xhigh, max']);
    assert.equal(both.message, 'Invalid runner request: unknown model "gpt-4"; effort must be one of low, medium, high, xhigh, max');
    assert.deepEqual((await refusal({ key: 'run-1/3', model: 'gpt-6-luna', effort: 'xhigh' })).problems, [
      'no harness accepts effort xhigh for gpt-6-luna',
    ]);

    // A refusal is not kept: the same key may be asked again once the request is fixed.
    const fixed = await broker.requestRunner({ key: 'run-1/2', model: 'opus' });
    assert.equal(fixed.kind, 'runner');
    // A model the catalog has but no harness can serve with the needs is still `none`.
    const none = await broker.requestRunner({ key: 'run-1/4', model: 'gpt-6-astra', needs: ['interactive'] });
    assert.equal(none.kind, 'none');
    assert.match(none.reason, /no harness runs gpt-6-astra with needs interactive/);
  });

  it('the fake broker skips blocked logins and logins that are out, then tries the fallback model, then answers when one has room', async () => {
    const broker = new FakeBrokerClient();
    broker.fallbacks.set('opus', 'gpt-6-astra');
    const work = await broker.requestRunner({ key: 'k/0', model: 'opus', blocked: [{ account: 'claude-work', until: '2026-12-14T20:30:00.000Z' }] });
    assert.equal(work.kind === 'runner' && work.runner.account, 'claude-personal', 'a work step falls back to the personal login');
    const both = [{ account: 'claude-work', until: '2026-12-14T20:30:00.000Z' }, { account: 'claude-personal', until: '2026-12-14T21:00:00.000Z' }];
    const astra = await broker.requestRunner({ key: 'k/1', model: 'opus', effort: 'high', blocked: both });
    assert.ok(astra.kind === 'runner');
    assert.deepEqual([astra.runner.model, astra.runner.account, astra.runner.effort, astra.runner.key], ['gpt-6-astra', 'chatgpt', 'high', 'k/1']);
    assert.match(astra.runner.reason, /^fallback to gpt-6-astra: preferred: codex on chatgpt/);
    broker.outUntil.set('chatgpt', '2026-12-14T20:00:00.000Z');
    const none = await broker.requestRunner({ key: 'k/2', model: 'opus', blocked: both });
    assert.deepEqual(none.kind === 'none' && none.retryAt, '2026-12-14T20:00:00.000Z', 'the earliest opening over both models');
    assert.match(none.kind === 'none' ? none.reason : '', /claude-work until .*; fallback to gpt-6-astra: every login for gpt-6-astra is out: chatgpt until/);
    const pinned = await broker.requestRunner({ key: 'k/3', model: 'gpt-6-astra', pin: { harness: 'codex', account: 'chatgpt' } });
    assert.deepEqual(pinned.kind === 'none' && pinned.retryAt, '2026-12-14T20:00:00.000Z', 'a pin waits for its own login and never falls back');
    await assert.rejects(
      broker.requestRunner({ key: 'k/4', model: 'opus', pin: { harness: 'claude', account: 'claude-work' }, blocked: both }),
      (err: unknown) => err instanceof BrokerRequestError && /blocked cannot go with a pin/.test(err.message),
    );
  });

  it('the fake broker can lose an answer it kept: the same key then gets it again', async () => {
    const broker = new FakeBrokerClient();
    broker.afterDecide = () => {
      throw new Error('connection reset');
    };
    await assert.rejects(broker.requestRunner({ key: 'k/0', model: 'opus' }), /connection reset/);
    broker.afterDecide = undefined;
    const again = await broker.requestRunner({ key: 'k/0', model: 'fable' });
    assert.equal(again.kind === 'runner' && again.runner.model, 'opus', 'the kept answer, whatever the body says');
    assert.deepEqual(broker.answeredKeys, ['k/0']);
  });
});
