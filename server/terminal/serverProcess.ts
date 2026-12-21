import { execFile } from 'node:child_process';

/**
 * Whether this process has a Unix socket that was made at `socketPath`. The system keeps that name when the file is moved or
 * deleted, so it tells a terminal server that lost its socket from any other process with its PID.
 * Takes about 60 ms. Rejects when it cannot be told.
 */
export function hasSocketAt(pid: number, socketPath: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    // In any other locale lsof escapes the letters beyond ASCII, whatever Rails itself runs in.
    execFile('/usr/sbin/lsof', ['-nPw', '-a', '-p', String(pid), '-U', '-Fn'], { timeout: 5000, killSignal: 'SIGKILL', env: { PATH: '/usr/bin:/bin', LC_ALL: 'en_US.UTF-8' } }, (err, stdout, stderr) => {
      // It exits 1 and says nothing when there is nothing to list.
      if (err && (err.code !== 1 || stderr.trim())) return reject(new Error(`the sockets of process ${pid} could not be read: ${stderr.trim() || err.message}`));
      resolve(stdout.split('\n').includes(`n${socketPath}`));
    });
  });
}
