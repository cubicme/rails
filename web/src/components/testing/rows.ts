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

type ButtonElement = ReactElement<{ children?: ReactNode; onClick: () => void }>;

/** The native buttons labelled `label` in a component's rendered tree, in order. */
export function buttonsLabelled(node: ReactNode, label: string): ButtonElement[] {
  if (Array.isArray(node)) return node.flatMap((child) => buttonsLabelled(child, label));
  if (!isValidElement<{ children?: ReactNode }>(node)) return [];
  if (node.type === 'button' && node.props.children === label) return [node as ButtonElement];
  return buttonsLabelled(node.props.children, label);
}

/** The class of every tr in rendered markup, in order. */
export function rowClasses(html: string): string[] {
  return [...html.matchAll(/<tr class="([^"]*)">/g)].map((m) => m[1]);
}
