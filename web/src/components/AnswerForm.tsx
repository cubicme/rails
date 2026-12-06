import { useState } from 'react';
import type { Request, Run } from '../../../shared/types';
import { answerInput, answerProblem } from '../answer';
import { api, errorMessage } from '../api';
import { ErrorBanner } from './ErrorBanner';

interface Props {
  request: Request;
  /** The run after the answer or the decline. */
  onDone?: (run: Run) => void;
}

/**
 * Answers an open request: option buttons and an optional note (or, with no option chosen, the
 * user's own answer), or a required text answer.
 * Declining fails the run.
 */
export function AnswerForm({ request, onDone }: Props) {
  const [option, setOption] = useState<string>();
  const [text, setText] = useState('');
  const [decisions, setDecisions] = useState<Record<number, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const hasOptions = request.options.length > 0;
  const answers = request.questions?.map((question, i) => decisions[i]?.trim() && `${question.title}\n${decisions[i]}`);
  const reply = [...(answers ?? []), text].filter(Boolean).join('\n\n');
  const problem = answers?.some((value) => !value)
    ? 'Answer each decision.'
    : answerProblem(request, option, reply);

  const send = async (action: () => Promise<Run>) => {
    setBusy(true);
    setError(undefined);
    try {
      const run = await action();
      onDone?.(run);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  const answer = () => send(() => api.answerRequest(request.id, answerInput(request, option, reply)));
  const decline = () => {
    if (!window.confirm(`Decline "${request.title}"? The run fails.`)) return;
    void send(() => api.declineRequest(request.id));
  };

  return (
    <form
      className="answer-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (!problem) void answer();
      }}
    >
      {request.questions && (
        <ol>{request.questions.map((q, i) => {
          const update = (value: string) => setDecisions((previous) => ({ ...previous, [i]: value }));
          return (
            <li key={i}>
              <label>
                {q.title}
                {q.options.length ? (
                  <select value={decisions[i] ?? ''} disabled={busy} onChange={(e) => update(e.target.value)}>
                    <option value="">Choose an option</option>
                    {q.options.map((o) => <option key={o}>{o}</option>)}
                  </select>
                ) : (
                  <textarea value={decisions[i] ?? ''} disabled={busy} onChange={(e) => update(e.target.value)} />
                )}
              </label>
            </li>
          );
        })}</ol>
      )}
      {hasOptions && (
        <div className="answer-options" role="group" aria-label="Options">
          {request.options.map((o) => (
            <button
              key={o}
              type="button"
              className={option === o ? 'active' : ''}
              aria-pressed={option === o}
              disabled={busy}
              onClick={() => setOption(option === o ? undefined : o)}
            >
              {o}
            </button>
          ))}
        </div>
      )}
      <textarea
        rows={hasOptions ? 2 : 4}
        value={text}
        disabled={busy}
        onChange={(e) => setText(e.target.value)}
        placeholder={hasOptions ? 'Optional note, or your own answer instead of an option.' : answers ? 'Optional note for the step.' : 'Your answer.'}
      />
      <ErrorBanner error={error} onDismiss={() => setError(undefined)} />
      <div className="panel-actions">
        <button type="submit" className="primary" disabled={busy || !!problem} title={problem}>
          Answer
        </button>
        <button type="button" className="danger" disabled={busy} onClick={decline}>
          Decline
        </button>
        {problem && <span className="muted">{problem}</span>}
      </div>
    </form>
  );
}
