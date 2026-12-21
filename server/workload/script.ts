// The bash script that runs a step's command.

import { singleQuote } from '../harness/shell';
import type { WorkloadSpec } from '../interfaces';

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Escapes a value for use inside bash double quotes. Only \ " $ and ` are special
 * there (history expansion is off in scripts), so a path like `/tmp/$(x)` stays literal.
 */
export function escapeDoubleQuoted(value: string): string {
  return value.replace(/[\\"$`]/g, (c) => `\\${c}`);
}

/**
 * Line by line:
 *   #!/bin/bash
 *   set -o pipefail
 *   cd "<cwd>" || exit 1       (its supervisor starts it there; this only keeps the command from running anywhere else)
 *   export KEY='value'          (one line per env entry; value single-quote escaped)
 *   <command>
 * The script's exit code is the command's.
 */
export function commandScript({ cwd, command, env = {} }: WorkloadSpec): string {
  const lines = ['#!/bin/bash', 'set -o pipefail', `cd "${escapeDoubleQuoted(cwd)}" || exit 1`];
  for (const [key, value] of Object.entries(env)) {
    if (!ENV_NAME.test(key)) throw new Error(`invalid environment variable name: ${JSON.stringify(key)}`);
    lines.push(`export ${key}=${singleQuote(String(value))}`);
  }
  return `${[...lines, command].join('\n')}\n`;
}
