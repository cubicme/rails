import { useState } from 'react';
import type { Board, BoardReason, IssueQuery, ProjectKey, Relationship, SortField } from '../domain';
import { MAX_NAME, type View } from '../views';
import type { Dashboard } from './dashboard';
import { problemText } from './problemText';
import type { Ready } from './sessionStore';
import { useStore } from './store';

const RELATIONSHIPS: Array<{ value: Relationship; label: string }> = [
  { value: 'creator', label: 'Created by me' },
  { value: 'assignee', label: 'Assigned to me' },
  { value: 'unassigned', label: 'Unassigned' },
];
const SORTS: Array<{ value: SortField; label: string }> = [
  { value: 'created', label: 'Newest created' },
  { value: 'updated', label: 'Newest updated' },
];

const REASON_TEXT: Record<BoardReason, string> = {
  no_credentials: 'the dashboard has no Jira REST login',
  not_verified: 'not verified yet',
};

/** What stands in the way of every board, when none can be chosen. */
function noBoardText(boards: Board[]): string {
  if (boards.length === 0) return 'Jira lists no board for your account.';
  return boards.every((b) => b.reason === 'no_credentials')
    ? 'No board can be chosen: the dashboard has no Jira REST login (JIRA_EMAIL and JIRA_API_TOKEN).'
    : 'No board can be chosen yet: none has been verified (JIRA_VERIFIED_BOARDS).';
}

/** The controls of one view. Its state is its own: nothing reaches the stored view until a save succeeds. */
export function ViewEditor({ dashboard, session, view, onClose }: { dashboard: Dashboard; session: Ready; view: View; onClose: () => void }) {
  const projects = useStore(dashboard.projects.store);
  const boards = useStore(dashboard.boards.store);
  const savedBoard = view.query.scope.kind === 'board' ? view.query.scope : undefined;
  // The scope is Projects (one or more, or all) or one Board. A board lists unassigned issues only.
  const [mode, setMode] = useState<'projects' | 'board'>(savedBoard ? 'board' : 'projects');
  const [board, setBoard] = useState<{ boardId: number; boardName: string } | undefined>(savedBoard);
  const [all, setAll] = useState(view.query.scope.kind === 'all');
  const [keys, setKeys] = useState<ProjectKey[]>(view.query.scope.kind === 'projects' ? view.query.scope.keys : []);
  const [relationship, setRelationship] = useState<Relationship>(view.query.relationship);
  const [sort, setSort] = useState<SortField>(view.query.sort);
  const [hideFinished, setHideFinished] = useState(view.query.hideFinished);
  const [name, setName] = useState(view.name);
  const [confirmRemove, setConfirmRemove] = useState(false);

  const inBoard = mode === 'board';
  const query = (): IssueQuery => ({
    scope: inBoard && board ? { kind: 'board', ...board } : all ? { kind: 'all' } : { kind: 'projects', keys },
    relationship: inBoard ? 'unassigned' : relationship,
    sort,
    hideFinished,
  });

  const known: Board[] = boards.kind === 'ready' ? boards.items : [];
  const chosen = known.filter((b) => b.available);
  // A saved board the list does not hold stays visible, so saving never drops it unseen.
  const boardOptions = [
    ...known,
    ...(savedBoard && !known.some((b) => b.id === savedBoard.boardId) ? [{ id: savedBoard.boardId, name: savedBoard.boardName, type: '', available: false } satisfies Board] : []),
  ];
  const boardChoiceOpen = boards.kind === 'ready' && chosen.length > 0;

  const listed = projects.kind === 'ready' ? projects.items : [];
  const choices = [
    ...listed.map((p) => ({ key: p.key, label: `${p.key} · ${p.name}` })),
    // A saved key the list does not hold stays visible, so saving never drops it unseen.
    ...keys.filter((k) => !listed.some((p) => p.key === k)).map((k) => ({ key: k, label: k })),
  ];

  const cleanName = name.trim();
  const takenBy = (except?: string) => session.views.some((v) => v.id !== except && v.name.toLowerCase() === cleanName.toLowerCase());
  // Save as new needs a name no view has; Rename needs one no other view has and that differs from this one.
  const canSaveAsNew = cleanName !== '' && !takenBy();
  const canRename = cleanName !== '' && cleanName !== view.name && !takenBy(view.id);
  const nameProblem = cleanName === '' ? 'Give the view a name.' : takenBy(view.id) ? 'A view with this name already exists.' : undefined;
  const scopeProblem = inBoard ? (board ? undefined : 'Choose a board.') : !all && keys.length === 0 ? 'Choose at least one project, or all projects.' : undefined;
  const writing = session.pending > 0;
  const lastView = session.views.length <= 1;

  const done = (result: { ok: boolean }) => {
    if (result.ok) onClose();
  };

  return (
    <div className="box editor" data-testid="editor">
      <fieldset className="scope">
        <legend>Show issues from</legend>
        <label className="check">
          <input type="radio" name="scope-mode" checked={!inBoard} onChange={() => setMode('projects')} /> Projects
        </label>
        <label className="check">
          <input type="radio" name="scope-mode" checked={inBoard} disabled={!inBoard && !boardChoiceOpen} onChange={() => setMode('board')} /> Board
        </label>
        {!inBoard && !boardChoiceOpen && (
          <p className="hint" data-testid="board-why">
            {boards.kind === 'ready' ? noBoardText(boards.items) : boards.kind === 'failed' ? 'Boards could not be loaded.' : 'Loading boards…'}
          </p>
        )}
        {boards.kind === 'failed' && (
          <p role="alert">
            {problemText(boards.problem)}{' '}
            <button type="button" onClick={() => void dashboard.boards.load()}>
              Reload boards
            </button>
          </p>
        )}
      </fieldset>
      {inBoard ? (
        <div className="boardpick">
          <label>
            Board
            <select
              value={board ? String(board.boardId) : ''}
              onChange={(e) => {
                const picked = boardOptions.find((b) => String(b.id) === e.target.value);
                // An unavailable board cannot be chosen, whatever the control let through.
                if (picked && (picked.available || picked.id === savedBoard?.boardId)) setBoard({ boardId: picked.id, boardName: picked.name });
              }}
            >
              {board === undefined && <option value="">Choose a board</option>}
              {boardOptions.map((b) => (
                <option key={b.id} value={String(b.id)} disabled={!b.available}>
                  {b.available ? b.name : `${b.name} (not available${b.reason ? `: ${REASON_TEXT[b.reason]}` : ''})`}
                </option>
              ))}
            </select>
          </label>
          <p className="hint" data-testid="board-hint">
            A board lists its unassigned issues only, so Relationship is fixed at Unassigned. For every unassigned issue of a project, choose Projects and Unassigned.
          </p>
          {scopeProblem && <p role="alert">{scopeProblem}</p>}
        </div>
      ) : (
        <fieldset className="projects">
          <legend>Projects</legend>
          <label className="check">
            <input
              type="checkbox"
              checked={all}
              onChange={(e) => {
                setAll(e.target.checked);
                if (e.target.checked) setKeys([]);
              }}
            />{' '}
            All projects
          </label>
          {projects.kind === 'loading' && <p role="status">Loading projects…</p>}
          {projects.kind === 'failed' && (
            <p role="alert">
              {problemText(projects.problem)}{' '}
              <button type="button" onClick={() => void dashboard.projects.load()}>
                Reload projects
              </button>
            </p>
          )}
          {choices.map((choice) => (
            <label className="check" key={choice.key}>
              <input
                type="checkbox"
                checked={keys.includes(choice.key)}
                onChange={(e) => {
                  setKeys(e.target.checked ? [...keys, choice.key] : keys.filter((k) => k !== choice.key));
                  if (e.target.checked) setAll(false);
                }}
              />{' '}
              {choice.label}
            </label>
          ))}
          {scopeProblem && <p role="alert">{scopeProblem}</p>}
        </fieldset>
      )}
      <div className="two">
        <label>
          Relationship
          <select value={inBoard ? 'unassigned' : relationship} disabled={inBoard} onChange={(e) => setRelationship(e.target.value as Relationship)}>
            {RELATIONSHIPS.map((r) => (
              <option key={r.value} value={r.value}>
                {r.label}
              </option>
            ))}
          </select>
        </label>
        <label>
          Sort
          <select value={sort} onChange={(e) => setSort(e.target.value as SortField)}>
            {SORTS.map((s) => (
              <option key={s.value} value={s.value}>
                {s.label}
              </option>
            ))}
          </select>
        </label>
      </div>
      <label className="check">
        <input type="checkbox" checked={hideFinished} onChange={(e) => setHideFinished(e.target.checked)} /> Hide finished
      </label>
      <p className="hint">Excludes issues in the Done category or with a resolution.</p>
      <label>
        View name
        <input type="text" value={name} maxLength={MAX_NAME} onChange={(e) => setName(e.target.value)} />
      </label>
      {nameProblem ? <p role="alert">{nameProblem}</p> : <p className="hint">Change the name to use Rename or Save as new.</p>}
      <div className="actions">
        <button type="button" className="primary" disabled={writing || scopeProblem !== undefined} onClick={() => void dashboard.saveChanges(view.id, query()).then(done)}>
          Save changes
        </button>
        <button type="button" disabled={writing || scopeProblem !== undefined || !canSaveAsNew} onClick={() => void dashboard.saveAsNew({ name: cleanName, query: query() }).then(done)}>
          Save as new
        </button>
        <button type="button" disabled={writing || !canRename} onClick={() => void dashboard.rename(view.id, cleanName).then(done)}>
          Rename
        </button>
        {confirmRemove ? (
          <>
            <button type="button" className="danger" disabled={writing} onClick={() => void dashboard.remove(view.id).then(done)}>
              Remove “{view.name}”
            </button>
            <button type="button" onClick={() => setConfirmRemove(false)}>
              Keep
            </button>
          </>
        ) : (
          <button type="button" disabled={writing || lastView} title={lastView ? 'The last view cannot be removed.' : undefined} onClick={() => setConfirmRemove(true)}>
            Remove
          </button>
        )}
        <button type="button" className="end" onClick={onClose}>
          Cancel
        </button>
      </div>
    </div>
  );
}
