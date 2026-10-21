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
 * Answers an open request: option buttons and an optional note, or a required text answer.
 * Declining fails the run.
 */
export function AnswerForm({ request, onDone }: Props) {
  const [option, setOption] = useState<string>();
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const hasOptions = request.options.length > 0;
  const problem = answerProblem(request, option, text);

  const send = async (action: () => Promise<Run>) => {
    setBusy(true);
    setError(undefined);
    try {
      onDone?.(await action());
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  const answer = () => send(() => api.answerRequest(request.id, answerInput(request, option, text)));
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
        placeholder={hasOptions ? 'Optional note for the step.' : 'Your answer.'}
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
