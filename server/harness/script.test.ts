import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { statSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { AgentInvocation } from '../interfaces';
import { createScriptRunner } from './index';

let tmp: string;
let inv: AgentInvocation;

beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'rails-script-'));
  const stepDir = path.join(tmp, 'runs', 'r1', 'steps', '0');
  await mkdir(stepDir, { recursive: true });
  inv = {
    promptFile: path.join(stepDir, 'prompt.md'),
    logFile: path.join(stepDir, 'log.txt'),
    lastMessageFile: path.join(stepDir, 'last.md'),
    cwd: path.join(tmp, 'repo'),
  };
});

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

describe('script runner', () => {
  it('writes an executable script.sh next to the prompt file and returns a tee command', async () => {
    const runner = createScriptRunner();
    const cmd = await runner.command(inv, 'echo hello');
    const scriptPath = path.join(path.dirname(inv.promptFile), 'script.sh');
    assert.equal(cmd, `(\nunset TMUX TMUX_PANE\nbash "${scriptPath}" 2>&1 | tee "${inv.logFile}"\n)`);
    assert.equal(await readFile(scriptPath, 'utf8'), 'echo hello\n');
    assert.equal(statSync(scriptPath).mode & 0o777, 0o755);
  });

  it("a script cannot reach the tmux server its pane lives in: tmux's client variables are gone", async () => {
    const cmd = await createScriptRunner().command(inv, 'echo "tmux=[$TMUX] pane=[$TMUX_PANE]"');
    const res = spawnSync('bash', ['-c', cmd], { encoding: 'utf8', env: { ...process.env, TMUX: '/tmp/tmux-501/default,1,0', TMUX_PANE: '%3' } });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout, 'tmux=[] pane=[]\n');
  });

  it('overwrites an existing script and keeps it executable', async () => {
    const runner = createScriptRunner();
    const scriptPath = path.join(path.dirname(inv.promptFile), 'script.sh');
    await writeFile(scriptPath, 'old', { mode: 0o600 });
    await runner.command(inv, 'echo new\r\necho line2\n');
    assert.equal(await readFile(scriptPath, 'utf8'), 'echo new\necho line2\n');
    assert.equal(statSync(scriptPath).mode & 0o777, 0o755);
  });

  it('runs the script, tees stdout+stderr to the log and keeps its exit code (with pipefail)', async () => {
    const runner = createScriptRunner();
    await mkdir(inv.cwd, { recursive: true });
    const cmd = await runner.command(
      inv,
      'echo "out in $(basename "$PWD")"\necho "err" >&2\necho "OUTCOME: retry"\nexit 3',
    );
    const res = spawnSync('bash', ['-c', `set -o pipefail\n${cmd}`], { cwd: inv.cwd, encoding: 'utf8' });
    assert.equal(res.status, 3);
    assert.equal(await readFile(inv.logFile, 'utf8'), 'out in repo\nerr\nOUTCOME: retry\n');
    assert.equal(await runner.readLastMessage(inv), 'out in repo\nerr\nOUTCOME: retry');
  });

  it('quotes paths containing shell-special characters', async () => {
    const runner = createScriptRunner();
    const weird = path.join(tmp, 'we"ird $dir `x`');
    const weirdInv = { ...inv, promptFile: path.join(weird, 'prompt.md'), logFile: path.join(weird, 'log.txt') };
    const cmd = await runner.command(weirdInv, 'echo ok');
    const res = spawnSync('bash', ['-c', `set -o pipefail\n${cmd}`], { cwd: tmp, encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(await runner.readLastMessage(weirdInv), 'ok');
  });

  it('readLastMessage returns undefined when no log exists', async () => {
    assert.equal(await createScriptRunner().readLastMessage(inv), undefined);
  });
});
