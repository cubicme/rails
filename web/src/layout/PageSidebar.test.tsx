// Run with: TSX_TSCONFIG_PATH=tsconfig.test.json node --import tsx --test web/src/layout/PageSidebar.test.tsx
import '../testing/dom';
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { act, useState, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { PageSidebar, SidebarSlotContext } from './PageSidebar';

let root: Root | undefined;
afterEach(() => act(() => root?.unmount()));

async function mount(ui: ReactNode): Promise<HTMLElement> {
  const container = document.createElement('div');
  document.body.replaceChildren(container);
  root = createRoot(container);
  await act(async () => root!.render(ui));
  return container;
}

/** A page with a form for the sidebar beside its own content. */
function Page() {
  return (
    <section className="page-body">
      <p>the table</p>
      <PageSidebar>
        <form className="page-form">the form</form>
      </PageSidebar>
    </section>
  );
}

/** The smallest layout: a slot the page fills, set from a ref once it is in the DOM. */
function Layout() {
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  return (
    <SidebarSlotContext.Provider value={slot}>
      <main>
        <Page />
      </main>
      <aside>
        <div className="slot" ref={setSlot} />
        <p className="under">under the slot</p>
      </aside>
    </SidebarSlotContext.Provider>
  );
}

test('under a layout the children show in the slot, not in the page', async () => {
  const shown = await mount(<Layout />);
  const form = shown.querySelector('.page-form');
  assert.ok(form, 'the form is on screen');
  assert.equal(form.parentElement, shown.querySelector('aside .slot'));
  assert.equal(shown.querySelector('main .page-form'), null);
  assert.equal(shown.querySelector('main')?.textContent, 'the table');
});

test('without a layout the children show in place', async () => {
  const shown = await mount(<Page />);
  const form = shown.querySelector('.page-form');
  assert.ok(form, 'the form is on screen');
  assert.equal(form.parentElement, shown.querySelector('.page-body'));
});

test('while the slot is not mounted yet the children show nowhere', async () => {
  const shown = await mount(
    <SidebarSlotContext.Provider value={null}>
      <Page />
    </SidebarSlotContext.Provider>,
  );
  assert.equal(shown.querySelector('.page-form'), null);
  assert.equal(shown.textContent, 'the table');
});
