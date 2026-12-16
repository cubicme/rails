import type { Ready } from './sessionStore';

/** The saved views in stored order. Choosing one saves the choice. Disabled while a view write runs. */
export function ViewTabs({ session, onSelect }: { session: Ready; onSelect: (id: string) => void }) {
  return (
    <nav aria-label="Saved views" className="tabs">
      {session.views.map((view) => (
        <button key={view.id} type="button" aria-pressed={view.id === session.selectedId} disabled={session.busy > 0} onClick={() => onSelect(view.id)}>
          {view.name}
        </button>
      ))}
    </nav>
  );
}
