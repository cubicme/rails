// Ends an interactive agent whose turn is over (shared/close.ts): reads what its Stop hook asked for, and types /exit in the pane that
// the attempt's claim names, on the server that its launch was bound to. Never in what is found under that name or path now.
// Once Rails saw another server in the place of that binding, here or in the owner's view of the terminal, nothing is typed there
// again: the run's terminal record keeps that (TerminalReplacements), also when the original server listens there again later.
// The rules are in server/domain/close.ts. How far it got is saved before and after each step, so a restart of Rails goes on from there.

import path from 'node:path';
import type { CloseRequest, CloseState } from '../../shared/close';
import { decideClose, deliveryOf, exitAnswered, isCloseDue, isDeliveryDue, requestUnreadable, type CloseAccess, type ExitAnswer } from '../domain/close';
import type { AttemptRef, TerminalHost, TerminalReplacements, TerminalSession, TerminalWindow, WorkloadPort } from '../interfaces';
import { readJson, writeJsonAtomic } from '../store';
import { attemptDir } from './attemptFiles';
import { messageOf } from './attemptProtocol.mjs';

/** bin/claude-step names this file too. */
const REQUEST = 'close.json';
const DELIVERY = 'close-delivery.json';

type Found = { access: CloseAccess; window?: TerminalWindow };
/** A missing file is no request. A file that cannot be read or parsed is not that: the hook did ask, and Rails cannot tell what. */
type Asked = { kind: 'none' } | { kind: 'unreadable'; why: string } | { kind: 'request'; request: CloseRequest };

export interface TurnCloser {
  closeTurn: WorkloadPort['closeTurn'];
  closeOf: WorkloadPort['closeOf'];
  wakeClose: WorkloadPort['wakeClose'];
}

export function createTurnCloser({ host, observe, terminalOf, replacements, now = Date.now }: {
  host: Pick<TerminalHost, 'probe' | 'locate' | 'sendExit'>; replacements: TerminalReplacements; now?: () => number;
} & Pick<WorkloadPort, 'observe' | 'terminalOf'>): TurnCloser {
  const deliveryFile = (ref: AttemptRef) => path.join(attemptDir(ref), DELIVERY);
  /** Attempts whose terminal was found again: a delivery that waits for it is due at the next pass. */
  const woken = new Set<string>();

  async function requestOf(ref: AttemptRef): Promise<Asked> {
    const file = path.join(attemptDir(ref), REQUEST);
    let request: CloseRequest | undefined;
    try {
      request = await readJson<CloseRequest>(file);
    } catch (err) {
      return { kind: 'unreadable', why: err instanceof SyntaxError ? `${file}: ${err.message}` : messageOf(err) };
    }
    const valid = request?.attempt === ref.attemptId && typeof request.id === 'string' && !Number.isNaN(Date.parse(request.notBefore));
    return valid ? { kind: 'request', request: request! } : { kind: 'none' };
  }
  const unreachable = (why: string, repairable = false): Found => ({ access: { kind: 'unreachable', why, repairable } });

  async function closeBlockedByReplacement(runId: string, binding: TerminalSession): Promise<CloseAccess | undefined> {
    try {
      const why = await replacements.replacementReason(runId, binding);
      if (why !== undefined) return { kind: 'replaced', why };
    } catch (err) {
      return { kind: 'unreachable', repairable: false, why: `Rails cannot check whether this terminal server was replaced: ${messageOf(err)}` };
    }
  }

  /** Where the winning supervisor was started. Undefined when there is nothing to close any more. */
  async function find(runId: string, ref: AttemptRef): Promise<Found | undefined> {
    const seen = await observe(ref);
    if (seen.kind === 'unknown') return unreachable(seen.reason);
    if (seen.kind !== 'alive' || seen.ended) return undefined;
    if (!seen.pane) return unreachable('the step does not say which pane it runs in');
    const bound = await terminalOf(ref);
    if (bound.kind !== 'known') return unreachable(bound.kind === 'unknown' ? bound.why : 'it is not recorded where the step was started');
    const { server } = bound.terminal;
    const blocked = await closeBlockedByReplacement(runId, bound.terminal);
    if (blocked) return { access: blocked };
    const access = await host.probe(server);
    if (access.kind === 'disconnected') return unreachable(access.why, access.repairable);
    if (access.kind === 'ended') return unreachable(access.why);
    const located = access.kind === 'connected' ? await host.locate(server, seen.pane) : access;
    // Either check can prove replacement. Save it before the refusal so the owner's view cannot offer repair.
    if (located.kind === 'replaced') {
      await replacements.recordReplacement(runId, bound.terminal, located.why);
      return { access: located };
    }
    if (located.kind !== 'found') return unreachable(located.kind === 'unknown' ? located.why : 'its pane is closed');
    if (located.window.session !== bound.terminal.session) return unreachable('the step’s pane is no longer in its original session');
    return { access: { kind: 'ready' }, window: located.window };
  }

  return {
    async closeTurn(ref, { runId, mayClose }) {
      const file = deliveryFile(ref);
      const save = (state: CloseState) => writeJsonAtomic(file, state);
      const woke = woken.delete(ref.attemptId);
      const before = await readJson<CloseState>(file);
      // Not looked at again before its retry time.
      if (before?.state === 'unreadable' && !isCloseDue(before, now())) return;
      const asked = await requestOf(ref);
      if (asked.kind === 'unreadable') return save(requestUnreadable({ attempt: ref.attemptId, saved: before }, asked.why, now()));
      if (asked.kind === 'none') return;
      const { request } = asked;
      const delivery = deliveryOf(request, before);
      if (!isDeliveryDue(delivery, now(), woke)) {
        if (delivery !== before) await save(delivery);
        return;
      }
      /**
       * Before keys: whether the hook still asks for `request`, as when this pass began. It did not when it asked again (the agent
       * ended another turn: the new request goes on from its own delay, also when no other pass has seen it yet), or when its request
       * cannot be read now (what was under way goes on once it can). `saved`: what is saved now. Nothing is typed then.
       */
      const stillAsked = async (saved: CloseState) => {
        const latest = await requestOf(ref);
        if (latest.kind === 'request' && latest.request.id === request.id) return true;
        if (latest.kind === 'request') await save(deliveryOf(latest.request, saved));
        if (latest.kind === 'unreadable') await save(requestUnreadable({ attempt: ref.attemptId, saved, held: delivery }, latest.why, now()));
        return false;
      };
      const found = await find(runId, ref);
      if (!found || !(await stillAsked(delivery))) return;
      const next = decideClose(delivery, found.access, now());
      await save(next.delivery);
      if (!next.type) return;
      // Nothing is typed for a step that is to stop, or was repeated, or for a turn that the agent ended again, since this pass began.
      if (!(await mayClose()) || !(await stillAsked(next.delivery))) return;
      // Access may have saved a replacement during the pane lookup or run authorization.
      const blocked = await closeBlockedByReplacement(runId, found.window!);
      if (blocked) return save(decideClose(next.delivery, blocked, now()).delivery);
      const answer: ExitAnswer = await host.sendExit(found.window!).catch((err: unknown) => ({ kind: 'unknown', why: messageOf(err) }));
      const saved = await readJson<CloseState>(file);
      if (!saved) return;
      // What was typed is kept unless the hook asked again: a request that cannot be read, or is gone, has not replaced this one.
      const latest = await requestOf(ref);
      if (latest.kind === 'request' && latest.request.id !== request.id) return save(deliveryOf(latest.request, saved));
      const answered = exitAnswered(saved, { request: request.id, revision: next.delivery.revision, answer }, now());
      if (answered) await save(answered);
    },
    closeOf: (ref) => readJson<CloseState>(deliveryFile(ref)),
    wakeClose(ref) { woken.add(ref.attemptId); },
  };
}
