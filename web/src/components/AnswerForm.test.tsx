// Run with: TSX_TSCONFIG_PATH=tsconfig.test.json node --import tsx --test web/src/components/AnswerForm.test.tsx
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Request } from '../../../shared/types';
import { AnswerForm } from './AnswerForm';

const request: Request = {
  id: 'q1', runId: 'r', stepIndex: 2, stepName: 'Test on device', to: 'user', title: 'Does login work?',
  options: ['works', 'broken'], status: 'open', createdAt: '2026-10-21T00:00:00.000Z',
};

test('a request with options offers a button per option and an optional note', () => {
  const html = renderToStaticMarkup(<AnswerForm request={request} />);
  const buttons = [...html.matchAll(/<button[^>]*>([^<]*)<\/button>/g)].map((m) => m[1]);
  assert.deepEqual(buttons, ['works', 'broken', 'Answer', 'Decline']);
  assert.match(html, /placeholder="Optional note, or your own answer instead of an option."/);
  assert.match(html, /<button type="submit" class="primary" disabled=""/, 'nothing chosen yet');
  assert.match(html, /Choose one of: works, broken, or write your own answer\./);
});

test('a free-text request asks for the answer in the text area', () => {
  const html = renderToStaticMarkup(<AnswerForm request={{ ...request, options: [] }} />);
  assert.doesNotMatch(html, /aria-label="Options"/);
  assert.match(html, /placeholder="Your answer."/);
  assert.match(html, /Write an answer\./);
});

test('a quota question offers its three choices and a note, and cannot be declined', () => {
  const quota: Request = { ...request, title: 'Notify used 33 minutes on fable with claude-work. Wait, switch now or stop?', options: ['Wait', 'Switch now', 'Stop'], purpose: 'quota' };
  const html = renderToStaticMarkup(<AnswerForm request={quota} />);
  const buttons = [...html.matchAll(/<button[^>]*>([^<]*)<\/button>/g)].map((m) => m[1]);
  assert.deepEqual(buttons, ['Wait', 'Switch now', 'Stop', 'Answer']);
  assert.match(html, /placeholder="Optional note, kept with your choice."/);
  assert.match(html, /<button type="submit" class="primary" disabled=""/, 'no default choice');
  assert.match(html, /Choose one of: Wait, Switch now, Stop\./);
});
