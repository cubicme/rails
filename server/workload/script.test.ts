import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { singleQuote as shellSingleQuote } from '../harness/shell';
import { commandScript, escapeDoubleQuoted } from './script';

const roots: string[] = [];
after(async () => {
  await Promise.all(roots.map((r) => rm(r, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'script-test-'));
  roots.push(dir);
  return dir;
}

describe('command.sh', () => {
  test('content follows the plan line by line', () => {
    const script = commandScript({
      cwd: '/work/repo',
      command: 'claude -p < "/s/prompt.md" | tee "/s/log.txt"',
      env: { WF_RUN_ID: 'r1', WF_STEP_INDEX: '0' },
    });
    assert.equal(
      script,
      [
        '#!/bin/bash',
        'set -o pipefail',
        'cd "/work/repo" || exit 1',
        "export WF_RUN_ID='r1'",
        "export WF_STEP_INDEX='0'",
        'claude -p < "/s/prompt.md" | tee "/s/log.txt"',
        '',
      ].join('\n'),
    );
  });

  test('no env means no export lines', () => {
    const script = commandScript({ cwd: '/w', command: 'true' });
    assert.equal(script, '#!/bin/bash\nset -o pipefail\ncd "/w" || exit 1\ntrue\n');
  });

  test('single quotes in values are escaped as \'\\\'\'', () => {
    const script = commandScript({ cwd: '/w', command: 'true', env: { WF_VAR_MSG: "it's 'quoted'" } });
    assert.ok(script.includes(`export WF_VAR_MSG='it'\\''s '\\''quoted'\\'''\n`));
    assert.equal(shellSingleQuote("a'b"), `'a'\\''b'`);
    assert.equal(shellSingleQuote(''), "''");
  });

  test('double-quoted paths escape \\ " $ and backticks', () => {
    assert.equal(escapeDoubleQuoted('/a/$(rm -rf ~)/`x`/"q"/\\'), '/a/\\$(rm -rf ~)/\\`x\\`/\\"q\\"/\\\\');
    const script = commandScript({ cwd: '/tmp/$HOME', command: 'true' });
    assert.ok(script.includes('cd "/tmp/\\$HOME" || exit 1\n'));
  });

  test('invalid environment variable names are rejected', () => {
    for (const key of ['A B', '1ABC', 'A=B', 'X;rm', '']) {
      assert.throws(() => commandScript({ cwd: '/w', command: 'true', env: { [key]: 'v' } }), /invalid environment variable name/);
    }
  });

  test('command script round-trips hostile values through bash', async () => {
    const root = await tempDir();
    const cwd = path.join(root, `cwd with spaces $HOME "q" \`bt\``);
    await mkdir(cwd);
    const values = {
      WF_VAR_A: "it's a 'test'",
      WF_VAR_B: '$(touch pwned) `touch pwned` $HOME \\ "dq"',
      WF_VAR_C: 'line1\nline2',
      WF_VARS_JSON: JSON.stringify({ a: "it's", b: '$x' }),
    };
    const file = path.join(root, 'command.sh');
    await writeFile(file, commandScript({
      cwd,
      env: values,
      command: 'printf "%s\\0" "$PWD" "$WF_VAR_A" "$WF_VAR_B" "$WF_VAR_C" "$WF_VARS_JSON" > out.bin; (exit 7) | cat',
    }));

    assert.equal(spawnSync('bash', [file], { cwd: root }).status, 7);
    const out = (await readFile(path.join(cwd, 'out.bin'), 'utf8')).split('\0').slice(0, -1);
    const realCwd = execFileSync('bash', ['-c', 'cd "$1" && pwd -P', '_', cwd], { encoding: 'utf8' }).trim();
    assert.ok(out[0] === cwd || out[0] === realCwd, `ran in ${out[0]}`);
    assert.deepEqual(out.slice(1), [values.WF_VAR_A, values.WF_VAR_B, values.WF_VAR_C, values.WF_VARS_JSON]);
    await assert.rejects(stat(path.join(root, 'pwned')));
    await assert.rejects(stat(path.join(cwd, 'pwned')));
  });

  test('without its directory the command does not run anywhere else', async () => {
    const root = await tempDir();
    const file = path.join(root, 'command.sh');
    await writeFile(file, commandScript({ cwd: path.join(root, 'gone'), command: 'touch ran' }));
    assert.equal(spawnSync('bash', [file], { cwd: root }).status, 1);
    await assert.rejects(stat(path.join(root, 'ran')));
  });
});
