// Direct external disputes reach the binding reviewer without a new round.
const binding = v('opinion_lap') === lap;
if (binding && v('directive') && v('check_key') !== 'round-' + lap) {
  requireProof(cleanHead() === v('batch_base'), 'Repair checkout changed');
} else {
  const entry = currentEvidence();
  requireProof(entry.key === 'round-' + lap, 'Expected latest round evidence');
  const verdict = read('verdict-' + lap + (binding ? '-final' : '') + '.json');
  if (verdict.decision === 'accept') {
    for (const [role, result] of Object.entries(entry.results)) {
      for (const {id, status} of result.observations) {
        if (status === 'pass') continue;
        const reply = verdict.resolutions?.find(r => r.role === role && r.id === id);
        requireProof(reply?.reason?.trim() && /^[\w-][\w.-]*$/.test(reply.evidence ?? ''), 'Unresolved check ' + id);
        text(reply.evidence);
      }
    }
  }
}
