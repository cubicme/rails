// Run with: TSX_TSCONFIG_PATH=tsconfig.test.json node --import tsx --test web/src/components/ArtifactContent.test.tsx
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { ArtifactContent, artifactFormat } from './ArtifactContent';

test('markdown files render as markdown, anything else as text', () => {
  assert.equal(artifactFormat('1-planning.md'), 'markdown');
  assert.equal(artifactFormat('NOTES.Markdown'), 'markdown');
  assert.equal(artifactFormat('report.txt'), 'text');
  assert.equal(artifactFormat('md'), 'text');
});

test('markdown renders headings, lists, code, and GitHub tables', () => {
  const html = renderToStaticMarkup(
    <ArtifactContent format="markdown" text={'# Plan\n\n- one\n- **two**\n\n```ts\nconst a = 1;\n```\n\n| a | b |\n|---|---|\n| 1 | 2 |\n'} />,
  );
  assert.match(html, /^<div class="markdown">/);
  assert.match(html, /<h1>Plan<\/h1>/);
  assert.match(html, /<li><strong>two<\/strong><\/li>/);
  assert.match(html, /<pre><code class="language-ts">const a = 1;\n<\/code><\/pre>/);
  assert.match(html, /<table>.*<th>a<\/th>.*<td>2<\/td>.*<\/table>/s);
});

test('raw HTML in markdown is shown as text, never run', () => {
  const html = renderToStaticMarkup(<ArtifactContent format="markdown" text={'<script>alert(1)</script>\n\nok'} />);
  assert.doesNotMatch(html, /<script>/);
});

test('text, and markdown read raw, render verbatim', () => {
  assert.equal(renderToStaticMarkup(<ArtifactContent format="text" text={'# a <b>'} />), '<pre class="message"># a &lt;b&gt;</pre>');
  assert.equal(renderToStaticMarkup(<ArtifactContent format="text" text="" />), '<pre class="message">(empty)</pre>');
  assert.match(renderToStaticMarkup(<ArtifactContent format="markdown" text="" />), /\(empty\)/);
});
