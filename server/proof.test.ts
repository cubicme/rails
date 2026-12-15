import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

test('Rails proof reuses only intact results with matching inputs on a clean tree', t => {
  const root = mkdtempSync(join(tmpdir(), 'proof-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'repo');
  execFileSync('git', ['init', '-q', cwd]);
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.org', ...args], { cwd, encoding: 'utf8' }).trim();
  git('commit', '-qm', 'initial', '--allow-empty');
  const base = git('rev-parse', 'HEAD');
  const file = join(root, 'probe.cjs');
  const fail = join(root, 'fail');
  const script = "console.log('hello');process.exitCode=Number(require('fs').existsSync(process.argv[2]))";
  writeFileSync(file, script);
  const run = (flag = '', profile = 'v1', baseline = base) => spawnSync(process.execPath, [
    resolve('bin/rails-proof.mjs'), '--profile', profile, '--base', baseline, '--input', file,
    ...(flag ? [flag] : []), '--', process.execPath, file, fail,
  ], { cwd, env: { ...process.env, WF_ARTIFACTS_DIR: root }, encoding: 'utf8' });
  const first = run();
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /Saved passing/);
  const log = first.stdout.split('\n')[0].slice('Check output '.length);
  assert.equal(readFileSync(log, 'utf8'), 'hello\n');
  assert.match(run().stdout, /Reused passing/);
  writeFileSync(log, 'truncated');
  assert.match(run().stdout, /Saved passing/);
  assert.match(run('', 'v2').stdout, /Saved passing/);
  writeFileSync(file, script + ';');
  assert.match(run().stdout, /Saved passing/);
  writeFileSync(fail, '');
  assert.equal(run('--fresh').status, 1);
  assert.equal(run().status, 1, 'failed fresh check invalidates the previous pass');
  rmSync(fail);
  assert.match(run().stdout, /Saved passing/);
  writeFileSync(join(cwd, 'new'), 'test');
  assert.match(run().stderr, /clean checkout/);
  git('add', 'new');
  git('commit', '-qm', 'next');
  assert.match(run().stdout, /Saved passing/);
  assert.match(run('', 'v1', 'HEAD').stdout, /Saved passing/);
});
