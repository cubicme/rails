// The app's right sidebar and what a page puts into it. Contract of round 8 (PLAN.md).
//
// The layout (App.tsx) renders one sidebar on every page except the workflow editor: at the top the
// slot a page fills, under it the account usage. A page fills the slot by rendering
// <PageSidebar>…</PageSidebar> anywhere in its tree; the children appear in the sidebar, above the
// usage, through a portal. A page rendered without the layout (a journey test, a page on its own)
// has no slot: PageSidebar then renders its children in place, so the page still works.

import { createContext, useContext, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

/**
 * The slot element of the sidebar. `undefined`: no layout above (render in place). `null`: the
 * layout is there but its slot is not mounted yet (render nothing this pass).
 */
export const SidebarSlotContext = createContext<HTMLElement | null | undefined>(undefined);

/** Puts `children` into the app sidebar above the account usage, or in place when there is no sidebar. */
export function PageSidebar({ children }: { children: ReactNode }): ReactNode {
  const slot = useContext(SidebarSlotContext);
  if (slot === undefined) return children;
  // The layout learns its slot element only after its first commit. Showing the children in place
  // for that one pass would mount them twice (once here, once in the slot), so wait for the slot.
  if (slot === null) return null;
  return createPortal(children, slot);
}
