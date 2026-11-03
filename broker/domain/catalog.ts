// The catalog: what the broker offers, built from broker.json. It keeps only what a client may
// see: no command templates, no env, no usage settings. Fields are copied one by one, so a new
// field in the config never reaches a client by accident. Every list keeps the config's order,
// which is the preference order.

import { DRIVERS, EFFORT_LEVELS } from '../../shared/broker';
import type { Account, Catalog, Effort, Harness, HarnessModel, Model, RunnerRequest } from '../../shared/broker';
import type { BrokerConfig } from '../config.types';

export function buildCatalog(config: BrokerConfig): Catalog {
  // Object key order is the harness preference order.
  const harnessConfigs = Object.entries(config.harnesses);

  const models: Model[] = config.models.map((m) => {
    const accepted = new Set<Effort>();
    for (const [, harness] of harnessConfigs) {
      if (Object.hasOwn(harness.models, m.id)) for (const effort of harness.models[m.id].efforts) accepted.add(effort);
    }
    const model: Model = { id: m.id, provider: m.provider, label: m.label, efforts: inOrder(accepted) };
    if (m.price) {
      const { input, cached, cacheWrite, output } = m.price;
      model.price = { input, cached, cacheWrite, output };
    }
    return model;
  });

  const harnesses: Harness[] = harnessConfigs.map(([id, h]) => ({
    id,
    kind: h.kind,
    label: h.label,
    drivers: DRIVERS.filter((d) => h.drivers[d] !== undefined),
    defaultDriver: h.defaultDriver,
    capabilities: [...h.capabilities],
    models: Object.fromEntries(
      Object.entries(h.models).map(([modelId, hm]): [string, HarnessModel] => [
        modelId,
        { id: hm.id, efforts: inOrder(new Set(hm.efforts)) },
      ]),
    ),
  }));

  const accounts: Account[] = config.accounts.map((a) => ({
    id: a.id,
    label: a.label,
    provider: a.provider,
    serves: [...a.serves],
    harnesses: [...a.harnesses],
  }));

  return { models, harnesses, accounts };
}

/** Efforts from low to max, whatever order the config lists them in. */
function inOrder(efforts: Set<Effort>): Effort[] {
  return EFFORT_LEVELS.filter((e) => efforts.has(e));
}

/**
 * The harnesses that can run a step: they run the model, accept the effort for it (no effort
 * always fits) and have every need. A pin keeps only the pinned harness. `skipped` says, for
 * each other harness, why it does not fit, so a `none` answer can explain itself.
 */
export function harnessesFor(
  catalog: Catalog,
  request: Pick<RunnerRequest, 'model' | 'effort' | 'needs' | 'pin'>,
): { fit: Harness[]; skipped: string[] } {
  const fit: Harness[] = [];
  const skipped: string[] = [];
  for (const harness of catalog.harnesses) {
    const why = whyNot(harness, request);
    if (why === undefined) fit.push(harness);
    else skipped.push(`${harness.id}: ${why}`);
  }
  return { fit, skipped };
}

function whyNot(harness: Harness, request: Pick<RunnerRequest, 'model' | 'effort' | 'needs' | 'pin'>): string | undefined {
  if (request.pin && harness.id !== request.pin.harness) return `not the pinned harness ${request.pin.harness}`;
  // hasOwn, so a model id such as "constructor" never matches the object's prototype.
  if (!Object.hasOwn(harness.models, request.model)) return `does not run ${request.model}`;
  const problems: string[] = [];
  if (request.effort !== undefined && !harness.models[request.model].efforts.includes(request.effort)) {
    problems.push(`does not accept effort ${request.effort} for ${request.model}`);
  }
  const missing = (request.needs ?? []).filter((need) => !harness.capabilities.includes(need));
  if (missing.length > 0) problems.push(`does not have ${missing.join(', ')}`);
  return problems.length > 0 ? problems.join(' and ') : undefined;
}
