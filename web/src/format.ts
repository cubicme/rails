import type { ModelSettings } from '../../shared/types';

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
export function modelSettingsLabel({ model, effort }: ModelSettings): string | undefined {
  const parts = [model, effort && `${effort} effort`].filter(Boolean);
  return parts.length > 0 ? parts.join(' · ') : undefined;
}
