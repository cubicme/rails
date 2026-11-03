// The broker over HTTP: the contract in shared/broker.ts, read through the Vite proxy at /broker.
// Errors are ApiErrors, like the rails API's (web/src/api.ts).
import type { AccountAvailability, AssignmentRecord, Catalog, CostReport } from '../../../shared/broker';
import { responseError } from '../api';
import type { BrokerPort } from '../ports/broker';

export function createBrokerHttp(base = '/broker'): BrokerPort {
  const get = async <T>(path: string): Promise<T> => {
    const url = base + path;
    const res = await fetch(url, { headers: { Accept: 'application/json' } });
    const text = await res.text();
    if (!res.ok) throw responseError('GET', url, res, text);
    return JSON.parse(text) as T;
  };
  return {
    catalog: () => get<Catalog>('/catalog'),
    availability: (refresh = false) => get<AccountAvailability[]>(`/availability${refresh ? '?refresh=1' : ''}`),
    assignments: (limit) => get<AssignmentRecord[]>(`/assignments?limit=${limit}`),
    costs: (range) => get<CostReport>(`/costs?${new URLSearchParams(range)}`),
  };
}
