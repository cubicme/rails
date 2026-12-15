// The real app mounted at a path, and what a user does with it.
import './dom';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { routerFuture, routes } from '../App';
import { BrokerProvider } from '../BrokerContext';
import type { BrokerPort } from '../ports/broker';
import { fakeBroker } from './fakeBroker';

export interface MountedApp {
  /** The current path and query, like `/runs?context=c1`. */
  location(): string;
  navigate(path: string): Promise<void>;
  unmount(): void;
}

/** The app at `path`, reading the broker through `broker` (the fake broker's catalog by default). */
export async function mountApp(path: string, { broker = fakeBroker() }: { broker?: BrokerPort } = {}): Promise<MountedApp> {
  const router = createMemoryRouter(routes, { initialEntries: [path], future: routerFuture });
  const container = document.createElement('div');
  document.body.replaceChildren(container);
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <BrokerProvider port={broker}>
        <RouterProvider router={router} future={{ v7_startTransition: true }} />
      </BrokerProvider>,
    ),
  );
  return {
    location: () => router.state.location.pathname + router.state.location.search,
    navigate: (path) => act(async () => router.navigate(path)),
    unmount: () => act(() => root.unmount()),
  };
}

/** Waits until `find` returns something, letting the app's requests settle in between. */
export async function waitFor<T>(find: () => T | null | undefined, what: string, timeoutMs = 2000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = find();
    if (found) return found;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}\n${document.body.innerHTML}`);
    await act(() => new Promise((resolve) => setTimeout(resolve, 10)));
  }
}

/** The button whose text is `label`, inside `scope`. */
export function button(label: string, scope: ParentNode = document): HTMLButtonElement | undefined {
  return [...scope.querySelectorAll('button')].find((b) => b.textContent?.trim() === label);
}

/** The row of a table that mentions `text`. */
export function row(text: string, scope: ParentNode = document): HTMLTableRowElement | undefined {
  return [...scope.querySelectorAll('tbody tr')].find((r) => r.textContent?.includes(text)) as
    | HTMLTableRowElement
    | undefined;
}

/** The form control of the field labelled `label`. */
export function field<T extends HTMLElement>(label: string, scope: ParentNode = document): T | undefined {
  const labels = [...scope.querySelectorAll('label.field')];
  const match = labels.find((l) => l.querySelector('span')?.textContent?.trim() === label);
  return (match?.querySelector('input, select, textarea') as T | null) ?? undefined;
}

export async function click(element: HTMLElement): Promise<void> {
  await act(async () => element.click());
}

export async function choose(select: HTMLSelectElement, value: string): Promise<void> {
  await act(async () => {
    select.value = value;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

/** Types `value` into a text field the way React notices: through the native setter and an input event. */
export async function type(element: HTMLInputElement | HTMLTextAreaElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), 'value')?.set;
  await act(async () => {
    setter?.call(element, value);
    element.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
