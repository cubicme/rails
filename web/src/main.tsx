import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@xyflow/react/dist/style.css';
import './styles.css';
import { createBrokerHttp } from './adapters/brokerHttp';
import App from './App';
import { BrokerProvider } from './BrokerContext';

const root = document.getElementById('root');
if (!root) throw new Error('Missing #root element');

// The only place that picks the broker adapter; components reach it through useBroker().
const broker = createBrokerHttp();

createRoot(root).render(
  <StrictMode>
    <BrokerProvider port={broker}>
      <App />
    </BrokerProvider>
  </StrictMode>,
);
