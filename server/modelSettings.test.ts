import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Step } from '../shared/types';
import { isModelName, settingsForAgent } from './modelSettings';

function step(extra: Partial<Step> = {}): Step {
  return { id: 's', name: 'S', kind: 'agent', agent: 'claude', dispatch: 'do', script: '', position: { x: 0, y: 0 }, ...extra };
}

describe('settingsForAgent', () => {
  it('gives the preferred agent the step model and effort', () => {
    assert.deepEqual(settingsForAgent(step({ model: 'opus', effort: 'high' }), 'claude'), { model: 'opus', effort: 'high' });
  });

  it('drops the model for a fallback agent, because a model name belongs to one agent, but keeps the effort', () => {
    assert.deepEqual(settingsForAgent(step({ model: 'opus', effort: 'max' }), 'codex'), { effort: 'max' });
  });

  it('is empty when the step leaves both to the agent defaults', () => {
    assert.deepEqual(settingsForAgent(step(), 'claude'), {});
    assert.deepEqual(settingsForAgent(step({ model: '', effort: undefined }), 'claude'), {});
  });
});

describe('isModelName', () => {
  it('accepts aliases and full model ids', () => {
    for (const name of ['opus', 'claude-opus-5-5', 'claude-opus-5-5[1m]', 'gpt-5.5', 'openai/gpt-5:latest']) {
      assert.ok(isModelName(name), name);
    }
  });

  it('rejects empty, spaced, shell-active or overlong names', () => {
    for (const name of ['', ' opus', 'op us', "o'pus", 'opus;rm', '$(id)', '-m', 'a'.repeat(101)]) {
      assert.ok(!isModelName(name), name);
    }
  });
});
