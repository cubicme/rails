// The app's right sidebar and what a page puts into it. Contract of round 8 (PLAN.md).
//
// The layout (App.tsx) renders one sidebar on every page except the workflow editor: at the top the
// slot a page fills, under it the account usage. A page fills the slot by rendering
// <PageSidebar>…</PageSidebar> anywhere in its tree; the children appear in the sidebar, above the
// usage, through a portal. A page rendered without the layout (a journey test, a page on its own)
// has no slot: PageSidebar then renders its children in place, so the page still works.

import { createContext, type ReactNode } from 'react';

/**
 * The slot element of the sidebar. `undefined`: no layout above (render in place). `null`: the
 * layout is there but its slot is not mounted yet (render nothing this pass).
 */
export const SidebarSlotContext = createContext<HTMLElement | null | undefined>(undefined);

/** Puts `children` into the app sidebar above the account usage, or in place when there is no sidebar. */
export function PageSidebar(_props: { children: ReactNode }): ReactNode {
  throw new Error('not implemented: wave 8.2');
}
