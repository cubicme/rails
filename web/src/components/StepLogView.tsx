import { useEffect, useLayoutEffect, useRef } from 'react';
import { api } from '../api';
import { usePoll } from '../hooks/usePoll';
import { ErrorBanner } from './ErrorBanner';

const TAIL_BYTES = 20000;

interface Props {
  runId: string;
  index: number;
  onAttachCommand?: (command: string) => void;
}

/** Polls the step log tail every 2 s while mounted and keeps the view pinned to the bottom. */
export function StepLogView({ runId, index, onAttachCommand }: Props) {
  const { data, error } = usePoll(() => api.stepLog(runId, index, TAIL_BYTES), 2000, [runId, index]);
  const preRef = useRef<HTMLPreElement>(null);
  const pinnedRef = useRef(true);

  useEffect(() => {
    if (data?.attachCommand) onAttachCommand?.(data.attachCommand);
  }, [data?.attachCommand, onAttachCommand]);

  useLayoutEffect(() => {
    const pre = preRef.current;
    if (pre && pinnedRef.current) pre.scrollTop = pre.scrollHeight;
  }, [data?.log]);

  const onScroll = () => {
    const pre = preRef.current;
    if (pre) pinnedRef.current = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 24;
  };

  return (
    <div className="step-log">
      <ErrorBanner error={error} />
      <pre ref={preRef} className="log" onScroll={onScroll}>
        {data ? data.log || '(empty log)' : 'Loading log...'}
      </pre>
    </div>
  );
}
