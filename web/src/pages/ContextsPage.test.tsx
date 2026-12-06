import '../testing/dom';
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import type { Context } from '../../../shared/types';
import { button, click, field, mountApp, row, type, waitFor, type MountedApp } from '../testing/app';
import { serveFakeApi } from '../testing/fakeApi';

const at = '2026-12-06T00:00:00.000Z';
const home: Context = { id: 'c1', name: 'home', cwd: '/work/home', text: '', personal: true, createdAt: at, updatedAt: at };

let app: MountedApp | undefined;
afterEach(() => {
  app?.unmount();
  app = undefined;
});

async function openContexts(contexts: Context[]) {
  const api = serveFakeApi({
    'GET /api/contexts': () => contexts,
    'POST /api/contexts': (body) => ({ ...(body as object), id: 'new', createdAt: at, updatedAt: at }),
    'PUT /api/contexts/c1': (body) => ({ ...(body as object), id: 'c1', createdAt: at, updatedAt: at }),
  });
  app = await mountApp('/contexts');
  await waitFor(() => !document.body.textContent?.includes('Loading...'), 'the contexts');
  return api;
}

const personalBox = () => field<HTMLInputElement>('Personal')!;

test('ticking Personal on a new context saves it as personal', async () => {
  const api = await openContexts([]);
  assert.equal(personalBox().checked, false, 'a new context is a work context');
  await type(field<HTMLInputElement>('Name')!, 'side project');
  await type(field<HTMLInputElement>('Working directory')!, '/work/side');
  await click(personalBox());
  await click(button('Create context')!);
  await waitFor(() => api.bodiesSentTo('POST /api/contexts').length > 0, 'the create');
  assert.deepEqual(api.bodiesSentTo('POST /api/contexts'), [{ name: 'side project', cwd: '/work/side', text: '', personal: true }]);
});

test('editing a personal context shows Personal ticked; unticking it saves a work context', async () => {
  const api = await openContexts([home]);
  await click(row('home')!.querySelector('button')!);
  await waitFor(() => button('Save changes'), 'the edit form');
  assert.equal(personalBox().checked, true);
  await click(personalBox());
  await click(button('Save changes')!);
  await waitFor(() => api.bodiesSentTo('PUT /api/contexts/c1').length > 0, 'the update');
  assert.deepEqual(api.bodiesSentTo('PUT /api/contexts/c1'), [{ name: 'home', cwd: '/work/home', text: '', personal: false }]);
});
