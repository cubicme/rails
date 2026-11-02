import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { FAKE_CATALOG, FakeBrokerClient } from './fakes';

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
});
