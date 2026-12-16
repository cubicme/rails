// One pinned scope and one immutable ledger entry per fan-out.
const key = v('check_key');
const filled = x => typeof x === 'string' && !!x.trim();
const isFinal = key.startsWith('final-');
const required = (ok, message) => { if (!ok) throw Error(message); };
function sealed(name, hash) {
  const raw = text(name);
  required(digest(raw) === hash, 'Evidence changed since it was recorded: ' + name);
  return JSON.parse(raw);
}
function snapshot(name, value) {
  const raw = JSON.stringify(value, null, 2) + '\n';
  if (existsSync(join(a, name))) required(text(name) === raw, 'Snapshot changed: ' + name);
  else write(name, raw);
  return digest(raw);
}
function changes(base, sha) {
  return execFileSync('git', ['diff','--no-renames','--name-only','-z',base,sha,'--'],
    {encoding:'utf8'}).split('\0').filter(Boolean);
}
function previous() {
  return v('evidence_file') ? sealed(v('evidence_file'), v('evidence_digest')) : null;
}
function criterionId(id) {
  return /^(review$|journey$|project$|finding:|issue:|criterion:)/.test(id) ? 'criterion:' + id : id;
}
function scope(final) {
  const lap = v('lap');
  required(/^[1-9]\d*$/.test(lap), 'Invalid lap');
  const id = final ? 'final-' + lap + '-' + env.WF_STEP_INDEX : 'round-' + lap;
  const sha = cleanHead();
  if (final) required(sha === v('verify_sha'), 'Checkout changed since final pin');
  else text('handoff-' + lap + '.md');
  const prior = previous();
  const base = final ? prior?.head || v('diff_base') : v('round_base');
  required(/^[a-f0-9]{40,64}$/.test(base), 'Missing round base');
  git('merge-base', '--is-ancestor', base, sha);
  const targets = [...pinnedCoverage(text).values()].map(row => ({
    ...row, id: criterionId(row.id), kind:'criterion',
  }));
  for (const id of JSON.parse(v('finding_ids') || '[]')) {
    targets.push({id:'finding:' + id, kind:'finding', expected:'Verify original trigger in findings.md for ' + id});
  }
  if (!final) {
    const issues = existsSync(join(a, 'review-ledger.json')) ? read('review-ledger.json').issues : [];
    const concerns = 'concerns-' + lap + '.json';
    const open = new Map(issues.filter(i => i.status === 'open').map(i => [i.id,i]));
    if (existsSync(join(a, concerns))) for (const item of read(concerns)) open.set(item.id, item);
    for (const [name, item] of open) targets.push({id:'issue:' + name, kind:'issue', expected:item.outcome});
  }
  const file = 'scope-' + id + '.json';
  const hash = snapshot(file, {
    key:id, base, head:sha, changed:changes(base, sha), coverage:v('coverage_digest'), targets,
    previous:prior && {file:v('evidence_file'),digest:v('evidence_digest')},
  });
  report('MAP', {check_key:id,check_head:sha,scope_file:file,scope_digest:hash});
}
function pinnedScope() {
  const spec = sealed(v('scope_file'), v('scope_digest'));
  required(spec.key === key && spec.head === cleanHead() && spec.head === v('check_head') &&
    spec.coverage === v('coverage_digest'), 'Scope changed after pin');
  pinnedCoverage(text);
  return spec;
}
function sameIds(rows, ids, label) {
  const map = byCriterion(rows, label);
  for (const id of ids) required(map.has(id), 'Missing ' + label + ' for ' + id);
  required(ids.length === map.size, 'Unexpected ' + label);
  return map;
}
function verifyFile(file, hash) {
  required(typeof file === 'string' && /^[\w-][\w.-]*$/.test(file) && digest(bytes(file)) === hash,
    'Missing or changed evidence ' + file);
}

// A historical observation keeps its original commit. It cannot satisfy
// the separate mandatory project checks or integrated journey.
function carry(row, prior, sha) {
  const old = prior?.checks.find(c => c.id === row.id);
  const proof = old?.observation;
  required(proof?.status === 'pass' && proof.profile && proof.profile === row.profile &&
    old.check === row.check && row.paths.length && isDeepStrictEqual(row.paths,old.paths) &&
    !['retire','defer'].includes(old.action), 'No matching deterministic evidence for ' + row.id);
  required(!changes(proof.head,sha).some(path => row.paths.some(p => path === p || path.startsWith(p + '/'))),
    'Dependency changed for ' + row.id);
  verifyFile(proof.evidence,proof.digest);
  return proof;
}
function assignments(spec, prior) {
  const impact = 'impact-' + key + '.json';
  const raw = text(impact);
  const {head, checks, other = []} = JSON.parse(raw);
  required(head === spec.head, 'Impact map must target the pinned commit');
  const targets = byCriterion(spec.targets,'targets');
  sameIds(checks, [...targets.keys()], 'impact check');
  const remaining = new Set(spec.changed);
  const jobs = isFinal ? {integration:['journey'],suite:['project']} : {inspect:['review'],focused:[]};
  const mutations = [];
  const planned = [];
  for (const row of checks) {
    const {id,action,why,check,paths,mutate} = row;
    required(['new','rerun','reuse','defer','retire'].includes(action) && filled(why) && filled(check) &&
      Array.isArray(paths) && paths.every(p => filled(p) && !p.startsWith('/') && !p.split('/').some(s => !s || s === '..' || s === '.')),
      'Invalid impact check ' + id);
    for (const p of paths) remaining.delete(p);
    const item = {id,action,why,check,paths};
    if (action === 'defer') {
      required(!isFinal && filled(row.until) && targets.get(id).kind !== 'issue', 'Cannot defer ' + id);
      item.until = row.until;
    } else if (action === 'reuse') {
      required(targets.get(id).kind !== 'issue', 'Cannot reuse a live dispute');
      item.observation = carry(row,prior,head);
    } else {
      if (action === 'retire') {
        required(filled(row.authority) && targets.get(id).kind === 'criterion', 'Missing retirement authority for ' + id);
        item.authority = row.authority;
      }
      item.worker = isFinal ? (row.worker ?? 'integration') : 'focused';
      required(isFinal ? ['suite','integration'].includes(item.worker) : !row.worker || row.worker === 'focused',
        'Unexpected check owner for ' + id);
      jobs[item.worker].push(id);
    }
    if (mutate !== undefined) {
      required(isFinal && item.worker === 'integration' && filled(mutate) &&
        ['new','rerun'].includes(action), 'Invalid mutation target ' + id);
      mutations.push(id);
      item.mutate = mutate;
    }
    planned.push(item);
  }
  required(Array.isArray(other), 'Expected other changed paths');
  for (const entry of other) required(filled(entry.why) && remaining.delete(entry.path), 'Invalid unassigned path');
  required(!remaining.size, 'Missing changed paths: ' + [...remaining].join(', '));
  required(mutations.length <= 3, 'Choose at most three test gaps');
  if (mutations.length) jobs.mutation = mutations;
  return {...spec,impact,impactDigest:digest(raw),checks:planned,other,jobs};
}

// Repair a malformed handoff before publication, once per producer. A failed
// or blocked test is a valid observation and goes straight to adjudication.
function correct(role, error) {
  const flag = 'corrected_' + role;
  if (v(flag) === key) throw error;
  report('CORRECT_' + role.toUpperCase(), {
    [flag]:key, check_error:key + ' / ' + role + ': ' + error.message.slice(0,500),
  });
}
function assign() {
  const spec = pinnedScope();
  const prior = previous();
  let plan;
  try {
    plan = assignments(spec,prior);
  } catch (error) {
    return correct('map',error);
  }
  const file = 'assignments-' + key + '.json';
  const hash = snapshot(file,plan);
  report('READY', {assignment_file:file,assignment_digest:hash,check_error:'',
    mutation_count:String(plan.jobs.mutation?.length ?? 0),
    ...openBranches(key,Object.keys(plan.jobs),spec.head)});
}

function collectResults() {
  const spec = pinnedScope();
  const plan = sealed(v('assignment_file'),v('assignment_digest'));
  required(plan.key === key && plan.head === spec.head, 'Assigned commit changed');
  verifyFile(plan.impact,plan.impactDigest);
  const roles = Object.keys(plan.jobs);
  const results = {};
  for (const role of roles) {
    try {
      const branch = readBranch(key,role,spec.head);
      const rows = sameIds(branch.results,plan.jobs[role], role + ' result');
      const observations = [];
      for (const [id,row] of rows) {
        const allowed = role === 'mutation' ? ['pass','survived','invalid','blocked'] : ['pass','fail','blocked'];
        required(allowed.includes(row.status) && filled(row.actual) && branch.files.includes(row.evidence),
          'Invalid observation for ' + role + ' / ' + id);
        observations.push({id,status:row.status,actual:row.actual,head:spec.head,
          evidence:key + '-' + role + '-' + row.evidence,
          ...(filled(row.profile) && {profile:row.profile})});
      }
      results[role] = {summary:branch.summary,observations};
    } catch (error) {
      // A correction runs in the same clean worktree. Never recreate one
      // after release or repair a moved checkout by launching a writer in it.
      const {work} = branchPaths(key,role,spec.head);
      required(existsSync(work), 'Missing branch checkout for ' + role);
      checkout(work,spec.head);
      return correct(role,error);
    }
  }
  const exports = publishBranches(key,roles,spec.head);
  const files = {};
  for (const [role, entries] of Object.entries(exports)) {
    for (const [name,hash] of Object.entries(entries)) files[key + '-' + role + '-' + name] = hash;
  }
  for (const item of plan.checks) {
    if (item.observation) verifyFile(item.observation.evidence,item.observation.digest);
    else if (item.action !== 'defer') {
      const row = results[item.worker].observations.find(r => r.id === item.id);
      item.observation = {...row,digest:files[row.evidence]};
    }
  }
  const file = 'evidence-' + key + '.json';
  const hash = snapshot(file,{...plan,results,files});
  console.log('Published ' + file);
  for (const role of roles) console.log(role + ' — ' + JSON.stringify(results[role].summary));
  report('COLLECTED', {evidence_file:file,evidence_digest:hash,check_error:''});
}

function guard() {
  const lap = v('lap');
  const binding = v('opinion_lap') === lap;
  // A repeated external rejection goes to an opinion without a new build.
  if (action === 'guardRound' && binding && v('directive') && key !== 'round-' + lap) return;
  const record = previous();
  required(record && record.key === key && record.head === cleanHead(),
    'Checkout or scope changed during verification');
  for (const [file,hash] of Object.entries(record.files)) verifyFile(file,hash);
  for (const item of record.checks) if (item.observation) verifyFile(item.observation.evidence,item.observation.digest);
  if (action === 'guardRound') {
    required(!isFinal && key === 'round-' + lap, 'Expected latest round evidence');
    const verdict = read('verdict-' + lap + (binding ? '-final' : '') + '.json');
    if (verdict.decision !== 'accept') return;
    for (const [role,{observations}] of Object.entries(record.results)) {
      for (const row of observations) {
        if (row.status === 'pass') continue;
        const resolution = verdict.resolutions?.find(r => r.role === role && r.id === row.id);
        required(filled(resolution?.reason) && filled(resolution.evidence) && /^[\w-][\w.-]*$/.test(resolution.evidence),
          'Unresolved ' + role + ' result for ' + row.id);
        text(resolution.evidence);
      }
    }
    return;
  }
  required(isFinal && key.startsWith('final-' + lap + '-') && record.head === v('verify_sha') &&
    record.coverage === v('coverage_digest'), 'Expected final evidence');
  const proof = read('verification-' + lap + '.json');
  for (const role of ['integration','suite']) {
    for (const row of record.results[role].observations) {
      required(row.status === 'pass', 'Cannot pass with ' + row.status + ' result for ' + row.id);
    }
  }
  const observations = [...proof.criteria.map(r => [criterionId(r.id),r]), ...(proof.findings ?? []).map(r => ['finding:' + r.id,r])];
  for (const [id,row] of observations) {
    const item = record.checks.find(c => c.id === id);
    required(item?.observation?.status === 'pass' && row.evidence === item.observation.evidence, 'Missing mapped proof for ' + id);
  }
  const mutations = record.results.mutation?.observations || [];
  const decisions = sameIds(proof.mutations ?? [], mutations.map(r => r.id), 'mutation decision');
  for (const row of mutations) {
    const decision = decisions.get(row.id);
    required(filled(decision.reason) && (row.status === 'pass' ? decision.decision === 'caught' :
      ['equivalent','nonblocking','inconclusive'].includes(decision.decision)), 'Missing mutation assessment for ' + row.id);
  }
}
switch (action) {
  case 'scope': case 'finalScope': scope(action === 'finalScope'); break;
  case 'assign': case 'finalAssign': assign(); break;
  case 'gather': case 'finalGather': collectResults(); break;
  case 'guardRound': case 'guardFinal': guard(); break;
  default: throw Error('Unknown verification action');
}
