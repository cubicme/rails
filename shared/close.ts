// How an interactive agent whose turn is over is ended: its program waits at a prompt until `/exit` is typed there. The agent's Stop
// hook asks for that (CloseRequest), and Rails types it and keeps how that goes (CloseDelivery). Both are in the attempt's own
// directory. Neither says that the step has ended: only its real exit does.

/** Written by bin/claude-stop-hook.mjs. A later turn of the same agent replaces it, with another `id`. */
export interface CloseRequest { attempt: string; id: string; at: string; /** So that the agent can finish its hook first. */ notBefore: string }

/**
 * What the owner can do about a close that waits. Cancel is always possible too, but what the turn left in the agent is then lost.
 * - `repair`: make the terminal's server reachable again. Rails goes on by itself after that.
 * - `exit-by-hand`: type /exit in the step's terminal.
 * - `cancel`: nothing else is left that is safe, unless a terminal of the owner is still attached to the agent.
 */
export type CloseAction = 'repair' | 'exit-by-hand' | 'cancel';

export interface CloseDelivery {
  attempt: string;
  /** CloseRequest.id. */
  request: string;
  /** Grows with every change, so that an answer that comes late names the state it belongs to. */
  revision: number;
  /**
   * - `waiting`: not typed yet, or in doubt. Rails tries again at `nextTryAt`.
   * - `sending`: Rails was about to type it. Found after a restart, nobody knows whether it did.
   * - `sent`: the terminal took the keys. They are not typed again.
   * - `refused`: never typed for this request: its terminal was replaced by another one (R7).
   */
  state: 'waiting' | 'sending' | 'sent' | 'refused';
  /** When the turn ended. */
  since: string;
  tries: number;
  nextTryAt?: string;
  /** Why the agent still runs, for the owner. */
  reason?: string;
  action?: CloseAction;
}
