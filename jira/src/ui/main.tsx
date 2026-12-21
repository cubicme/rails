// The tab's entry: one dashboard, entered once before the first render. Entering is a read, so it is
// not an effect that React's development double-invoke could repeat.

import { createRoot } from 'react-dom/client';
import { App } from './App';
import { createApi } from './api';
import { createDashboard } from './dashboard';
import './styles.css';

const dashboard = createDashboard({ api: createApi() });
void dashboard.enter();
createRoot(document.getElementById('root')!).render(<App dashboard={dashboard} />);
