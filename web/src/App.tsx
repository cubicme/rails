import { useState } from 'react';
import {
  createBrowserRouter,
  isRouteErrorResponse,
  Link,
  NavLink,
  Outlet,
  RouterProvider,
  useLocation,
  useMatches,
  useRouteError,
  type RouteObject,
} from 'react-router-dom';
import { api } from './api';
import { AccountUsage } from './components/AccountUsage';
import { usePoll } from './hooks/usePoll';
import { SidebarSlotContext } from './layout/PageSidebar';
import ContextsPage from './pages/ContextsPage';
import InboxPage from './pages/InboxPage';
import RunDetailPage from './pages/RunDetailPage';
import RunsPage from './pages/RunsPage';
import WorkflowEditorPage from './pages/WorkflowEditorPage';
import WorkflowsPage from './pages/WorkflowsPage';

/** What a route can say about the layout, through its `handle`. */
interface LayoutHandle {
  /** False: the page has no app sidebar (the workflow editor has its own panels). */
  sidebar?: boolean;
}

/** False when a matched route turns the app sidebar off. */
function useSidebarShown(): boolean {
  return !useMatches().some((match) => (match.handle as LayoutHandle | undefined)?.sidebar === false);
}

function Layout() {
  const { pathname } = useLocation();
  const workflowsActive = pathname === '/' || pathname.startsWith('/workflows');
  // Informational only: a failed poll shows no count.
  const openRequests = usePoll(() => api.listRequests('open'), 5000, []).data?.length ?? 0;
  const sidebar = useSidebarShown();
  // The slot element, known after it mounts. State, not a ref, so the pages render again and their
  // PageSidebar finds it.
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  return (
    <div className="app">
      <header className="topbar">
        <Link to="/" className="brand">
          Rails
        </Link>
        <nav>
          <NavLink to="/" className={() => (workflowsActive ? 'active' : '')}>
            Workflows
          </NavLink>
          <NavLink to="/contexts">Contexts</NavLink>
          <NavLink to="/runs">Runs</NavLink>
          <NavLink to="/inbox">
            Inbox
            {openRequests > 0 && (
              <span className="badge status-waiting" title={`${openRequests} open request${openRequests === 1 ? '' : 's'}`}>
                {openRequests}
              </span>
            )}
          </NavLink>
          {/* The dashboard is its own app, so this is a plain link: the browser loads its page. */}
          <a href="/jira/">Jira</a>
        </nav>
      </header>
      {sidebar ? (
        <SidebarSlotContext.Provider value={slot}>
          <main className="main with-sidebar">
            <div className="main-column">
              <Outlet />
            </div>
            <aside className="app-sidebar" aria-label="Sidebar">
              <div className="sidebar-slot" ref={setSlot} />
              <AccountUsage />
            </aside>
          </main>
        </SidebarSlotContext.Provider>
      ) : (
        <main className="main">
          <Outlet />
        </main>
      )}
    </div>
  );
}

function RouteError() {
  const error = useRouteError();
  const message = isRouteErrorResponse(error)
    ? `${error.status} ${error.statusText}`
    : error instanceof Error
      ? error.message
      : String(error);
  return (
    <div className="page">
      <h1>Something went wrong</h1>
      <div className="error-banner">{message}</div>
      <Link to="/">Back to workflows</Link>
    </div>
  );
}

function NotFound() {
  return (
    <div className="page">
      <h1>Not found</h1>
      <Link to="/">Back to workflows</Link>
    </div>
  );
}

/** The app's pages under its layout. */
export const routes: RouteObject[] = [
  {
    path: '/',
    element: <Layout />,
    errorElement: <RouteError />,
    children: [
      { index: true, element: <WorkflowsPage /> },
      // The editor fills the whole area beside its own panels: no app sidebar there.
      { path: 'workflows/:id', element: <WorkflowEditorPage />, handle: { sidebar: false } satisfies LayoutHandle },
      { path: 'contexts', element: <ContextsPage /> },
      { path: 'runs', element: <RunsPage /> },
      { path: 'runs/:id', element: <RunDetailPage /> },
      { path: 'inbox', element: <InboxPage /> },
      { path: '*', element: <NotFound /> },
    ],
  },
];

export const routerFuture = {
  v7_relativeSplatPath: true,
  v7_fetcherPersist: true,
  v7_normalizeFormMethod: true,
  v7_partialHydration: true,
  v7_skipActionErrorRevalidation: true,
};

export default function App() {
  // A data router is required for useBlocker (unsaved-changes guard in the workflow editor).
  const [router] = useState(() => createBrowserRouter(routes, { future: routerFuture }));
  return <RouterProvider router={router} future={{ v7_startTransition: true }} />;
}
