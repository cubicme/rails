// Ends an interactive agent whose turn is over (shared/close.ts): reads what its Stop hook asked for, and types /exit in the pane that
// the attempt's claim names, on the server that its launch was bound to. Never in what is found under that name or path now.
// The rules are in server/domain/close.ts. How far it got is saved before and after each step, so a restart of Rails goes on from there.

import path from 'node:path';
import type { CloseDelivery, CloseRequest } from '../../shared/close';
import { decideClose, deliveryOf, exitAnswered, isCloseDue, type CloseAccess, type ExitAnswer } from '../domain/close';
import type { AttemptRef, TerminalHost, TerminalWindow, WorkloadPort } from '../interfaces';
import { readJson, writeJsonAtomic } from '../store';
import { attemptDir } from './attemptFiles';
import { messageOf } from './attemptProtocol.mjs';

/** bin/claude-step names this file too. */
const REQUEST = 'close.json';
const DELIVERY = 'close-delivery.json';

type Found = { access: CloseAccess; window?: TerminalWindow };

export interface TurnCloser {
  closeTurn: WorkloadPort['closeTurn'];
  closeOf: WorkloadPort['closeOf'];
}

export function createTurnCloser({ host, observe, terminalOf, now = Date.now }: {
  host: Pick<TerminalHost, 'probe' | 'locate' | 'sendExit'>; now?: () => number;
} & Pick<WorkloadPort, 'observe' | 'terminalOf'>): TurnCloser {
  const deliveryFile = (ref: AttemptRef) => path.join(attemptDir(ref), DELIVERY);

  async function requestOf(ref: AttemptRef): Promise<CloseRequest | undefined> {
    const request = await readJson<CloseRequest>(path.join(attemptDir(ref), REQUEST));
    return request?.attempt === ref.attemptId && typeof request.id === 'string' && !Number.isNaN(Date.parse(request.notBefore)) ? request : undefined;
  }
  const unreachable = (why: string, repairable = false): Found => ({ access: { kind: 'unreachable', why, repairable } });

  /** Where the winning supervisor was started. Undefined when there is nothing to close any more. */
  async function find(ref: AttemptRef): Promise<Found | undefined> {
    const seen = await observe(ref);
    if (seen.kind === 'unknown') return unreachable(seen.reason);
    if (seen.kind !== 'alive' || seen.ended) return undefined;
    if (!seen.pane) return unreachable('the step does not say which pane it runs in');
    const bound = await terminalOf(ref);
    if (bound.kind !== 'known') return unreachable(bound.kind === 'unknown' ? bound.why : 'it is not recorded where the step was started');
    const { server } = bound.terminal;
    const access = await host.probe(server);
    if (access.kind === 'replaced') return { access };
    if (access.kind === 'disconnected') return unreachable(access.why, access.repairable);
    if (access.kind === 'ended') return unreachable(access.why);
    const located = await host.locate(server, seen.pane);
    if (located.kind !== 'found') return unreachable(located.kind === 'unknown' ? located.why : 'its pane is closed');
    return { access: { kind: 'ready' }, window: located.window };
  }

  /**
   * Whether the hook asked again since `request` was read: the agent ended another turn. The new request then goes on from its own
   * delay, and what this pass found or typed counts for nothing. Also when no other pass has seen the new request yet.
   * `unreadable`: no request can be read now. Nothing is typed then.
   */
  async function supersede(ref: AttemptRef, request: CloseRequest, delivery: CloseDelivery): Promise<'current' | 'replaced' | 'unreadable'> {
    const latest = await requestOf(ref);
    if (!latest) return 'unreadable';
    if (latest.id === request.id) return 'current';
    await writeJsonAtomic(deliveryFile(ref), deliveryOf(latest, delivery));
    return 'replaced';
  }

  return {
    async closeTurn(ref, mayClose) {
      const request = await requestOf(ref);
      if (!request) return;
      const file = deliveryFile(ref);
      const before = await readJson<CloseDelivery>(file);
      const delivery = deliveryOf(request, before);
      if (!isCloseDue(delivery, now())) {
        if (delivery !== before) await writeJsonAtomic(file, delivery);
        return;
      }
      const found = await find(ref);
      if (!found || (await supersede(ref, request, delivery)) !== 'current') return;
      const next = decideClose(delivery, found.access, now());
      if (!next.type) return writeJsonAtomic(file, next.delivery);
      await writeJsonAtomic(file, next.delivery);
      // Nothing is typed for a step that is to stop, or was repeated, or for a turn that the agent ended again, since this pass began.
      if (!(await mayClose()) || (await supersede(ref, request, next.delivery)) !== 'current') return;
      const answer: ExitAnswer = await host.sendExit(found.window!).catch((err: unknown) => ({ kind: 'unknown', why: messageOf(err) }));
      const saved = await readJson<CloseDelivery>(file);
      // What was typed is kept unless the hook asked again: a request that cannot be read now has not replaced this one.
      if (!saved || (await supersede(ref, request, saved)) === 'replaced') return;
      const answered = exitAnswered(saved, { request: request.id, revision: next.delivery.revision, answer }, now());
      if (answered) await writeJsonAtomic(file, answered);
    },
    closeOf: (ref) => readJson<CloseDelivery>(deliveryFile(ref)),
  };
}
