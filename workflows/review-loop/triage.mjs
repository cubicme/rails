// Embedded in setup, planning and delivery. The original review owns the IDs and severity.
function findingRows(raw, name, original) {
  const rows = JSON.parse(raw);
  if (!Array.isArray(rows) || !rows.length) throw Error('Expected a nonempty array in ' + name);
  const byId = new Map();
  for (const row of rows) {
    const id = row?.id;
    if (typeof id !== 'string' || !id || id.trim() !== id || /[\r\n]/.test(id) || byId.has(id)) {
      throw Error('Expected unique, nonempty finding IDs in ' + name);
    }
    if (original) {
      if (!original.has(id)) throw Error('Unknown finding ID in ' + name);
      if (typeof row.evidence !== 'string' || !row.evidence.trim()) throw Error('Missing evidence in ' + name);
    } else if (!['blocking','important','minor','suggestion'].includes(row.severity)) {
      throw Error('Invalid severity in findings.json');
    }
    byId.set(id, row);
  }
  if (original && original.size !== byId.size) throw Error('Missing finding IDs in ' + name);
  return byId;
}

function triageInputs() {
  const raw = text('findings.json');
  findingRows(raw, 'findings.json');
  return digest(raw);
}

function triagePlan(finding_ids) {
  const raw = text('findings.json');
  if (digest(raw) !== v('findings_digest')) throw Error('Original findings changed after setup');
  const original = findingRows(raw, 'findings.json');
  const decisions = findingRows(text('triage.json'), 'triage.json', original);
  const level = v('fix_level') || 'important';
  if (!['blocking', 'important', 'all'].includes(level)) throw Error('Invalid fix_level');
  const inScope = severity => level === 'all' || severity === 'blocking' || severity === level;
  const active = new Set(finding_ids);
  let challenge = false;
  for (const [id, {severity}] of original) {
    const {status, disputed, owner_decision, required_by} = decisions.get(id);
    if (!['active', 'disproved', 'already-fixed', 'deferred'].includes(status) ||
        (disputed !== undefined && typeof disputed !== 'boolean')) throw Error('Invalid decision in triage.json');
    if (active.delete(id) !== (status === 'active')) throw Error('Plan finding_ids disagree with triage.json');
    const owner = typeof owner_decision === 'string' && owner_decision.trim();
    if (inScope(severity) && status === 'deferred' && !owner) {
      throw Error('Deferring an in-scope finding requires an owner_decision');
    }
    if (!inScope(severity) && status === 'active' && !owner &&
        !(decisions.get(required_by)?.status === 'active' && inScope(original.get(required_by).severity))) {
      throw Error('A fix below fix_level needs an in-scope dependency or owner_decision');
    }
    if (disputed || (inScope(severity) && status !== 'active')) challenge = true;
  }
  if (active.size) throw Error('Unknown finding_ids in plan.json');
  return challenge;
}
