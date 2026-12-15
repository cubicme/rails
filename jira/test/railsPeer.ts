// A loopback HTTP peer that stands in for the Rails API. It records every request and answers each
// list with what the test gave it: a value to send as JSON, or a function that writes the response.

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { TestContext } from 'node:test';

type Responder = (res: http.ServerResponse) => void;
/** A JSON value to send, or a function that writes the whole response. */
type Answer = Responder | object;

export interface RailsPeer {
  /** Origin, such as http://127.0.0.1:54321. The API lives under /api. */
  url: string;
  requests: { method: string; url: string }[];
}

export async function railsPeer(t: TestContext, answers: Partial<Record<'contexts' | 'workflows', Answer>>): Promise<RailsPeer> {
  const requests: RailsPeer['requests'] = [];
  const server = http.createServer((req, res) => {
    requests.push({ method: req.method ?? '', url: req.url ?? '' });
    const name = req.url === '/api/contexts' ? 'contexts' : req.url === '/api/workflows' ? 'workflows' : undefined;
    const answer = name ? answers[name] : undefined;
    if (typeof answer === 'function') return (answer as Responder)(res);
    if (answer === undefined) {
      res.writeHead(404, { 'content-type': 'application/json' }).end('{"error":"not found"}');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(answer));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests };
}

/** An address on loopback where nothing listens. */
export async function closedPort(): Promise<string> {
  const server = http.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return `http://127.0.0.1:${port}`;
}
