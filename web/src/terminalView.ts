// The run page receives the terminal view from three places: its poll, the reply to Reconnect and the
// reply to Rename. They can arrive out of order: a Rename reply made before a check can arrive after
// the poll that saw the check. The server orders every saved state of the run's terminal record with
// its revision, so the page keeps the view of the newer one.
import type { TerminalView } from '../../shared/api';

/**
 * The terminal view to show when `arrived` comes after `shown`: the one made from the later saved record
 * (the higher `revision`), with its name, access facts and closes together. Of the same record, the one
 * that arrived last, whose closes may have been read later. A view of another run replaces what is shown.
 *
 * Neither the name revision (it counts requests, and an answer to one does not change it) nor the check
 * time (a name can be shown without a check, and a new session has none yet) orders the views.
 */
export function reconcileTerminal(shown: TerminalView | undefined, arrived: TerminalView): TerminalView {
  if (!shown || shown.runId !== arrived.runId) return arrived;
  return arrived.revision < shown.revision ? shown : arrived;
}
