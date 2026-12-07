import { RESERVED_VARS, type Effort, type TokenUsage, type Vars } from '../../shared/types';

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

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

/**
 * A short time span in its largest whole unit, rounded down: 45m, 2h, 4d. "now" when nothing is
 * left; '' for a span that is not a number (an unreadable time).
 */
export function compactDuration(ms: number): string {
  if (!Number.isFinite(ms)) return '';
  if (ms <= 0) return 'now';
  if (ms < HOUR) return `${Math.floor(ms / MINUTE)}m`;
  if (ms < DAY) return `${Math.floor(ms / HOUR)}h`;
  return `${Math.floor(ms / DAY)}d`;
}

/** A count in few characters: 950, 12.3k, 1.2M. A round value drops its ".0": 12k, 2M. */
export function compactCount(n: number): string {
  if (!Number.isFinite(n)) return '';
  const short = (value: number, unit: string) => `${value.toFixed(1).replace(/\.0$/, '')}${unit}`;
  // Rounding can carry into the next unit: 999,950 is 1M, not 1000k.
  if (Math.abs(n) < 999.5) return String(Math.round(n));
  if (Math.abs(n) < 999_950) return short(n / 1000, 'k');
  return short(n / 1_000_000, 'M');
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
  'Call result',
  'Tools',
  'Open calls',
  'Your caller',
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

/** The hover text of a shown cost: what the number is, and what it is not. */
export const LIST_PRICE_NOTE = "List-price equivalent at today's prices; the accounts are subscriptions";

/** A list-price equivalent: "≈ $12.30"; below a cent one significant digit ("≈ $0.004"); zero "≈ $0". */
export function formatUsd(usd: number): string {
  if (usd === 0) return '≈ $0';
  return `≈ $${usd < 0.01 ? usd.toPrecision(1) : usd.toFixed(2)}`;
}

/** The input and output of some tokens in few characters: "1.2M in / 30k out". */
export function formatTokens({ input, output }: TokenUsage): string {
  return `${compactCount(input)} in / ${compactCount(output)} out`;
}

/** The exact counts, for the hover text of the short ones, with the cache reads and writes when known. */
export function tokensTitle({ input, output, cached, cacheWrite }: TokenUsage): string {
  const exact = (n: number) => n.toLocaleString('en-US');
  const parts = [`${exact(input)} in / ${exact(output)} out`];
  if (cached !== undefined) parts.push(`${exact(cached)} of the input read from cache`);
  if (cacheWrite !== undefined) parts.push(`${exact(cacheWrite)} written to cache`);
  return parts.join('; ');
}
