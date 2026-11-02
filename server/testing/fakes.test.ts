import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Effort } from '../../shared/broker';
import { BrokerRequestError } from '../brokerClient';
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
});
