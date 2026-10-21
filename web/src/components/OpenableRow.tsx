import type { MouseEvent, ReactNode } from 'react';

/** Controls inside a row that keep their own click: a click on one does not also open the row. */
const ROW_CONTROLS = 'a, button, input, select, textarea, label, summary, [role="button"]';

export interface RowClick {
  target: { closest(selector: string): unknown } | null;
  /** The text selected in the page when the click ends. */
  selectedText: string;
}

/** True when a click on a row should open it: not on a control inside it, and not the end of a text selection. */
export function opensRow({ target, selectedText }: RowClick): boolean {
  if (selectedText !== '') return false;
  return !target?.closest(ROW_CONTROLS);
}

interface Props {
  onOpen: () => void;
  /** The row is the one open now. */
  active?: boolean;
  children: ReactNode;
}

/** A table row that opens with a click anywhere on it, and shows that on hover. */
export function OpenableRow({ onOpen, active, children }: Props) {
  function openOnClick(e: MouseEvent<HTMLTableRowElement>) {
    const selectedText = e.currentTarget.ownerDocument.getSelection()?.toString() ?? '';
    if (opensRow({ target: e.target as Element, selectedText })) onOpen();
  }
  return (
    <tr className={active ? 'row-link row-active' : 'row-link'} onClick={openOnClick}>
      {children}
    </tr>
  );
}
