// Run with: node --import tsx --test web/src/format.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { modelSettingsLabel } from './format';

test('modelSettingsLabel names the model and effort, or nothing for agent defaults', () => {
  assert.equal(modelSettingsLabel({ model: 'opus', effort: 'max' }), 'opus · max effort');
  assert.equal(modelSettingsLabel({ model: 'gpt-5.5' }), 'gpt-5.5');
  assert.equal(modelSettingsLabel({ effort: 'low' }), 'low effort');
  assert.equal(modelSettingsLabel({}), undefined);
});
