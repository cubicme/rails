// Run with: TSX_TSCONFIG_PATH=tsconfig.test.json node --import tsx --test web/src/components/VariablesPanel.test.tsx
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { VariableDef } from '../../../shared/types';
import { enumOptionsPatch } from './VariablesPanel';

const backend: VariableDef = { name: 'backend', type: 'enum', default: 'dev', options: ['dev', 'local'] };

test('typing options keeps a default that is still an option', () => {
  assert.deepEqual(enumOptionsPatch(backend, 'local\ndev\nstaging'), { options: ['local', 'dev', 'staging'], default: 'dev' });
});

test('the first option becomes the default when the old default is gone or the enum is new', () => {
  assert.deepEqual(enumOptionsPatch(backend, 'local\nstaging'), { options: ['local', 'staging'], default: 'local' });
  assert.deepEqual(enumOptionsPatch({ ...backend, default: '', options: [] }, 'dev'), { options: ['dev'], default: 'dev' });
});

test('a line being typed stays in the list, and no option leaves no default', () => {
  assert.deepEqual(enumOptionsPatch(backend, 'dev\n'), { options: ['dev', ''], default: 'dev' });
  assert.deepEqual(enumOptionsPatch(backend, ''), { options: [''], default: '' });
});
