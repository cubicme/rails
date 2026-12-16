// The draft: one ticket staged for Rails, the destination chosen by hand, a note, and what the one
// start came to (design D9 and D10). Rules this file keeps:
//  - Every command is a plain function called from an event handler, never from an effect.
//  - `start()` checks and sets `submitting` in the same synchronous step, so two clicks make one call.
//  - While `submitting`, every command that changes the draft is refused: nothing can move the draft to
//    another ticket while the answer for the first one is on its way.
//  - A chosen context or workflow is valid only while the loaded list holds it. Nothing is preselected,
//    and a choice that disappeared is cleared with a message, never replaced by another.

import { composeRequest, type IssueKey, type Site, type Ticket } from '../domain';
import { NOTE_LIMIT, type Api, type ContextRow, type LaunchAnswer, type WorkflowRow } from './api';
import { createStore } from './store';

/** The private drag data. Text and links dragged from elsewhere carry other types and are ignored. */
export const DRAG_TYPE = 'application/x-jira-dispatch-issue';

export interface IssueRef {
  id: string;
  key: IssueKey;
  summary: string;
}

export type Launch =
  | { kind: 'idle' }
  | { kind: 'submitting'; launchId: string; issueId: string; request: string }
  | { kind: 'started'; runId: string; runUrl: string }
  | { kind: 'rejected'; message: string; problems: string[] }
  | { kind: 'offline' }
  /** The dashboard checked the request and sent nothing to Rails. */
  | { kind: 'refused' }
  | { kind: 'unconfirmed'; message?: string };

export interface Draft {
  issue: IssueRef;
  contextId: string | null;
  workflowId: string | null;
  note: string;
  launch: Launch;
  /** Why a choice was cleared. Shown until the user chooses again. */
  contextNotice?: string;
  workflowNotice?: string;
}

export type RailsLoad<T> = { kind: 'idle' } | { kind: 'loading' } | { kind: 'failed' } | { kind: 'ready'; items: T[] };

export interface DraftState {
  draft: Draft | null;
  /** A ticket the user dropped while a draft exists: waiting for Replace or Keep. */
  replacing: IssueRef | null;
  /** A short message about the last command that changed nothing, such as a ticket that left the list. */
  message?: string;
  contexts: RailsLoad<ContextRow>;
  workflows: RailsLoad<WorkflowRow>;
  /** Runs started in this session, by issue ID, to mark the cards. */
  started: Readonly<Record<string, { runId: string; runUrl: string }>>;
  /** Counts staged drafts, so the panel can move focus to the first field of a new one. */
  staged: number;
}

export interface DraftDeps {
  api: Api;
  /** Looks an issue ID up in the rows on screen. Only such an ID can be staged. */
  findIssue(id: string): Ticket | undefined;
  site(): Site | undefined;
  newLaunchId?: () => string;
}

const CONTEXT_GONE = 'The context you chose is no longer in Rails. Choose another one.';
const WORKFLOW_GONE = 'The workflow you chose is no longer in Rails. Choose another one.';

const ref = (t: Pick<Ticket, 'id' | 'key' | 'summary'>): IssueRef => ({ id: t.id, key: t.key, summary: t.summary });

/** True when the list has loaded and holds `id`. A list that has not loaded holds nothing. */
const holds = (list: RailsLoad<{ id: string }>, id: string | null): boolean => list.kind === 'ready' && id !== null && list.items.some((x) => x.id === id);

/** The launch states in which Start run may be pressed. `unconfirmed` is locked until the user allows another start. */
const STARTABLE = new Set<Launch['kind']>(['idle', 'rejected', 'offline', 'refused']);

/** Whether Start run may be pressed: both choices are in the loaded lists, the note fits and no start is pending or locked. */
export function canStart(s: DraftState): boolean {
  const d = s.draft;
  return d !== null && STARTABLE.has(d.launch.kind) && holds(s.contexts, d.contextId) && holds(s.workflows, d.workflowId) && d.note.length <= NOTE_LIMIT;
}

export function createDraftStore(deps: DraftDeps) {
  const { api } = deps;
  const newLaunchId = deps.newLaunchId ?? (() => globalThis.crypto.randomUUID());
  const store = createStore<DraftState>({ draft: null, replacing: null, contexts: { kind: 'idle' }, workflows: { kind: 'idle' }, started: {}, staged: 0 });
  let generation = 0;

  const isSubmitting = (s: DraftState) => s.draft?.launch.kind === 'submitting';
  /** A draft whose fields may be changed: there is one, nothing is pending and it has not started. */
  const editable = (s: DraftState): Draft | undefined => {
    const d = s.draft;
    return d && d.launch.kind !== 'submitting' && d.launch.kind !== 'started' ? d : undefined;
  };

  /** Clears a choice that the loaded lists no longer hold. Not while a start is pending: it was made with that choice. */
  function reconcile(): void {
    const s = store.get();
    const d = s.draft;
    if (!d || isSubmitting(s)) return;
    let next = d;
    if (s.contexts.kind === 'ready' && d.contextId !== null && !holds(s.contexts, d.contextId)) {
      next = { ...next, contextId: null, contextNotice: CONTEXT_GONE };
    }
    if (s.workflows.kind === 'ready' && d.workflowId !== null && !holds(s.workflows, d.workflowId)) {
      next = { ...next, workflowId: null, workflowNotice: WORKFLOW_GONE };
    }
    if (next !== d) store.set({ ...s, draft: next });
  }

  /** Reads both lists again. Start stays disabled until both have loaded. */
  function reloadLists(): void {
    const g = ++generation;
    store.update((s) => ({ ...s, contexts: { kind: 'loading' }, workflows: { kind: 'loading' } }));
    void api.contexts().then((r) => {
      if (g !== generation) return;
      store.update((s) => ({ ...s, contexts: r.ok ? { kind: 'ready', items: r.value } : { kind: 'failed' } }));
      reconcile();
    });
    void api.workflows().then((r) => {
      if (g !== generation) return;
      store.update((s) => ({ ...s, workflows: r.ok ? { kind: 'ready', items: r.value } : { kind: 'failed' } }));
      reconcile();
    });
  }

  function begin(issue: IssueRef): void {
    store.update((s) => ({
      ...s,
      draft: { issue, contextId: null, workflowId: null, note: '', launch: { kind: 'idle' } },
      replacing: null,
      message: undefined,
      staged: s.staged + 1,
    }));
    reloadLists();
  }

  function settle(launchId: string, answer: LaunchAnswer): void {
    const s = store.get();
    const d = s.draft;
    // The outcome belongs to the launch that asked, and only to it.
    if (!d || d.launch.kind !== 'submitting' || d.launch.launchId !== launchId) return;
    const { issueId } = d.launch;
    const set = (launch: Launch, extra: Partial<DraftState> = {}) => store.set({ ...s, ...extra, draft: { ...d, launch } });
    if (answer.kind === 'refused') set({ kind: 'refused' });
    else if (answer.kind === 'unconfirmed') set({ kind: 'unconfirmed' });
    else {
      const o = answer.outcome;
      if (o.kind === 'started') set({ kind: 'started', runId: o.runId, runUrl: o.runUrl }, { started: { ...s.started, [issueId]: { runId: o.runId, runUrl: o.runUrl } } });
      else if (o.kind === 'rejected') set({ kind: 'rejected', message: o.message, problems: o.problems });
      else if (o.kind === 'offline') set({ kind: 'offline' });
      else set(o.message === undefined ? { kind: 'unconfirmed' } : { kind: 'unconfirmed', message: o.message });
    }
    // A rejection may mean a choice was deleted: read both lists again. Any other outcome re-checks the choices against the lists as they are.
    if (answer.kind === 'outcome' && answer.outcome.kind === 'rejected') reloadLists();
    else reconcile();
  }

  return {
    store,

    /** Stages the ticket with this ID, if it is in the rows on screen. A draft in progress asks first. */
    stage(issueId: string): void {
      const s = store.get();
      if (isSubmitting(s)) return;
      const ticket = deps.findIssue(issueId);
      if (!ticket) return;
      const d = s.draft;
      if (d && d.launch.kind !== 'started') {
        // The same ticket again changes nothing; another one waits for an answer.
        store.set({ ...s, replacing: d.issue.id === ticket.id ? null : ref(ticket), message: undefined });
        return;
      }
      begin(ref(ticket));
    },

    /** Replace: a blank draft for the waiting ticket. No note and no choice carries over. */
    confirmReplace(): void {
      const s = store.get();
      if (isSubmitting(s) || !s.replacing) return;
      const ticket = deps.findIssue(s.replacing.id);
      if (!ticket) {
        store.set({ ...s, replacing: null, message: 'That ticket is no longer in the list. Your draft is unchanged.' });
        return;
      }
      begin(ref(ticket));
    },

    keepDraft(): void {
      const s = store.get();
      if (s.replacing) store.set({ ...s, replacing: null });
    },

    setContext(id: string | null): void {
      const s = store.get();
      const d = editable(s);
      if (!d) return;
      // Only an ID the loaded list holds, or none. Never a guess.
      if (id !== null && !holds(s.contexts, id)) return;
      store.set({ ...s, draft: { ...d, contextId: id, contextNotice: undefined } });
    },

    setWorkflow(id: string | null): void {
      const s = store.get();
      const d = editable(s);
      if (!d) return;
      if (id !== null && !holds(s.workflows, id)) return;
      store.set({ ...s, draft: { ...d, workflowId: id, workflowNotice: undefined } });
    },

    setNote(note: string): void {
      const s = store.get();
      const d = editable(s);
      if (d) store.set({ ...s, draft: { ...d, note } });
    },

    /** The one launch action. Checks, locks and sends in one synchronous step. */
    start(): void {
      const s = store.get();
      const d = s.draft;
      const site = deps.site();
      if (!d || !site || !canStart(s)) return;
      const launchId = newLaunchId();
      const request = composeRequest(site, d.issue.key, d.note);
      // Locked before the call: a second click in the same tick finds `submitting` and stops at canStart.
      store.set({ ...s, replacing: null, message: undefined, draft: { ...d, launch: { kind: 'submitting', launchId, issueId: d.issue.id, request } } });
      void api
        .launch({ launchId, issueKey: d.issue.key, contextId: d.contextId as string, workflowId: d.workflowId as string, note: d.note })
        .then((answer) => settle(launchId, answer));
    },

    /** After `unconfirmed`, and only by the user's own press: the draft may be started again. */
    allowAnotherStart(): void {
      const s = store.get();
      const d = s.draft;
      if (d?.launch.kind === 'unconfirmed') store.set({ ...s, draft: { ...d, launch: { kind: 'idle' } } });
    },

    clear(): void {
      const s = store.get();
      if (isSubmitting(s) || !s.draft) return;
      store.set({ ...s, draft: null, replacing: null, message: undefined });
    },

    reloadLists(): void {
      if (!isSubmitting(store.get())) reloadLists();
    },
  };
}

export type DraftStore = ReturnType<typeof createDraftStore>;
