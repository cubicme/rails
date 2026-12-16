import { useStore } from './store';
import type { SessionStore } from './sessionStore';

/** The title, the Jira site and the way back to Rails. */
export function Header({ session }: { session: SessionStore }) {
  const state = useStore(session.store);
  return (
    <header className="top">
      <div>
        <strong>
          Rails <span aria-hidden="true">/</span> <b>Jira</b>
        </strong>
        {state.kind === 'ready' && <small data-testid="site">{state.site}</small>}
        {state.kind === 'ready' && (
          <a className="end" href={state.railsWebUrl}>
            Rails
          </a>
        )}
      </div>
    </header>
  );
}
