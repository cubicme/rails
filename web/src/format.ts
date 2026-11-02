import { RESERVED_VARS, type Effort, type Vars } from '../../shared/types';

export function formatDateTime(iso: string | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '';
  const totalSeconds = Math.round(ms / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return `${minutes}m ${String(seconds).padStart(2, '0')}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${String(minutes % 60).padStart(2, '0')}m`;
}

/** Duration of an interval; an open interval is measured up to now. */
export function elapsed(startIso: string, endIso?: string): string {
  const start = Date.parse(startIso);
  const end = endIso ? Date.parse(endIso) : Date.now();
  return formatDuration(end - start);
}

/** e.g. "opus · max effort"; undefined when the agent runs its defaults. */
export function modelSettingsLabel({ model, effort }: { model?: string; effort?: Effort }): string | undefined {
  const parts = [model, effort && `${effort} effort`].filter(Boolean);
  return parts.length > 0 ? parts.join(' · ') : undefined;
}

/** e.g. 512 B, 1.5 KB, 2.0 MB. */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(1)} ${units[unit]}`;
}

/** Entries sorted by key, with the reserved `cwd` (the working directory) first. */
export function sortVars(vars: Vars): [string, string][] {
  const rank = (key: string) => (key === RESERVED_VARS.cwd ? 0 : 1);
  return Object.entries(vars).sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b));
}

/** Top-level headings the Fsm renders, in prompt order. */
export const PROMPT_HEADINGS = [
  'Project context',
  'Request',
  'Task',
  'Previous step',
  'Answer',
  'Variables',
  'Artifacts',
  'How to finish',
];

export interface PromptTextSection {
  /** '' for text before the first known heading. */
  heading: string;
  body: string;
}

/**
 * Splits a rendered prompt at the Fsm's section headings (`# Task` etc.). Other `#` lines, such
 * as headings inside a dispatch, stay in their section. A prompt without known headings is one
 * untitled section.
 */
export function splitPromptSections(text: string): PromptTextSection[] {
  const sections: PromptTextSection[] = [];
  let current: { heading: string; lines: string[] } = { heading: '', lines: [] };
  const flush = () => {
    const body = current.lines.join('\n').replace(/^\s*\n/, '').trimEnd();
    if (current.heading || body.trim()) sections.push({ heading: current.heading, body });
  };
  for (const line of text.split('\n')) {
    const heading = line.startsWith('# ') ? line.slice(2).trim() : undefined;
    if (heading !== undefined && PROMPT_HEADINGS.includes(heading)) {
      flush();
      current = { heading, lines: [] };
    } else {
      current.lines.push(line);
    }
  }
  flush();
  return sections;
}
