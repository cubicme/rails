// An in-memory stand-in for the Rails HTTP API: contexts, workflows and runs, enough for the flow check
// to create a pair, start runs and read them back. It records every request. A run answers `running`
// once and `done` after, like a script-only run that finishes quickly.

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { TestContext } from 'node:test';

export interface FakeRails {
  /** API base, such as http://127.0.0.1:54321/api. */
  api: string;
  requests: { method: string; url: string; body?: unknown }[];
  runs: any[];
}

export interface FakeRailsOptions {
  /** Runs that exist before the check starts. */
  seedRuns?: unknown[];
  /** Start every run without the workflow's default variables. */
  dropVariables?: boolean;
  /** Start every run with the request text cut short. */
  mangleRequest?: boolean;
}

export async function fakeRails(t: TestContext, options: FakeRailsOptions = {}): Promise<FakeRails> {
  const contexts: any[] = [];
  const workflows: any[] = [];
  const state: FakeRails = { api: '', requests: [], runs: [...(options.seedRuns ?? [])] };
  let n = 0;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const method = req.method ?? '';
      const url = req.url ?? '';
      const text = Buffer.concat(chunks).toString('utf8');
      const body = text ? JSON.parse(text) : undefined;
      state.requests.push({ method, url, ...(body === undefined ? {} : { body }) });
      const send = (status: number, value: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
      const id = (kind: string) => `${kind}-${++n}`;
      const runId = /^\/api\/runs\/([^/]+)$/.exec(url)?.[1];
      if (method === 'GET' && url === '/api/runs') return send(200, state.runs.map(({ id }) => ({ id })));
      if (method === 'GET' && runId) {
        const run = state.runs.find((r) => r.id === runId);
        if (!run) return send(404, { error: 'Run not found' });
        run.status = run.polled ? 'done' : 'running';
        run.polled = true;
        return send(200, run);
      }
      if (method === 'GET' && url === '/api/contexts') return send(200, contexts);
      if (method === 'GET' && url === '/api/workflows') return send(200, workflows);
      if (method === 'POST' && url === '/api/contexts') return send(201, (contexts.push({ id: id('ctx'), ...body }), contexts.at(-1)));
      if (method === 'POST' && url === '/api/workflows') return send(201, (workflows.push({ id: id('wf'), version: 1, ...body }), workflows.at(-1)));
      if (method === 'POST' && url === '/api/runs') {
        const workflow = workflows.find((w) => w.id === body?.workflowId);
        const context = contexts.find((c) => c.id === body?.contextId);
        if (!workflow || !context || Object.keys(body).sort().join() !== 'contextId,request,workflowId') return send(400, { error: 'bad start' });
        const variables = options.dropVariables ? {} : Object.fromEntries(workflow.variables.map((v: any) => [v.name, v.default]));
        const run = { id: id('run'), workflowId: workflow.id, workflow, contextId: context.id, context, request: options.mangleRequest ? body.request.slice(0, 10) : body.request, variables, status: 'running' };
        state.runs.push(run);
        return send(201, run);
      }
      send(404, { error: 'not found' });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });
  state.api = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  return state;
}
