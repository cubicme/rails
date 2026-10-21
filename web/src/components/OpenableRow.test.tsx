// Run with: TSX_TSCONFIG_PATH=tsconfig.test.json node --import tsx --test web/src/components/OpenableRow.test.tsx
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MouseEvent, ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { OpenableRow, opensRow, type RowClick } from './OpenableRow';

/** A click target that sits inside the elements matched by `controls` (a selector list), like Element.closest. */
function targetInside(...controls: string[]): RowClick['target'] {
  return { closest: (selector: string) => (controls.some((c) => selector.split(',').map((s) => s.trim()).includes(c)) ? {} : null) };
}

const plainCell = targetInside('td');

test('a click on a plain cell opens the row', () => {
  assert.equal(opensRow({ target: plainCell, selectedText: '' }), true);
});

test('a click on a control inside the row leaves the row closed', () => {
  for (const control of ['a', 'button', 'input', 'select', 'textarea', 'label', 'summary']) {
    assert.equal(opensRow({ target: targetInside(control), selectedText: '' }), false, control);
  }
});

test('a click that ends a text selection leaves the row closed', () => {
  assert.equal(opensRow({ target: plainCell, selectedText: '/Users/me/project' }), false);
});

test('an openable row shows that it opens, and keeps its active state', () => {
  assert.equal(renderToStaticMarkup(<table><tbody><OpenableRow onOpen={() => {}}><td>a</td></OpenableRow></tbody></table>),
    '<table><tbody><tr class="row-link"><td>a</td></tr></tbody></table>');
  assert.match(renderToStaticMarkup(<table><tbody><OpenableRow active onOpen={() => {}}><td>a</td></OpenableRow></tbody></table>),
    /<tr class="row-link row-active">/);
});

/** Clicks the rendered row the way the browser would: on `target`, with `selectedText` selected in the page. */
function click(row: ReactElement<{ onClick: (e: MouseEvent<HTMLTableRowElement>) => void }>, target: RowClick['target'], selectedText = '') {
  const currentTarget = { ownerDocument: { getSelection: () => ({ toString: () => selectedText }) } };
  row.props.onClick({ target, currentTarget } as unknown as MouseEvent<HTMLTableRowElement>);
}

test('clicking a row opens it once; its buttons and a text selection do not', () => {
  let opened = 0;
  const row = OpenableRow({ onOpen: () => opened++, children: null }) as ReactElement<{ onClick: () => void }>;
  click(row, plainCell);
  assert.equal(opened, 1);
  click(row, targetInside('button'));
  click(row, targetInside('a'));
  click(row, plainCell, 'selected');
  assert.equal(opened, 1);
});
