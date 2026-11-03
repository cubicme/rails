// Run with: node --import tsx --test web/src/format.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  compactCount,
  compactDuration,
  formatBytes,
  formatTokens,
  formatUsd,
  modelSettingsLabel,
  sortVars,
  splitPromptSections,
  tokensTitle,
} from './format';

test('compactDuration keeps the largest whole unit, rounded down, and says now when nothing is left', () => {
  const minute = 60_000;
  const hour = 60 * minute;
  const day = 24 * hour;
  assert.equal(compactDuration(45 * minute + 59_000), '45m');
  assert.equal(compactDuration(30_000), '0m');
  assert.equal(compactDuration(hour), '1h');
  assert.equal(compactDuration(2 * hour + 59 * minute), '2h');
  assert.equal(compactDuration(day - 1), '23h');
  assert.equal(compactDuration(4 * day + 23 * hour), '4d');
  assert.equal(compactDuration(0), 'now');
  assert.equal(compactDuration(-5 * minute), 'now');
  assert.equal(compactDuration(Number.NaN), '', 'an unreadable time shows nothing');
});

test('compactCount shortens thousands to k and millions to M', () => {
  assert.equal(compactCount(0), '0');
  assert.equal(compactCount(950), '950');
  assert.equal(compactCount(999), '999');
  assert.equal(compactCount(1_000), '1k');
  assert.equal(compactCount(1_234), '1.2k');
  assert.equal(compactCount(12_345), '12.3k');
  assert.equal(compactCount(999_949), '999.9k');
  assert.equal(compactCount(999_950), '1M', 'rounding carries into the next unit');
  assert.equal(compactCount(1_234_567), '1.2M');
  assert.equal(compactCount(2_000_000), '2M');
});

test('modelSettingsLabel names the model and effort, or nothing for agent defaults', () => {
  assert.equal(modelSettingsLabel({ model: 'opus', effort: 'max' }), 'opus · max effort');
  assert.equal(modelSettingsLabel({ model: 'gpt-5.5' }), 'gpt-5.5');
  assert.equal(modelSettingsLabel({ effort: 'low' }), 'low effort');
  assert.equal(modelSettingsLabel({}), undefined);
});

test('formatBytes picks a readable unit', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(1023), '1023 B');
  assert.equal(formatBytes(1536), '1.5 KB');
  assert.equal(formatBytes(2 * 1024 * 1024), '2.0 MB');
});

test('sortVars puts the reserved cwd first, then sorts by key', () => {
  assert.deepEqual(
    sortVars({ zeta: '1', cwd: '/repo', alpha: '2' }).map(([k]) => k),
    ['cwd', 'alpha', 'zeta'],
  );
  assert.deepEqual(sortVars({}), []);
});

test('splitPromptSections splits a rendered prompt at the Fsm headings only', () => {
  const text = [
    '# Project context',
    '',
    'A web app.',
    '',
    'Working directory: /repo',
    '',
    '# Task',
    '',
    'Write a plan.',
    '# Not a section heading',
    '',
    '# How to finish',
    '',
    'OUTCOME: done',
    '',
  ].join('\n');
  assert.deepEqual(splitPromptSections(text), [
    { heading: 'Project context', body: 'A web app.\n\nWorking directory: /repo' },
    { heading: 'Task', body: 'Write a plan.\n# Not a section heading' },
    { heading: 'How to finish', body: 'OUTCOME: done' },
  ]);
  assert.deepEqual(splitPromptSections('plain text'), [{ heading: '', body: 'plain text' }]);
  assert.deepEqual(splitPromptSections(''), []);
});

test('formatUsd shows cents, one digit below a cent, and a bare zero', () => {
  assert.equal(formatUsd(12.3), '≈ $12.30');
  assert.equal(formatUsd(0.0041), '≈ $0.004');
  assert.equal(formatUsd(0), '≈ $0');
});

test('formatTokens shows the input and output in few characters', () => {
  assert.equal(formatTokens({ input: 1_234_567, output: 30_000, cached: 1_000_000 }), '1.2M in / 30k out');
  assert.equal(formatTokens({ input: 0, output: 0 }), '0 in / 0 out');
});

test('tokensTitle gives the exact counts and the cache reads and writes when known', () => {
  assert.equal(tokensTitle({ input: 12_345, output: 1_234 }), '12,345 in / 1,234 out');
  assert.equal(
    tokensTitle({ input: 12_345, output: 1_234, cached: 9_000 }),
    '12,345 in / 1,234 out; 9,000 of the input read from cache',
  );
  assert.equal(
    tokensTitle({ input: 12_345, output: 1_234, cached: 9_000, cacheWrite: 2_000 }),
    '12,345 in / 1,234 out; 9,000 of the input read from cache; 2,000 written to cache',
  );
});
