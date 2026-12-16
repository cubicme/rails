// What the tab's component tests share: a browser (happy-dom), a fake `fetch` standing in for the
// dashboard server, and helpers that act like a user with simulated events. Import this file before React.

import './dom';
import { afterEach } from 'node:test';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { composeRequest, type IssueId, type IssueKey, type IssueQuery, type Site, type Ticket } from '../src/domain';
import { DEFAULT_VIEWS, type View, type ViewsFile } from '../src/views';
import { App } from '../src/ui/App';
import { createApi } from '../src/ui/api';
import { createDashboard, type Dashboard } from '../src/ui/dashboard';

export const SITE = 'example.atlassian.net' as Site;
export const RAILS_WEB = 'http://localhost:5173';
export const ACCOUNT = 'acct1';

export interface Call {
  method: string;
  /** The route under /jira/api, such as `views/v1`. */
  path: string;
  body: unknown;
}

export type Handler = (call: Call) => Response | Promise<Response>;

export function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

export function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

/** A fake dashboard server. Routes are `METHOD route` (the id parts of a path are written as they are sent). */
export function fakeServer(routes: Record<string, Handler>) {
  const calls: Call[] = [];
  const fetchFake = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const path = url.replace(/^\/jira\/api\//, '');
    if (path === url) throw new Error(`the tab called ${url}, which is not under /jira/api/`);
    const call: Call = { method: init?.method ?? 'GET', path, body: init?.body === undefined ? undefined : JSON.parse(String(init.body)) };
    calls.push(call);
    const handler = routes[`${call.method} ${path}`];
    return handler ? handler(call) : json(404, { error: 'not_found' });
  }) as typeof fetch;
  return {
    fetch: fetchFake,
    calls,
    /** The calls made to one route, in order. */
    to: (route: string) => calls.filter((c) => `${c.method} ${c.path}` === route),
  };
}

export function ticket(n: number, over: Partial<Ticket> = {}): Ticket {
  const day = String((n % 27) + 1).padStart(2, '0');
  return {
    site: SITE,
    id: String(1000 + n) as IssueId,
    key: `UMP-${n}` as IssueKey,
    summary: `Summary ${n}`,
    status: 'Open',
    created: `2026-12-${day}T09:00:00.000Z`,
    updated: `2026-12-${day}T10:00:00.000Z`,
    ...over,
  };
}

export const VIEWS: View[] = DEFAULT_VIEWS.map((input, i) => ({ id: `v${i + 1}`, ...input }));

export const file = (views: View[] = VIEWS, selectedId = views[0].id): ViewsFile => ({ version: 1, views, selectedId });

export const sessionBody = (views: View[] = VIEWS, selectedId = views[0].id, account = ACCOUNT) => ({
  site: SITE,
  account,
  railsWebUrl: RAILS_WEB,
  views,
  selectedId,
});

export const same = (a: IssueQuery, b: IssueQuery) => JSON.stringify(a) === JSON.stringify(b);

/** Lets every promise chain started by the last event finish. Real timers only: a mocked clock must not stop it. */
export const flush = async () => {
  for (let i = 0; i < 3; i++) await new Promise<void>((r) => setImmediate(r));
};

export interface Mounted {
  host: HTMLElement;
  dashboard: Dashboard;
}

const mounted: Array<{ root: Root; host: HTMLElement }> = [];
// Every tab is unmounted after its test, also when an assertion threw, so none leaks into the next one.
afterEach(async () => {
  for (const { root, host } of mounted.splice(0)) {
    await act(async () => root.unmount());
    host.remove();
  }
});

/** Mounts the whole tab on a fake server and enters it, as main.tsx does. */
export async function mountTab(server: ReturnType<typeof fakeServer>): Promise<Mounted> {
  const dashboard = createDashboard({ api: createApi(server.fetch), now: () => new Date('2026-12-16T12:00:00.000Z') });
  const host = document.createElement('div');
  document.body.append(host);
  const root: Root = createRoot(host);
  mounted.push({ root, host });
  await act(async () => {
    root.render(<App dashboard={dashboard} />);
    void dashboard.enter();
    await flush();
  });
  return { host, dashboard };
}

/** Runs `action` inside act, then lets the promise chains it started finish. */
export async function run(action: () => void | Promise<void>): Promise<void> {
  await act(async () => {
    await action();
    await flush();
  });
}

export const click = (el: Element) => run(() => (el as HTMLElement).click());

export function changeSelect(select: HTMLSelectElement, value: string) {
  return run(() => {
    select.value = value;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

export function typeInto(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')?.set;
  return run(() => {
    setter?.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

/** The buttons whose visible text or accessible label is `name`. */
const buttons = (host: ParentNode, name: string) =>
  [...host.querySelectorAll<HTMLButtonElement>('button')].filter((b) => b.textContent?.trim() === name || b.getAttribute('aria-label') === name);

export function button(host: ParentNode, name: string): HTMLButtonElement {
  const found = buttons(host, name);
  if (found.length !== 1) throw new Error(`expected one button "${name}", found ${found.length}`);
  return found[0];
}

export const maybeButton = (host: ParentNode, name: string): HTMLButtonElement | undefined => buttons(host, name)[0];

/** The editor's view-name field, and one of its checkboxes by the start of its label. */
export const nameInput = (host: ParentNode) => host.querySelector<HTMLInputElement>('[data-testid="editor"] input[type="text"]')!;
export const editorBox = (host: ParentNode, label: string) =>
  [...host.querySelectorAll<HTMLInputElement>('[data-testid="editor"] input[type="checkbox"]')].find((b) => b.closest('label')?.textContent?.trim().startsWith(label))!;

/** The scope radio of the editor ("Projects" or "Board"). */
export const editorRadio = (host: ParentNode, label: string) =>
  [...host.querySelectorAll<HTMLInputElement>('[data-testid="editor"] input[type="radio"]')].find((r) => r.closest('label')?.textContent?.trim() === label)!;

export const text = (host: ParentNode, selector: string): string => host.querySelector(selector)?.textContent?.trim() ?? '';
export const rowKeys = (host: ParentNode): string[] => [...host.querySelectorAll('ul.rows li .key')].map((a) => a.textContent ?? '');
export const tabNames = (host: ParentNode): string[] => [...host.querySelectorAll('nav[aria-label="Saved views"] button')].map((b) => b.textContent ?? '');
export const listState = (host: ParentNode): string | null => host.querySelector('[data-state]:not([data-state="stale"])')?.getAttribute('data-state') ?? null;

export const CONTEXTS = [
  { id: 'ctx-a', name: 'Orbit', cwd: '/work/orbit' },
  { id: 'ctx-b', name: 'Notes', cwd: '/home/me/notes', personal: true },
];
export const WORKFLOWS = [
  { id: 'wf-a', name: 'Fix an issue' },
  { id: 'wf-b', name: 'Task' },
];

/** What a drag carries, as far as the tab reads it. */
export interface FakeTransfer {
  data: Record<string, string>;
  types: string[];
  dropEffect: string;
  effectAllowed: string;
  setData(type: string, value: string): void;
  getData(type: string): string;
  setDragImage(): void;
}

export function transfer(data: Record<string, string> = {}): FakeTransfer {
  const t: FakeTransfer = {
    data: { ...data },
    get types() {
      return Object.keys(this.data);
    },
    dropEffect: 'none',
    effectAllowed: 'all',
    setData(type, value) {
      this.data[type] = value;
    },
    getData(type) {
      return this.data[type] ?? '';
    },
    setDragImage() {},
  };
  return t;
}

/** Fires a drag event of `type` on `el` carrying `dt`. Returns the event, to read `defaultPrevented`. */
export function drag(type: 'dragstart' | 'dragover' | 'drop', el: Element, dt: FakeTransfer): Promise<Event> {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'dataTransfer', { value: dt });
  return run(() => void el.dispatchEvent(event)).then(() => event);
}

/** A key on a real element, as a browser acts on it: Enter presses a button on keydown, Space on keyup. */
export async function press(el: HTMLElement, key: 'Enter' | ' '): Promise<void> {
  await run(() => {
    el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    if (key === 'Enter' && el instanceof HTMLButtonElement) el.click();
  });
  await run(() => {
    el.dispatchEvent(new KeyboardEvent('keyup', { key, bubbles: true, cancelable: true }));
    if (key === ' ' && el instanceof HTMLButtonElement) el.click();
  });
}

/** The request text the fake server would send to Rails for a launch body. */
export const requestOf = (body: { issueKey: string; note: string }) => composeRequest(SITE, body.issueKey as IssueKey, body.note);

export const startedAnswer = (n = 1) => ({ kind: 'started', runId: `run-${n}`, runUrl: `${RAILS_WEB}/runs/run-${n}` });

/** A server with the standard routes, in the default state. Tests override single routes. */
export function standardRoutes(over: Record<string, Handler> = {}): Record<string, Handler> {
  return {
    'GET session': () => json(200, sessionBody()),
    'PUT selection': (c) => json(200, file(VIEWS, (c.body as { id: string }).id)),
    'GET projects': () =>
      json(200, [
        { key: 'AJNOW', name: 'AJNOW-ORBIT' },
        { key: 'UMP', name: 'Unified Mobile Platform' },
      ]),
    'GET boards': () => json(200, []),
    'POST issues': () => json(200, { items: [ticket(1), ticket(2)] }),
    'GET contexts': () => json(200, CONTEXTS),
    'GET workflows': () => json(200, WORKFLOWS),
    'POST launches': () => json(200, startedAnswer()),
    ...over,
  };
}
