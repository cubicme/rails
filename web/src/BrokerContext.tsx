// Hands the broker port to the components. main.tsx provides the HTTP adapter; tests provide a fake.
import { createContext, useContext, type ReactNode } from 'react';
import type { BrokerPort } from './ports/broker';

const BrokerContext = createContext<BrokerPort | undefined>(undefined);

export function BrokerProvider({ port, children }: { port: BrokerPort; children: ReactNode }) {
  return <BrokerContext.Provider value={port}>{children}</BrokerContext.Provider>;
}

/** The broker port of the nearest BrokerProvider. */
export function useBroker(): BrokerPort {
  const port = useContext(BrokerContext);
  if (!port) throw new Error('useBroker needs a <BrokerProvider> above it.');
  return port;
}
