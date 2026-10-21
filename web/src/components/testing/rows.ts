// Test support for component tests: reach the rows of a rendered table without a DOM.
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { OpenableRow } from '../OpenableRow';

/** The OpenableRow elements of a component's rendered tree, in order. */
export function openableRows(node: ReactNode): ReactElement<{ onOpen: () => void }>[] {
  if (Array.isArray(node)) return node.flatMap(openableRows);
  if (!isValidElement<{ children?: ReactNode }>(node)) return [];
  if (node.type === OpenableRow) return [node as ReactElement<{ onOpen: () => void }>];
  return openableRows(node.props.children);
}

/** The class of every tr in rendered markup, in order. */
export function rowClasses(html: string): string[] {
  return [...html.matchAll(/<tr class="([^"]*)">/g)].map((m) => m[1]);
}
