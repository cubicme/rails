import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import {
  buildRunScript,
  createExecutor,
  parseExitFile,
  sessionName,
  tmuxLiteral,
  tmuxStartDir,
  windowName,
  writeRunScript,
} from './executor';
import { singleQuote as shellSingleQuote } from './harness/shell';
import { escapeDoubleQuoted } from './workload/script';

const roots: string[] = [];
after(async () => {
  await Promise.all(roots.map((r) => rm(r, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'executor-test-'));
  roots.push(dir);
  return dir;
}

/**
 * A stand-in tmux binary: appends its argv to <dir>/calls (one arg per line, `---` after
 * each call) and keeps one session's existence in <dir>/alive.
 */
async function fakeTmux(dir: string): Promise<{ bin: string; calls: () => Promise<string[][]> }> {
  const bin = path.join(dir, 'fake-tmux');
  const state = shellSingleQuote(dir);
  await writeFile(
    bin,
    [
      '#!/bin/bash',
      `for a in "$@"; do printf '%s\\n' "$a"; done >> ${state}/calls`,
      `echo --- >> ${state}/calls`,
      'if [ "$1" = -L ]; then shift 2; fi',
      'case "$1" in',
      `  has-session) [ -e ${state}/alive ] || { echo "can't find session: $3" >&2; exit 1; } ;;`,
      `  new-session) touch ${state}/alive ;;`,
      `  kill-session) rm -f ${state}/alive ;;`,
      'esac',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  const calls = async () => {
    const text = await readFile(path.join(dir, 'calls'), 'utf8');
    return text.split('---\n').slice(0, -1).map((call) => call.split('\n').slice(0, -1));
  };
  return { bin, calls };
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
});

describe('tmux naming and arguments', () => {
  test('tmux argument escaping', () => {
    assert.equal(tmuxLiteral('/a/b'), '/a/b');
    assert.equal(tmuxLiteral('/a/b;'), '/a/b\\;');
    assert.equal(tmuxLiteral('a;b'), 'a;b');
    assert.equal(tmuxStartDir('/p/C# #S #{session_name} #(id)'), '/p/C## ##S ##{session_name} ##(id)');
    assert.equal(tmuxStartDir('/p/x#;'), '/p/x##\\;');
  });

  test('session is wf-<runId>, window is the step label <stepIndex>-<slug(stepName)>', () => {
    assert.equal(sessionName('3f2a-9c_X'), 'wf-3f2a-9c_X');
    assert.equal(sessionName('0c6d1b7e-5a43-4b8e-9f0a-2d6c8e1f4a77'), 'wf-0c6d1b7e-5a43-4b8e-9f0a-2d6c8e1f4a77');
    assert.equal(windowName(0, 'Setup'), '0-setup');
    assert.equal(windowName(12, 'Review Code!'), '12-review-code');
    assert.equal(windowName(3, '#;:.'), '3-step', 'a name without tmux-safe characters keeps its index');
    for (const bad of ['', 'a b', 'wf:a', 'a.b', 'a=b', "a'b", 'a;b', '$(x)', 'a\nb']) {
      assert.throws(() => sessionName(bad), /invalid run id/, JSON.stringify(bad));
    }
    for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(() => windowName(bad, 'Setup'), /invalid step index/, String(bad));
    }
  });

  test('invalid run ids and step indexes never reach tmux or the step directory', async () => {
    const dir = await tempDir();
    const fake = await fakeTmux(dir);
    const ex = createExecutor({ tmuxBin: fake.bin });
    const stepDir = path.join(dir, 'step');
    await assert.rejects(ex.runStep({ runId: 'wf:a', stepIndex: 1, stepName: 'Setup', cwd: dir, command: 'true', stepDir }), /invalid run id/);
    await assert.rejects(ex.runStep({ runId: 'a', stepIndex: -1, stepName: 'Setup', cwd: dir, command: 'true', stepDir }), /invalid step index/);
    await assert.rejects(ex.runStep({ runId: 'a', stepIndex: 0.5, stepName: 'Setup', cwd: dir, command: 'true', stepDir }), /invalid step index/);
    await assert.rejects(stat(stepDir), 'a refused step writes no run.sh');
    await assert.rejects(ex.ensureSession('a.b', dir), /invalid run id/);
    await assert.rejects(ex.killSession('a b'), /invalid run id/);
    assert.throws(() => ex.attachCommand('a b'), /invalid run id/);
    assert.equal(await ex.isSessionAlive('a:b'), false, 'no session can exist for an invalid run id');
    await assert.rejects(stat(path.join(dir, 'calls')), 'tmux was never called');
    await assert.rejects(createExecutor({ tmuxBin: '/nonexistent/tmux' }).isSessionAlive('a'), /ENOENT/);
  });

  test('only a missing server or the exact missing session proves absence', async () => {
    const dir = await tempDir();
    const bin = path.join(dir, 'tmux');
    const ex = createExecutor({ tmuxBin: bin, socketName: 'sock' });
    for (const message of [
      "can't find session: =wf-a",
      "can't find session: wf-a",
      'no server running on /tmp/tmux-501/sock',
      'error connecting to /tmp/tmux-501/sock (No such file or directory)',
    ]) {
      await writeFile(bin, `#!/bin/sh\necho "${message}" >&2\nexit 1\n`, { mode: 0o755 });
      assert.equal(await ex.isSessionAlive('a'), false);
    }
    for (const message of [
      "can't find session: =wf-other",
      'error connecting to /tmp/tmux-501/sock (Permission denied)',
      'server exited unexpectedly',
      '',
    ]) {
      await writeFile(bin, `#!/bin/sh\necho "${message}" >&2\nexit 1\n`);
      await assert.rejects(ex.isSessionAlive('a'), /has-session failed/);
      await assert.rejects(ex.killSession('a'), /has-session failed/);
      await assert.rejects(ex.ensureSession('a', dir), /has-session failed/);
    }
  });

  test('a timed-out probe cannot certify a kill, even if the command printed absence', async () => {
    const dir = await tempDir();
    const bin = path.join(dir, 'tmux');
    await writeFile(bin, `#!/bin/sh
echo "can't find session: =wf-a" >&2
exec sleep 5
`, { mode: 0o755 });
    const ex = createExecutor({ tmuxBin: bin, timeoutMs: 100 });
    await assert.rejects(ex.killSession('a'), /has-session failed/);
  });

  test('every method addresses the run by runId; runStep derives the window name', async () => {
    const dir = await tempDir();
    const fake = await fakeTmux(dir);
    const ex = createExecutor({ tmuxBin: fake.bin, socketName: 'sock' });
    const cwd = path.join(dir, 'w#1;');
    const stepDir = path.join(dir, 'steps', '4');

    assert.equal(await ex.isSessionAlive('r1'), false);
    await ex.ensureSession('r1', cwd);
    assert.equal(await ex.isSessionAlive('r1'), true);
    await ex.runStep({ runId: 'r1', stepIndex: 4, stepName: 'Code Review', cwd, command: 'true', stepDir, env: { WF_STEP_INDEX: '4' } });
    await ex.killSession('r1');
    assert.equal(await ex.isSessionAlive('r1'), false);
    await ex.killSession('r1'); // idempotent: no kill-session for a missing session

    const startDir = path.join(dir, 'w##1\\;');
    const s = ['-L', 'sock'];
    assert.deepEqual(await fake.calls(), [
      [...s, 'has-session', '-t', '=wf-r1'],
      [...s, 'has-session', '-t', '=wf-r1'],
      [...s, 'new-session', '-d', '-s', 'wf-r1', '-c', startDir],
      [...s, 'set-option', '-t', '=wf-r1:', 'remain-on-exit', 'on'],
      [...s, 'has-session', '-t', '=wf-r1'],
      [
        ...s, 'new-window', '-d', '-t', '=wf-r1:', '-n', '4-code-review', '-c', startDir,
        'bash', path.join(stepDir, 'run.sh'),
        ';',
        'set-option', '-w', '-t', '=wf-r1:=4-code-review', 'remain-on-exit', 'on',
      ],
      [...s, 'has-session', '-t', '=wf-r1'],
      [...s, 'kill-session', '-t', '=wf-r1'],
      [...s, 'has-session', '-t', '=wf-r1'],
      [...s, 'has-session', '-t', '=wf-r1'],
    ]);
    assert.equal(
      await readFile(path.join(stepDir, 'run.sh'), 'utf8'),
      buildRunScript({ cwd, command: 'true', stepDir, env: { WF_STEP_INDEX: '4' } }),
    );
  });

  test('attachCommand(runId)', () => {
    assert.equal(createExecutor().attachCommand('abc'), 'tmux attach -t wf-abc');
    assert.equal(createExecutor({ socketName: 's1' }).attachCommand('abc'), 'tmux -L s1 attach -t wf-abc');
  });
});

const hasTmux = spawnSync('tmux', ['-V']).status === 0;

describe('tmux smoke', () => {
  test('session, step window, exit code, kill', { skip: hasTmux ? false : 'tmux not on PATH', timeout: 20_000 }, async () => {
    const socketName = `rails-test-${process.pid}-${Date.now()}`;
    const ex = createExecutor({ socketName });
    const runId = `smoke-${process.pid}`;
    const session = `wf-${runId}`;
    const root = await tempDir();
    const cwd = path.join(root, "work dir #S 'q' $x;");
    const stepDir = path.join(root, 'steps', '0');
    await mkdir(cwd);
    const tmux = (...args: string[]) => execFileSync('tmux', ['-L', socketName, ...args], { encoding: 'utf8' }).trim();
    try {
      assert.equal(await ex.isSessionAlive(runId), false);
      await ex.ensureSession(runId, cwd);
      await ex.ensureSession(runId, cwd); // idempotent
      assert.equal(await ex.isSessionAlive(runId), true);
      assert.equal(await ex.isSessionAlive(`${runId}-other`), false);
      assert.equal(await ex.isSessionAlive('smoke'), false, 'no prefix matching');
      assert.equal(ex.attachCommand(runId), `tmux -L ${socketName} attach -t ${session}`);
      assert.match(tmux('show-options', '-t', session, 'remain-on-exit'), /remain-on-exit on/);
      const realCwd = execFileSync('bash', ['-c', 'cd "$1" && pwd -P', '_', cwd], { encoding: 'utf8' }).trim();
      const startPath = tmux('display-message', '-p', '-t', `=${session}:`, '#{pane_current_path}');
      assert.ok(startPath === cwd || startPath === realCwd, `session starts in ${startPath}`);

      await ex.runStep({
        runId,
        stepIndex: 0,
        stepName: 'Setup',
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
      await ex.runStep({ runId, stepIndex: 1, stepName: 'Planning', cwd, stepDir: stepDir1, command: 'true' });
      for (let i = 0; i < 100 && (await ex.stepExit(stepDir1)) === undefined; i++) await new Promise((r) => setTimeout(r, 100));
      assert.equal(await ex.stepExit(stepDir1), 0);
      await new Promise((r) => setTimeout(r, 300));
      // pane_dead_status is run.sh's own status; the step's code is the exit file's.
      const windows = tmux('list-windows', '-t', session, '-F', '#{window_name} #{pane_dead}');
      assert.match(windows, /^0-setup 1$/m, 'step window stays open after exit');
      assert.match(windows, /^1-planning 1$/m, 'fast step window stays open after exit');

      await ex.killSession(runId);
      assert.equal(await ex.isSessionAlive(runId), false);
      await ex.killSession(runId); // idempotent
    } finally {
      spawnSync('tmux', ['-L', socketName, 'kill-server']);
    }
  });

  test('two steps of one run at once: two live windows, their own exit files, both stopped by the kill', { skip: hasTmux ? false : 'tmux not on PATH', timeout: 20_000 }, async () => {
    const socketName = `rails-test-par-${process.pid}-${Date.now()}`;
    const ex = createExecutor({ socketName });
    const runId = `parallel-${process.pid}`;
    const session = `wf-${runId}`;
    const root = await tempDir();
    const cwd = path.join(root, 'work');
    await mkdir(cwd);
    const tmux = (...args: string[]) => execFileSync('tmux', ['-L', socketName, ...args], { encoding: 'utf8' }).trim();
    const until = async (done: () => Promise<boolean>) => {
      for (let i = 0; i < 100 && !(await done()); i++) await new Promise((r) => setTimeout(r, 100));
      assert.ok(await done(), 'condition reached within 10 s');
    };
    const exists = (file: string) => readFile(file).then(() => true, () => false);
    // Each step records its pid, then blocks until its own release file appears.
    const blocked = (name: string) =>
      `echo $$ > ${name}.pid; while [ ! -f ${name}.go ]; do sleep 0.1; done; echo ${name} > ${name}.out; (exit ${name === 'a' ? 4 : 5})`;
    const stepDirA = path.join(root, 'steps', '2');
    const stepDirB = path.join(root, 'steps', '3');
    try {
      await ex.ensureSession(runId, cwd);
      await ex.runStep({ runId, stepIndex: 2, stepName: 'Ideate A', cwd, stepDir: stepDirA, command: blocked('a') });
      await ex.runStep({ runId, stepIndex: 3, stepName: 'Ideate B', cwd, stepDir: stepDirB, command: blocked('b') });
      await until(async () => (await exists(path.join(cwd, 'a.pid'))) && (await exists(path.join(cwd, 'b.pid'))));
      const live = tmux('list-windows', '-t', session, '-F', '#{window_name} #{pane_dead}');
      assert.match(live, /^2-ideate-a 0$/m, 'A runs in its own live window');
      assert.match(live, /^3-ideate-b 0$/m, 'B runs in its own live window at the same time');

      // A finishes while B still runs: only A's exit file exists.
      await writeFile(path.join(cwd, 'a.go'), '');
      await until(async () => (await ex.stepExit(stepDirA)) !== undefined);
      assert.equal(await ex.stepExit(stepDirA), 4);
      assert.equal(await ex.stepExit(stepDirB), undefined);
      assert.equal(await readFile(path.join(cwd, 'a.out'), 'utf8'), 'a\n');

      // Killing the session stops B, which never wrote its output or exit file.
      const pidB = Number((await readFile(path.join(cwd, 'b.pid'), 'utf8')).trim());
      await ex.killSession(runId);
      assert.equal(await ex.isSessionAlive(runId), false);
      const alive = (pid: number) => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };
      await until(async () => !alive(pidB));
      assert.equal(await exists(path.join(cwd, 'b.out')), false);
      assert.equal(await ex.stepExit(stepDirB), undefined);
    } finally {
      spawnSync('tmux', ['-L', socketName, 'kill-server']);
    }
  });
});
