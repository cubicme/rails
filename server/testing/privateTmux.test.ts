// The test's own tmux server ends with the test, also when the process list cannot be read.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { test } from 'node:test';
import { privateTmux } from './privateTmux';

const smoke = { skip: spawnSync('tmux', ['-V']).status === 0 ? false : 'tmux not on PATH', timeout: 45_000 };
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('a failed process lookup still ends the servers that the stage started and removes its directory', smoke, async (t) => {
  let asked = 0;
  const s = await privateTmux({ processes: async () => { asked++; throw new Error('/bin/ps did not answer'); } });
  t.after(() => { for (const pid of pids) if (alive(pid)) process.kill(pid, 'SIGKILL'); });
  const window = await s.show('a', '0-x');
  const pids = [window.server.pid];
  await s.lose(); // Now only its PID finds it.
  assert.ok(existsSync(s.file), 'the host saved the server, so close looks it up');
  await assert.rejects(s.close(), (err: Error) => /saved terminal servers could not be checked/.test(err.message) && /ps did not answer/.test(String(err.cause)));
  assert.equal(asked, 1);
  assert.deepEqual([pids.filter(alive), existsSync(s.dir)], [[], false]);
});

test('close with a readable process list ends every saved server of its own and nothing else', smoke, async () => {
  const s = await privateTmux();
  const window = await s.show('a', '0-x');
  await s.lose();
  await s.close();
  assert.deepEqual([alive(window.server.pid), existsSync(s.dir)], [false, false]);
});
