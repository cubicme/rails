// Run with: TSX_TSCONFIG_PATH=tsconfig.test.json node --import tsx --test web/src/flow/flowConfig.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { viewportGestures } from './flowConfig';

test('a two-finger scroll pans the canvas; a pinch zooms it', () => {
  assert.deepEqual(viewportGestures, { panOnScroll: true, zoomOnScroll: false, zoomOnPinch: true });
});
