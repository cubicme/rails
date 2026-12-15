// The module stands on its own: every import is a Node builtin, a dependency in jira/package.json or a
// file inside jira/, so nothing reaches Rails code. Its own React and DOM packages render a component.

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const manifest = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
};
const declared = new Set([...Object.keys(manifest.dependencies ?? {}), ...Object.keys(manifest.devDependencies ?? {})]);

const sources = (dir: string) =>
  readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .filter((name) => /\.tsx?$/.test(name))
    .map((name) => path.join(dir, name));

const SPECIFIER = /(?:^|[\s;])(?:import|export)\s[^'"`]*?from\s*['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)|^import\s+['"]([^'"]+)['"]/gm;

test('U01.4 every import is a builtin, a declared dependency or a file inside the module', () => {
  const files = ['src', 'test', 'checks'].flatMap((d) => sources(path.join(ROOT, d)));
  assert.ok(files.length > 5, 'the scan found the sources');
  const outside: string[] = [];
  for (const file of files) {
    for (const match of readFileSync(file, 'utf8').matchAll(SPECIFIER)) {
      const spec = match[1] ?? match[2] ?? match[3];
      if (spec.startsWith('.')) {
        const target = path.resolve(path.dirname(file), spec);
        if (path.relative(ROOT, target).startsWith('..')) outside.push(`${path.relative(ROOT, file)} -> ${spec}`);
        continue;
      }
      const name = spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0];
      if (!isBuiltin(spec) && !declared.has(name)) outside.push(`${path.relative(ROOT, file)} -> ${spec}`);
    }
  }
  assert.deepEqual(outside, []);
});

test('U01.4 the module resolves its packages from its own node_modules', async () => {
  for (const name of ['react', 'react-dom', '@happy-dom/global-registrator', 'tsx', 'typescript']) {
    const resolved = fileURLToPath(import.meta.resolve(name));
    assert.ok(resolved.startsWith(path.join(ROOT, 'node_modules') + path.sep), `${name} resolves inside jira/node_modules`);
  }
});

test('U01.4 React renders into the module DOM', async () => {
  const { GlobalRegistrator } = await import('@happy-dom/global-registrator');
  GlobalRegistrator.register();
  try {
    const { act, createElement } = await import('react');
    const { createRoot } = await import('react-dom/client');
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    await act(async () => root.render(createElement('button', { type: 'button' }, 'Send to Rails')));
    assert.equal(host.querySelector('button')?.textContent, 'Send to Rails');
    await act(async () => root.unmount());
  } finally {
    await GlobalRegistrator.unregister();
  }
});
