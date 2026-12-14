const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;
export const ISO_HINT = 'an ISO date and time, such as 2026-11-02T09:30:00.000Z';

export function isoTimeOf(value: unknown): string | undefined {
  if (typeof value !== 'string' || !ISO_TIME.test(value) || !isCalendarDay(value)) return undefined;
  const time = Date.parse(value);
  return Number.isNaN(time) ? undefined : new Date(time).toISOString();
}

/** The day exists in its month. Date rolls 2026-02-30 over to March 2, so the day no longer matches. */
function isCalendarDay(value: string): boolean {
  return new Date(value.slice(0, 10)).getUTCDate() === Number(value.slice(8, 10));
}
