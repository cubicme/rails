// Shared read-only check before a verdict can advance the run.
const lap = v('lap');
const requireProof = (ok, reason) => { if (!ok) throw Error(reason); };
function checkedBytes(file, hash) {
  requireProof(typeof file === 'string' && /^[\w-][\w.-]*$/.test(file), 'Invalid evidence filename');
  const path = join(a,file);
  requireProof(lstatSync(path).isFile(), 'Invalid evidence file ' + file);
  const data = readFileSync(path);
  requireProof(data.length && digest(data) === hash, 'Missing or changed evidence ' + file);
  return data;
}
function currentEvidence() {
  const entry = JSON.parse(checkedBytes(v('evidence_file'),v('evidence_digest')));
  requireProof(entry.key === v('check_key') && entry.head === cleanHead() && entry.head === v('check_head'),
    'Evidence belongs to a different checkout or round');
  for (const [name, hash] of Object.entries(entry.files)) checkedBytes(name, hash);
  for (const {observation:o} of entry.checks) {
    if (o && (!o.digest || entry.files[o.evidence] !== o.digest)) checkedBytes(o.evidence, o.digest);
  }
  return entry;
}
