// Shared by planning, batch review and final verification. Each revision has a
// separate filename so replay after a partially persisted round reads the same input.
function coverageText(value) {
  return typeof value === 'string' && !!value.trim();
}

function byCriterion(rows, label) {
  if (!Array.isArray(rows)) throw Error('Expected an array of ' + label);
  const index = new Map();
  for (const row of rows) {
    const id = row?.id;
    if (!coverageText(id) || id.trim() !== id || index.has(id)) throw Error('Invalid or duplicate ' + label + ' ID ' + id);
    index.set(id, row);
  }
  return index;
}

function requirements() {
  const required = byCriterion(read('requirements.json'), 'requirements');
  if (!required.size) throw Error('Feature needs at least one requirement');
  for (const [id, row] of required) {
    if (!coverageText(row.expected)) throw Error('Missing expected behavior for ' + id);
  }
  return required;
}

function criterion(row, units, original) {
  const {id, unit, caller} = row;
  if (!Number.isInteger(unit) || unit < 1 || unit > units) throw Error('Invalid unit for criterion ' + id);
  if (original && row.expected !== undefined && row.expected !== original.expected) {
    throw Error('Cannot replace required behavior for ' + id);
  }
  const expected = original?.expected ?? row.expected;
  if (!coverageText(expected)) throw Error('Missing expected behavior for ' + id);
  if (caller !== undefined && !coverageText(caller)) throw Error('Missing caller for ' + id);
  return {id, unit, expected, ...(caller && {caller})};
}

function plannedCriteria(rows, units) {
  const feature = v('mode') === 'feature';
  if (feature && digest(text('requirements.json')) !== v('requirements_digest')) throw Error('Requirements changed since Frame');
  const required = feature ? requirements() : new Map();
  const planned = byCriterion(rows, 'criteria');
  for (const id of required.keys()) if (!planned.has(id)) throw Error('Unassigned requirement ' + id);
  return [...planned.values()].map(row => criterion(row, units, required.get(row.id)));
}

function saveCoverage(rows, revision, save) {
  const coverage_file = 'coverage-' + revision + '.json';
  const raw = JSON.stringify(rows, null, 2) + '\n';
  save(coverage_file, raw);
  return {coverage_file, coverage_digest:createHash('sha256').update(raw).digest('hex')};
}

function pinnedCoverage(load) {
  const file = env.WF_VAR_COVERAGE_FILE || '';
  if (!/^coverage-\d+(-final)?\.json$/.test(file)) throw Error('Expected pinned coverage file');
  const raw = load(file);
  if (createHash('sha256').update(raw).digest('hex') !== env.WF_VAR_COVERAGE_DIGEST) {
    throw Error('Coverage changed outside review');
  }
  return byCriterion(JSON.parse(raw), 'criteria');
}

function callerDisposition(row) {
  if (!['updated','removed','unaffected'].includes(row.disposition)) throw Error('Missing caller disposition for ' + row.id);
}

// The reviewer can add discovered failure cases and callers, never replace a
// settled obligation. Check the caller list as soon as its batch is accepted.
function reviewCoverage(verdict, revision) {
  const criteria = pinnedCoverage(read);
  const first = Number(env.WF_VAR_BATCH_FIRST);
  const last = Number(env.WF_VAR_BATCH_LAST);
  const additions = byCriterion(verdict.additions ?? [], 'additional criteria');
  for (const [id, item] of additions) {
    if (criteria.has(id)) throw Error('Cannot replace criterion ' + id);
    const row = criterion(item, Number(env.WF_VAR_UNITS));
    if (phase !== 'whole' && row.unit < first) throw Error('Assign new criterion to a current or future unit ' + id);
    criteria.set(id, row);
  }
  if (verdict.decision === 'accept') {
    const checks = byCriterion(verdict.callers ?? [], 'caller checks');
    for (const row of criteria.values()) {
      if (!row.caller || (phase !== 'whole' && (row.unit < first || row.unit > last))) continue;
      const result = checks.get(row.id);
      if (!coverageText(result?.evidence)) throw Error('Missing caller check for ' + row.id + ' (' + row.caller + ')');
      callerDisposition(result);
      checks.delete(row.id);
    }
    if (checks.size) throw Error('Unexpected caller checks for ' + [...checks.keys()].join(', '));
  }
  return additions.size ? saveCoverage([...criteria.values()], revision, (name, raw) => publish(resolve(dir, name), raw)) : {};
}

function verifyCoverage(results) {
  const criteria = pinnedCoverage(text);
  const observations = byCriterion(results, 'verification criteria');
  for (const [id, row] of criteria) {
    const result = observations.get(id);
    if (!coverageText(result?.actual)) throw Error('Missing verification observation for ' + id);
    if (row.caller) callerDisposition(result);
    evidence(result.evidence);
    observations.delete(id);
  }
  if (observations.size) throw Error('Unexpected verification criteria ' + [...observations.keys()].join(', '));
}
