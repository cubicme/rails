// The HTTP API as a test sees it: a route table answering fetch, and a record of what was sent.

/** Answers one request; a string is sent as text/plain, anything else as JSON. */
export type Handler = (body: unknown, url: URL) => unknown;

export interface SentRequest {
  /** Like `POST /api/runs`, without the query. */
  route: string;
  body: unknown;
}

export interface FakeApi {
  sent: SentRequest[];
  /** The bodies sent to `route`, oldest first. */
  bodiesSentTo(route: string): unknown[];
}

/** Serves `routes` (keyed like `GET /api/contexts`) through the global fetch. Others get a 404. */
export function serveFakeApi(routes: Record<string, Handler>): FakeApi {
  const sent: SentRequest[] = [];
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://rails.test');
    const route = `${init?.method ?? 'GET'} ${url.pathname}`;
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    sent.push({ route, body });
    const handler = routes[route];
    if (!handler) return new Response(JSON.stringify({ error: `no fake for ${route}` }), { status: 404 });
    const answer = handler(body, url);
    return typeof answer === 'string'
      ? new Response(answer, { headers: { 'Content-Type': 'text/plain' } })
      : new Response(JSON.stringify(answer), { headers: { 'Content-Type': 'application/json' } });
  };
  return {
    sent,
    bodiesSentTo: (route) => sent.filter((r) => r.route === route).map((r) => r.body),
  };
}
