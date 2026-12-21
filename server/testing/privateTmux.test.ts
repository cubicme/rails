// The test's own tmux server ends with the test, also when the process list cannot be read.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { openFor } from './contracts';
import { privateTmux, reader, type PrivateTmux } from './privateTmux';

const smoke = { skip: spawnSync('tmux', ['-V']).status === 0 ? false : 'tmux not on PATH', timeout: 45_000 };
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
/** The stage closes once. The test closes it itself. If setup failed before that, the hook closes it, and the server
 * that the stage started still answers on its socket. */
function closeOnce(t: TestContext, s: PrivateTmux): () => Promise<void> {
  let closing: Promise<void> | undefined;
  const close = () => (closing ??= s.close());
  t.after(() => (closing ? closing.then(() => undefined, () => undefined) : close())); // the test already saw the result
  return close;
}

test('a failed process lookup still ends the servers that the stage started and removes its directory', smoke, async (t) => {
  let asked = 0;
  const s = await privateTmux({ processes: async () => { asked++; throw new Error('/bin/ps did not answer'); } });
  const close = closeOnce(t, s);
  const pids: number[] = [];
  t.after(() => { for (const pid of pids) if (alive(pid)) process.kill(pid, 'SIGKILL'); }); // if close did not
  pids.push((await s.show('a', '0-x')).server.pid);
  await s.lose(); // Now only its PID finds it.
  assert.ok(existsSync(s.file), 'the host saved the server, so close looks it up');
  await assert.rejects(close(), (err: Error) => /saved terminal servers could not be checked \(\/bin\/ps did not answer\)/.test(err.message) && /ps did not answer/.test(String(err.cause)));
  assert.equal(asked, 1);
  assert.deepEqual([pids.filter(alive), existsSync(s.dir)], [[], false]);
});

test('close with a readable process list finds and ends a saved server that only its record names', smoke, async (t) => {
  const s = await privateTmux();
  const close = closeOnce(t, s);
  // Opened by another host, as by Rails, and never asked for its PID: only the saved record names it.
  const opened = await openFor(s.another(), { socket: s.socket, runId: 'a', label: '0-x', cwd: s.dir, argv: reader(path.join(s.dir, 'typed')) });
  assert.equal(opened.kind, 'opened');
  const { pid } = opened.kind === 'opened' ? opened.window.server : { pid: 0 };
  t.after(() => { if (alive(pid)) process.kill(pid, 'SIGKILL'); }); // if close did not
  rmSync(s.socketPath);
  await close();
  assert.deepEqual([alive(pid), existsSync(s.dir)], [false, false]);
});
