import type { TerminalSession } from '../interfaces';

const shellWord = (text: string) => (/^[\w./-]+$/.test(text) ? text : `'${text.replace(/'/g, `'\\''`)}'`);

/**
 * A command that the user may run much later, when another server can have the path and even the same ids. So the server compares
 * itself and the current boot, and attaches in the same step. Works in sh, bash, zsh and fish.
 */
export const attachCommand = ({ server, session }: TerminalSession): string =>
  `tmux -N -S ${shellWord(server.path)} if-shell -F "#{==:$(/usr/sbin/sysctl -n kern.bootsessionuuid)/#{pid}/#{start_time},${server.boot}/${server.pid}/${server.startedAt}}"` +
  ` "attach-session -t '\\${session}'" "display-message -p 'This terminal is gone: its server ended, or another one has its place.'"`;
