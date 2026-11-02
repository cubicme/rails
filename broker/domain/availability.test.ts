import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Model } from '../../shared/broker';
import { availabilityOf, exhaustedWindow, fableWeek } from '../testing/fakes';
import { exhaustedFor } from './availability';

const fable: Model = { id: 'fable', provider: 'anthropic', label: 'Fable', efforts: ['high'] };
const opus: Model = { id: 'opus', provider: 'anthropic', label: 'Opus', efforts: ['high'] };

test('an account with room is not exhausted for any model', () => {
  const account = availabilityOf('claude-work', {
    windows: [{ kind: 'session', label: 'Session', percent: 99, severity: 'critical', exhausted: false }],
  });

  assert.equal(exhaustedFor(account, fable), undefined);
  assert.equal(exhaustedFor(account, opus), undefined);
});

test('an exhausted window without a model scope exhausts the account for every model', () => {
  const account = availabilityOf('claude-work', {
    windows: [exhaustedWindow({ resetsAt: '2026-11-02T14:00:00.000Z' })],
  });

  assert.equal(exhaustedFor(account, fable), 'Session is exhausted until 2026-11-02T14:00:00.000Z');
  assert.equal(exhaustedFor(account, opus), 'Session is exhausted until 2026-11-02T14:00:00.000Z');
});

test('an exhausted scoped window exhausts only the model with that label, whatever the case', () => {
  const account = availabilityOf('claude-work', { windows: [exhaustedWindow({ label: 'Week (Fable)', scopeModel: 'FABLE' })] });

  assert.equal(exhaustedFor(account, fable), 'Week (Fable) is exhausted');
  assert.equal(exhaustedFor(account, opus), undefined);
});

test('every exhausted window that applies is named in the reason', () => {
  const account = availabilityOf('claude-work', {
    windows: [exhaustedWindow(), fableWeek('2026-11-05T00:00:00.000Z'), exhaustedWindow({ label: 'Week', kind: 'weekly_all' })],
  });

  assert.equal(
    exhaustedFor(account, fable),
    'Session is exhausted, Week (Fable) is exhausted until 2026-11-05T00:00:00.000Z, Week is exhausted',
  );
});

test('a model the provider calls unavailable is exhausted on that account', () => {
  const account = availabilityOf('chatgpt', { unavailableModels: ['opus'] });

  assert.equal(exhaustedFor(account, opus), 'opus is unavailable on this account');
  assert.equal(exhaustedFor(account, fable), undefined);
});

test('usage that cannot be read never makes an account exhausted', () => {
  const account = availabilityOf('claude-work', {
    error: 'keychain read timed out',
    windows: [exhaustedWindow()],
    unavailableModels: ['opus'],
  });

  assert.equal(exhaustedFor(account, opus), undefined);
});
