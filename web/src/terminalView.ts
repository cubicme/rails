// The run page receives the terminal view from three places: its poll, the reply to Reconnect and the
// reply to Rename. They can arrive out of order: a Reconnect reply made before a Rename can arrive after
// the Rename reply. Each view carries how fresh its parts are, so the page keeps the newest of each.
import type { TerminalView } from '../../shared/api';

/**
 * The terminal view to show when `arrived` comes after `shown`:
 * - the name with the higher revision (the server gives each accepted name a higher one), so an older or
 *   unnamed view does not take back a newer name;
 * - the access facts and waiting closes of the view the server checked last (`checkedAt`), the arriving
 *   one when either view has no check time.
 * A view of another run replaces what is shown.
 */
export function reconcileTerminal(shown: TerminalView | undefined, arrived: TerminalView): TerminalView {
  if (!shown || shown.runId !== arrived.runId) return arrived;
  const older = shown.checkedAt !== undefined && arrived.checkedAt !== undefined && arrived.checkedAt < shown.checkedAt;
  const base = older ? shown : arrived;
  const name = newerName(shown.name, arrived.name);
  const { name: _dropped, ...rest } = base;
  return name ? { ...rest, name } : rest;
}

function newerName(shown: TerminalView['name'], arrived: TerminalView['name']): TerminalView['name'] {
  if (!shown) return arrived;
  if (!arrived || arrived.revision < shown.revision) return shown;
  return arrived;
}
