// Bash helpers shared by the harness adapters.

/** Single-quoted bash word: nothing inside is expanded. */
export function singleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * What makes a bare `tmux` command talk to the server the step's pane lives in. tmux sets both in
 * every pane, and a client that finds TMUX uses that server whatever TMUX_TMPDIR says. Unset for a
 * step that does not need its pane, so a `tmux kill-server` meant for a server the step started
 * itself cannot end the run (and every other run on the socket).
 */
export const TMUX_CLIENT_VARIABLES: readonly string[] = ['TMUX', 'TMUX_PANE'];

/**
 * Runs a rendered command (the runner's export line included) in a subshell of its own: `(`, one
 * `unset` line per group of names, the kind's own setup lines, the command, `)`. The unsets come
 * before the command's export line, so a login the server inherited never reaches the step and
 * only a runner whose env names it sets it again. Any bash command list works, the exit status is
 * the command's, and nothing leaks into the rest of run.sh. The command gets lines of its own, so a
 * trailing comment cannot swallow the closing parenthesis.
 */
export function inStepSubshell(command: string, unset: readonly (readonly string[])[], setup: readonly string[] = []): string {
  return ['(', ...unset.map((names) => `unset ${names.join(' ')}`), ...setup, command, ')'].join('\n');
}
