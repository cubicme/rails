import { useCallback, useEffect, useRef } from 'react';
import { useBlocker, type BlockerFunction } from 'react-router-dom';

const DEFAULT_MESSAGE = 'You have unsaved changes. Leave this page and discard them?';

/**
 * Asks for confirmation before in-app navigation (react-router blocker) or closing the tab
 * while `dirty` is true. Call `bypassNext()` right before a navigation that must not be blocked.
 */
export function useUnsavedChangesGuard(dirty: boolean, message = DEFAULT_MESSAGE) {
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  const bypassRef = useRef(false);

  const shouldBlock = useCallback<BlockerFunction>(({ currentLocation, nextLocation }) => {
    if (bypassRef.current) {
      bypassRef.current = false;
      return false;
    }
    return dirtyRef.current && currentLocation.pathname !== nextLocation.pathname;
  }, []);
  const blocker = useBlocker(shouldBlock);

  useEffect(() => {
    if (blocker.state !== 'blocked') return;
    if (window.confirm(message)) blocker.proceed();
    else blocker.reset();
  }, [blocker, message]);

  useEffect(() => {
    if (!dirty) return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [dirty]);

  const bypassNext = useCallback(() => {
    bypassRef.current = true;
  }, []);
  return { bypassNext };
}
