// Is an account exhausted for a model? Only what the provider reported counts. Usage that could
// not be read counts as room: the harness itself refuses if the login is really out, and a
// broken usage read must not stop every step.

import type { AccountAvailability, Model, UsageWindow } from '../../shared/broker';

/**
 * The exhausted windows of the account that apply to the model: a window without a scope applies
 * to every model, a scoped one only to the model with that label (any case). None when the usage
 * could not be read.
 */
export function exhaustingWindows(availability: AccountAvailability, model: Model): UsageWindow[] {
  if (availability.error !== undefined) return [];
  return availability.windows.filter((w) => w.exhausted && appliesTo(w, model));
}

function appliesTo(window: UsageWindow, model: Model): boolean {
  return !window.scopeModel || window.scopeModel.toLowerCase() === model.label.toLowerCase();
}

/** Why the account cannot run the model now, or undefined when it can. */
export function exhaustedFor(availability: AccountAvailability, model: Model): string | undefined {
  if (availability.error !== undefined) return undefined;
  const reasons = exhaustingWindows(availability, model).map((w) =>
    w.resetsAt ? `${w.label} is exhausted until ${w.resetsAt}` : `${w.label} is exhausted`,
  );
  if (availability.unavailableModels.includes(model.id)) reasons.push(`${model.id} is unavailable on this account`);
  return reasons.length > 0 ? reasons.join(', ') : undefined;
}
