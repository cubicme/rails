import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import {
  buildRunScript,
  createExecutor,
  escapeDoubleQuoted,
  parseExitFile,
  shellSingleQuote,
  tmuxLiteral,
  tmuxStartDir,
  writeRunScript,
} from './executor';

const roots: string[] = [];
after(async () => {
  await Promise.all(roots.map((r) => rm(r, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'executor-test-'));
  roots.push(dir);
  return dir;
}

describe('run.sh', () => {
  test('content follows the plan line by line', () => {
    const script = buildRunScript({
      cwd: '/work/repo',
      command: 'claude -p < "/s/prompt.md" | tee "/s/log.txt"',
      env: { WF_RUN_ID: 'r1', WF_STEP_INDEX: '0' },
      stepDir: '/data/runs/r1/steps/0',
    });
    assert.equal(
      script,
      [
        '#!/bin/bash',
        'set -o pipefail',
        'cd "/work/repo"',
        "export WF_RUN_ID='r1'",
        "export WF_STEP_INDEX='0'",
        'claude -p < "/s/prompt.md" | tee "/s/log.txt"',
        'echo $? > "/data/runs/r1/steps/0/exit"',
        '',
      ].join('\n'),
    );
  });

  test('no env means no export lines', () => {
    const script = buildRunScript({ cwd: '/w', command: 'true', stepDir: '/s' });
    assert.equal(script, '#!/bin/bash\nset -o pipefail\ncd "/w"\ntrue\necho $? > "/s/exit"\n');
  });

  test('single quotes in values are escaped as \'\\\'\'', () => {
    const script = buildRunScript({ cwd: '/w', command: 'true', stepDir: '/s', env: { WF_VAR_MSG: "it's 'quoted'" } });
    assert.ok(script.includes(`export WF_VAR_MSG='it'\\''s '\\''quoted'\\'''\n`));
    assert.equal(shellSingleQuote("a'b"), `'a'\\''b'`);
    assert.equal(shellSingleQuote(''), "''");
  });

  test('double-quoted paths escape \\ " $ and backticks', () => {
    assert.equal(escapeDoubleQuoted('/a/$(rm -rf ~)/`x`/"q"/\\'), '/a/\\$(rm -rf ~)/\\`x\\`/\\"q\\"/\\\\');
    const script = buildRunScript({ cwd: '/tmp/$HOME', command: 'true', stepDir: '/s/"x"' });
    assert.ok(script.includes('cd "/tmp/\\$HOME"\n'));
    assert.ok(script.includes('echo $? > "/s/\\"x\\"/exit"\n'));
  });

  test('invalid environment variable names are rejected', () => {
    for (const key of ['A B', '1ABC', 'A=B', 'X;rm', '']) {
      assert.throws(() => buildRunScript({ cwd: '/w', command: 'true', stepDir: '/s', env: { [key]: 'v' } }), /invalid environment variable name/);
    }
  });

  test('written run.sh is executable and round-trips hostile values through bash', async () => {
    const root = await tempDir();
    const cwd = path.join(root, `cwd with spaces $HOME "q" \`bt\``);
    const stepDir = path.join(root, `step $(touch pwned) 'sq'`);
    await mkdir(cwd);
    const values = {
      WF_VAR_A: "it's a 'test'",
      WF_VAR_B: '$(touch pwned) `touch pwned` $HOME \\ "dq"',
      WF_VAR_C: 'line1\nline2',
      WF_VARS_JSON: JSON.stringify({ a: "it's", b: '$x' }),
    };
    const file = await writeRunScript({
      cwd,
      stepDir,
      env: values,
      command: 'printf "%s\\0" "$PWD" "$WF_VAR_A" "$WF_VAR_B" "$WF_VAR_C" "$WF_VARS_JSON" > out.bin; (exit 7) | cat',
    });
    assert.equal(file, path.join(stepDir, 'run.sh'));
    assert.equal((await stat(file)).mode & 0o777, 0o755);

    execFileSync('bash', [file], { cwd: root });
    const out = (await readFile(path.join(cwd, 'out.bin'), 'utf8')).split('\0').slice(0, -1);
    const realCwd = execFileSync('bash', ['-c', 'cd "$1" && pwd -P', '_', cwd], { encoding: 'utf8' }).trim();
    assert.ok(out[0] === cwd || out[0] === realCwd, `ran in ${out[0]}`);
    assert.deepEqual(out.slice(1), [values.WF_VAR_A, values.WF_VAR_B, values.WF_VAR_C, values.WF_VARS_JSON]);
    // pipefail: the failing left side of the pipe sets the exit code.
    assert.equal(await readFile(path.join(stepDir, 'exit'), 'utf8'), '7\n');
    await assert.rejects(stat(path.join(root, 'pwned')));
    await assert.rejects(stat(path.join(cwd, 'pwned')));
  });
});

describe('exit file', () => {
  test('parseExitFile accepts one complete integer only', () => {
    assert.equal(parseExitFile('0\n'), 0);
    assert.equal(parseExitFile('137\n'), 137);
    assert.equal(parseExitFile(' 3 '), 3);
    assert.equal(parseExitFile(''), undefined);
    assert.equal(parseExitFile('\n'), undefined);
    assert.equal(parseExitFile('12abc'), undefined);
    assert.equal(parseExitFile('1\n2\n'), undefined);
  });

  test('stepExit reads <stepDir>/exit', async () => {
    const dir = await tempDir();
    const ex = createExecutor();
    assert.equal(await ex.stepExit(dir), undefined);
    assert.equal(await ex.stepExit(path.join(dir, 'missing')), undefined);
    await writeFile(path.join(dir, 'exit'), '');
    assert.equal(await ex.stepExit(dir), undefined);
    await writeFile(path.join(dir, 'exit'), '42\n');
    assert.equal(await ex.stepExit(dir), 42);
  });

  test('tmux argument escaping and name validation', async () => {
    assert.equal(tmuxLiteral('/a/b'), '/a/b');
    assert.equal(tmuxLiteral('/a/b;'), '/a/b\\;');
    assert.equal(tmuxLiteral('a;b'), 'a;b');
    assert.equal(tmuxStartDir('/p/C# #S #{session_name} #(id)'), '/p/C## ##S ##{session_name} ##(id)');
    assert.equal(tmuxStartDir('/p/x#;'), '/p/x##\\;');
    const ex = createExecutor({ tmuxBin: '/nonexistent/tmux' });
    const dir = await tempDir();
    await assert.rejects(ex.runStep({ session: 'wf-a', windowName: 'step 1', cwd: dir, command: 'true', stepDir: dir }), /invalid tmux window name/);
    await assert.rejects(ex.runStep({ session: 'wf:a', windowName: 'step-1', cwd: dir, command: 'true', stepDir: dir }), /invalid tmux session name/);
    await assert.rejects(ex.ensureSession('wf.a', dir), /invalid tmux session name/);
    await assert.rejects(ex.killSession('a b'), /invalid tmux session name/);
    assert.equal(await ex.isSessionAlive('wf-a'), false, 'missing tmux binary reads as no session');
  });

  test('attachCommand', () => {
    assert.equal(createExecutor().attachCommand('wf-abc'), 'tmux attach -t wf-abc');
    assert.equal(createExecutor({ socketName: 's1' }).attachCommand('wf-abc'), 'tmux -L s1 attach -t wf-abc');
  });
});

const hasTmux = spawnSync('tmux', ['-V']).status === 0;

describe('tmux smoke', () => {
  test('session, step window, exit code, kill', { skip: hasTmux ? false : 'tmux not on PATH', timeout: 20_000 }, async () => {
    const socketName = `rails-test-${process.pid}-${Date.now()}`;
    const ex = createExecutor({ socketName });
    const session = `wf-smoke-${process.pid}`;
    const root = await tempDir();
    const cwd = path.join(root, "work dir #S 'q' $x;");
    const stepDir = path.join(root, 'steps', '0');
    await mkdir(cwd);
    const tmux = (...args: string[]) => execFileSync('tmux', ['-L', socketName, ...args], { encoding: 'utf8' }).trim();
    try {
      assert.equal(await ex.isSessionAlive(session), false);
      await ex.ensureSession(session, cwd);
      await ex.ensureSession(session, cwd); // idempotent
      assert.equal(await ex.isSessionAlive(session), true);
      assert.equal(await ex.isSessionAlive(`${session}-other`), false);
      assert.equal(await ex.isSessionAlive('wf-smoke'), false, 'no prefix matching');
      assert.match(tmux('show-options', '-t', session, 'remain-on-exit'), /remain-on-exit on/);
      const realCwd = execFileSync('bash', ['-c', 'cd "$1" && pwd -P', '_', cwd], { encoding: 'utf8' }).trim();
      const startPath = tmux('display-message', '-p', '-t', `=${session}:`, '#{pane_current_path}');
      assert.ok(startPath === cwd || startPath === realCwd, `session starts in ${startPath}`);

      await ex.runStep({
        session,
        windowName: 'step-0',
        cwd,
        stepDir,
        env: { WF_VAR_MSG: "hello 'tmux'" },
        command: 'echo "$WF_VAR_MSG" > msg.txt; (exit 3)',
      });
      let code: number | undefined;
      for (let i = 0; i < 100 && code === undefined; i++) {
        code = await ex.stepExit(stepDir);
        if (code === undefined) await new Promise((r) => setTimeout(r, 100));
      }
      assert.equal(code, 3);
      assert.equal(await readFile(path.join(cwd, 'msg.txt'), 'utf8'), "hello 'tmux'\n");
      // An instantly exiting command must leave its window too.
      const stepDir1 = path.join(root, 'steps', '1');
      await ex.runStep({ session, windowName: 'step-1', cwd, stepDir: stepDir1, command: 'true' });
      for (let i = 0; i < 100 && (await ex.stepExit(stepDir1)) === undefined; i++) await new Promise((r) => setTimeout(r, 100));
      assert.equal(await ex.stepExit(stepDir1), 0);
      await new Promise((r) => setTimeout(r, 300));
      // pane_dead_status is run.sh's own status; the step's code is the exit file's.
      const windows = tmux('list-windows', '-t', session, '-F', '#{window_name} #{pane_dead}');
      assert.match(windows, /^step-0 1$/m, 'step window stays open after exit');
      assert.match(windows, /^step-1 1$/m, 'fast step window stays open after exit');

      await ex.killSession(session);
      assert.equal(await ex.isSessionAlive(session), false);
      await ex.killSession(session); // idempotent
    } finally {
      spawnSync('tmux', ['-L', socketName, 'kill-server']);
    }
  });
});
