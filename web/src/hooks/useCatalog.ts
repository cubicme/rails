import { useEffect, useState } from 'react';
import type { Catalog } from '../../../shared/broker';
import { errorMessage } from '../api';
import { useBroker } from '../BrokerContext';
import type { BrokerPort } from '../ports/broker';

/** A catalog that offers nothing, for code that needs one while the real one loads. */
export const EMPTY_CATALOG: Catalog = { models: [], harnesses: [], accounts: [] };

/**
 * The catalog only changes with a broker restart, so it is read once per page load: once per port,
 * and main.tsx makes one port. A failed read is forgotten, so the next mount tries again.
 */
const cache = new WeakMap<BrokerPort, Promise<Catalog>>();

function loadCatalog(broker: BrokerPort): Promise<Catalog> {
  let cached = cache.get(broker);
  if (!cached) {
    const read = broker.catalog().catch((err: unknown) => {
      if (cache.get(broker) === read) cache.delete(broker);
      throw err;
    });
    cache.set(broker, read);
    cached = read;
  }
  return cached;
}

export interface CatalogState {
  /** Undefined while loading or after a failure. */
  catalog: Catalog | undefined;
  error: string | undefined;
}

/** The broker's catalog, shared by every component on the page. */
export function useCatalog(): CatalogState {
  const broker = useBroker();
  const [state, setState] = useState<CatalogState>({ catalog: undefined, error: undefined });

  useEffect(() => {
    let cancelled = false;
    loadCatalog(broker).then(
      (catalog) => !cancelled && setState({ catalog, error: undefined }),
      (err) => !cancelled && setState({ catalog: undefined, error: errorMessage(err) }),
    );
    return () => {
      cancelled = true;
    };
  }, [broker]);

  return state;
}
