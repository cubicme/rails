// Script steps: plain bash, no agent. Output (stdout+stderr) is the step's last message.

import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { ScriptRunner } from '../interfaces';
import { TMUX_CLIENT_VARIABLES, inStepSubshell } from './shell';

/** Double-quoted bash word. */
function dq(value: string): string {
  return `"${value.replace(/["\\$`]/g, '\\$&')}"`;
}

export function createScriptRunner(): ScriptRunner {
  return {
    async command(inv, scriptSource) {
      const dir = path.dirname(inv.promptFile);
      const scriptPath = path.join(dir, 'script.sh');
      let body = scriptSource.replace(/\r\n/g, '\n');
      if (!body.endsWith('\n')) body += '\n';
      await mkdir(dir, { recursive: true });
      await writeFile(scriptPath, body, { mode: 0o755 });
      await chmod(scriptPath, 0o755); // mode above only applies when the file is created
      // Without the tmux client variables: a script that starts or stops a tmux server of its own
      // must not reach the one its pane lives in.
      return inStepSubshell(`bash ${dq(scriptPath)} 2>&1 | tee ${dq(inv.logFile)}`, [TMUX_CLIENT_VARIABLES]);
    },

    async readLastMessage(inv) {
      try {
        return (await readFile(inv.logFile, 'utf8')).trim();
      } catch {
        return undefined;
      }
    },
  };
}
