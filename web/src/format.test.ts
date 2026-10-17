// Run with: node --import tsx --test web/src/format.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatBytes, modelSettingsLabel, sortVars, splitPromptSections } from './format';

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
