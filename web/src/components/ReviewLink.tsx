import type { Request } from '../../../shared/types';

export function ReviewLink({ request }: { request: Request }) {
  const review = request.review;
  if (!review) return null;
  return (
    <div>
      {review.threadId && (
        <a
          className={request.status === 'open' ? 'review-link primary' : 'review-link'}
          href={`/api/runs/${encodeURIComponent(request.runId)}/requests/${encodeURIComponent(request.id)}/review`}
          target="_blank"
          rel="noreferrer"
        >
          {request.status === 'open' ? 'Review and comment' : 'View review'}
        </a>
      )}
      {review.error && <p role="status">Plannotator: {review.error}</p>}
      {!review.threadId && !review.error && request.status === 'open' && <span>Preparing review…</span>}
    </div>
  );
}
