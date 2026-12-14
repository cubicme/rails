import { useState } from 'react';
import type { Request, Run } from '../../../shared/types';
import { AnswerForm } from './AnswerForm';
import { ArtifactText } from './ArtifactText';

interface Props {
  request: Request;
  messageArtifact?: string;
  bytes?: number;
  onDone?: (run: Run) => void;
  onError?: () => void;
}

/** The local reply stays available when the person needs it or Plannotator is unavailable. */
export function RequestBody({ request, messageArtifact, bytes, onDone, onError }: Props) {
  const [answeringHere, setAnsweringHere] = useState(false);
  const isOpen = request.status === 'open';
  const hasReview = isOpen && !!request.review?.threadId && !request.review.error;
  const showLocal = !hasReview || answeringHere;
  return (
    <>
      {hasReview && (
        <button type="button" className="small" aria-expanded={showLocal} onClick={() => setAnsweringHere(!answeringHere)}>
          {answeringHere ? 'Hide Rails form' : 'Answer in Rails'}
        </button>
      )}
      <div hidden={!showLocal} onFocusCapture={() => setAnsweringHere(true)}>
        {showLocal && messageArtifact && (
          <StepMessage runId={request.runId} name={messageArtifact} bytes={bytes} initiallyOpen={isOpen} />
        )}
        {isOpen && <AnswerForm request={request} onDone={onDone} onError={onError} />}
      </div>
    </>
  );
}

function StepMessage({ runId, name, bytes, initiallyOpen }: {
  runId: string; name: string; bytes?: number; initiallyOpen: boolean;
}) {
  const [open, setOpen] = useState(initiallyOpen);
  return (
    <details className="request-message" open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>Message from the step</summary>
      {open && <ArtifactText brief runId={runId} name={name} bytes={bytes} />}
    </details>
  );
}
