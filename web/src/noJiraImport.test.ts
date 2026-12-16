// Rails and the Jira dashboard meet only over HTTP. No Rails code may import from `jira/`.
// Run with: TSX_TSCONFIG_PATH=tsconfig.test.json node --import tsx --test web/src/noJiraImport.test.ts
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url));
const SOURCE = /\.(?:[cm]?[jt]sx?)$/;
const SKIPPED = new Set(['node_modules', 'dist', 'data', '.vite']);

function* sources(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIPPED.has(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* sources(path);
    else if (SOURCE.test(entry.name)) yield path;
  }
}

/** The module names a file imports, requires or re-exports. */
export function specifiers(text: string): string[] {
  const found: string[] = [];
  const pattern = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*|\bimport\s+)(['"`])([^'"`\n]+)\1/g;
  for (const match of text.matchAll(pattern)) found.push(match[2]!);
  return found;
}

/** True when the specifier reaches the `jira` package by a relative or bare path. */
export function reachesJira(specifier: string, fromDir: string): boolean {
  if (specifier === 'jira' || specifier.startsWith('jira/')) return true;
  if (!specifier.startsWith('.')) return false;
  const target = relative(root, join(fromDir, specifier)).split(sep);
  return target[0] === 'jira';
}

test('the detector sees every way to import the jira package', () => {
  const dir = join(root, 'web', 'src');
  for (const bad of ["from '../../jira/src/domain'", "import('../../jira/x')", "require('../../jira/x')", "import '../../jira/x'", "from 'jira/src/x'"]) {
    const [specifier] = specifiers(bad);
    assert.ok(specifier && reachesJira(specifier, dir), bad);
  }
  for (const fine of ["from './jira'", "from '../shared/jira'", "from 'react'", "from '../../shared/types'"]) {
    const [specifier] = specifiers(fine);
    assert.ok(specifier && !reachesJira(specifier, dir), fine);
  }
});

test('no file under server/, broker/, shared/ or web/ imports from jira/', () => {
  const offenders: string[] = [];
  let scanned = 0;
  for (const top of ['server', 'broker', 'shared', 'web']) {
    for (const file of sources(join(root, top))) {
      // This file holds the sample imports the detector is checked with.
      if (file === fileURLToPath(import.meta.url)) continue;
      scanned += 1;
      const dir = join(file, '..');
      for (const specifier of specifiers(readFileSync(file, 'utf8'))) {
        if (reachesJira(specifier, dir)) offenders.push(`${relative(root, file)} -> ${specifier}`);
      }
    }
  }
  assert.ok(scanned > 100, `scanned ${scanned} files`);
  assert.deepEqual(offenders, []);
});
