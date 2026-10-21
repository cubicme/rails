import { useState } from 'react';
import {
  createBrowserRouter,
  isRouteErrorResponse,
  Link,
  NavLink,
  Outlet,
  RouterProvider,
  useLocation,
  useRouteError,
  type RouteObject,
} from 'react-router-dom';
import { api } from './api';
import { usePoll } from './hooks/usePoll';
import ContextsPage from './pages/ContextsPage';
import InboxPage from './pages/InboxPage';
import RunDetailPage from './pages/RunDetailPage';
import RunsPage from './pages/RunsPage';
import WorkflowEditorPage from './pages/WorkflowEditorPage';
import WorkflowsPage from './pages/WorkflowsPage';

function Layout() {
  const { pathname } = useLocation();
  const workflowsActive = pathname === '/' || pathname.startsWith('/workflows');
  // Informational only: a failed poll shows no count.
  const openRequests = usePoll(() => api.listRequests('open'), 5000, []).data?.length ?? 0;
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
        </nav>
      </header>
      <main className="main">
        <Outlet />
      </main>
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
      { path: 'workflows/:id', element: <WorkflowEditorPage /> },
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
