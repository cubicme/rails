// Embedded with runtime.mjs for standalone reviews.
const reviewString = value => typeof value === 'string' && !!value.trim();
const reviewId = id => reviewString(id) && /^[\w.-]+$/.test(id);
const reviewKey = value => value.trim().replace(/\s+/g, ' ').toLowerCase();
const reviewSHA = value => typeof value === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);
const reviewStatuses = ['accepted', 'fixed', 'rejected', 'deferred', 'unresolved'];
function reviewDecisions(rows) {
  if (!Array.isArray(rows)) throw Error('Expected review decisions');
  const byId = new Map();
  for (const row of rows) {
    if (!reviewId(row?.id) || byId.has(row.id) || !reviewStatuses.includes(row.status) ||
        !reviewString(row.claim) || !reviewString(row.evidence)) {
      throw Error('Each decision needs a unique ID, claim, status and evidence');
    }
    byId.set(row.id, row);
  }
  return byId;
}

function previousReview(seed, repo, delivery, requested) {
  const root = dirname(runDir);
  let latest;
  for (const id of requested ? [requested] : readdirSync(root)) {
    if (!/^[0-9a-f-]{36}$/.test(id) || id === env.WF_RUN_ID) continue;
    const folder = join(root, id);
    const files = join(folder, 'artifacts');
    // Filter on small delivery records before opening a run's full workflow snapshot.
    if (!existsSync(join(files, 'review.json'))) continue;
    let snapshot, input, run;
    try {
      snapshot = text('delivery.json', files);
      input = JSON.parse(snapshot);
      if (input?.mode !== 'review' || input.pr_url !== delivery.pr_url) continue;
      run = read('run.json', folder);
    } catch { continue; } // An incomplete sibling run cannot invalidate this review.
    // Installations have independent version numbers. The verdict schema and
    // recorded digest determine compatibility across workflow updates.
    if (run?.status !== 'done' || run.id !== id || run.contextId !== seed.contextId ||
        run.workflow?.id !== seed.workflow.id || !Array.isArray(run.history) || !reviewString(run.updatedAt) ||
        (latest && run.updatedAt <= latest.updatedAt)) continue;
    const output = step => run.history.findLast(h => h?.stepId === step && h.status === 'succeeded')?.report?.vars;
    const setup = output('prepare');
    const hash = output('verdict')?.review_digest;
    if (!hash) continue;
    if (setup?.repo !== repo || setup.pr_url !== delivery.pr_url || setup.source_sha !== input.source_sha ||
        setup.delivery_digest !== digest(snapshot) || !reviewSHA(input.source_sha)) continue;
    try {
      git('merge-base', '--is-ancestor', input.source_sha, delivery.source_sha);
    } catch { continue; } // Force-pushed or unavailable history is not a continuation.
    latest = { id, files, setup, updatedAt: run.updatedAt, hash };
  }
  if (!latest) {
    if (requested) throw Error('Prior review must be a completed matching run on an ancestor of this head');
    return;
  }
  const raw = text('review.json', latest.files);
  const record = JSON.parse(raw);
  if (digest(raw) !== latest.hash || record.schema !== 1 || record.head !== latest.setup.source_sha || record.base !== latest.setup.merge_base) {
    throw Error('Prior review does not match the recorded verdict');
  }
  reviewDecisions(record.decisions);
  write('prior.json', raw);
  write('prior.md', reviewMarkdown(record));
  return latest.id;
}

function priorDigest() {
  if (!['prior.json', 'prior.md'].some(name => existsSync(join(a, name)))) return '';
  return digest(JSON.stringify([text('prior.json'), text('prior.md')]));
}

function reviewInputs(seed, repo, delivery) {
  const requested = v('prior_review');
  const pin = 'review-inputs.json';
  if (existsSync(join(a, pin))) {
    const saved = read(pin);
    if (saved.requested !== requested || saved.vars.prior_digest !== priorDigest()) throw Error('Prior review inputs changed');
    return saved.vars;
  }
  const external = priorDigest();
  if (external && requested) throw Error('Provide a prior run or an external review, not both');
  let prior_run = '';
  if (!external && (requested || delivery.pr_url)) prior_run = previousReview(seed, repo, delivery, requested) || '';
  const prior_digest = priorDigest();
  const prior = prior_digest ? read('prior.json') : {decisions:[]};
  reviewDecisions(prior.decisions);
  const prior_head = prior.head ?? '';
  if (prior_head !== '' && !reviewSHA(prior_head)) throw Error('Expected full prior head SHA');
  const vars = { prior_run, prior_head, prior_digest };
  write(pin, { requested, vars });
  return vars;
}

function reviewCandidates() {
  const ids = new Set();
  const reports = ['seat-1', 'seat-2'].map(seat => {
    const raw = text(seat + '.json');
    const { candidates } = JSON.parse(raw);
    if (!Array.isArray(candidates)) throw Error('Expected candidates in ' + seat);
    for (const row of candidates) {
      if (!reviewId(row?.id) || ids.has(row.id) || !reviewString(row.claim)) throw Error('Expected unique candidate IDs and claims');
      ids.add(row.id);
    }
    return [raw, text(seat + '.md')];
  });
  return { ids, digest: digest(JSON.stringify(reports)) };
}

// Preserve rename pairs so moving a file cannot make every old line a changed line.
function changedLine(base, head, source) {
  const { path, side, line } = source ?? {};
  if (!reviewString(path) || !['head','base'].includes(side) || !Number.isSafeInteger(line) || line < 1) return false;
  const changes = git('diff', '--name-status', '--no-ext-diff', '--no-textconv', '-z', '-M', base, head).split('\0');
  for (let i = 0; i < changes.length - 1;) {
    const status = changes[i++];
    const before = changes[i++];
    const after = status.startsWith('R') ? changes[i++] : before;
    if ((side === 'head' ? after : before) !== path || status === (side === 'head' ? 'D' : 'A')) continue;
    const diff = git('--literal-pathspecs', 'diff', '-M', '-U0', '--inter-hunk-context=0', '--no-color',
      '--no-ext-diff', '--no-textconv', base, head, '--', before, after);
    for (const hunk of diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
      const index = side === 'head' ? 3 : 1;
      if (line >= +hunk[index] && line < +hunk[index] + Number(hunk[index + 1] ?? 1)) return true;
    }
  }
  return false;
}

function reviewMarkdown({ verdict, summary, head, base, decisions }) {
  const lines = ['# ' + verdict, '', summary, '', 'Reviewed `' + base + '..' + head + '`'];
  for (const item of decisions) {
    const { id, severity, status, claim, origin, source, impact, remedy, evidence, new_evidence } = item;
    lines.push('', '## ' + id + ' · ' + (status === 'accepted' ? severity + ' · ' + origin : status), '', claim);
    if (source) lines.push('', '`' + source.path + ':' + source.line + '` (' + source.side + ')');
    if (impact) lines.push('', '**Impact** ' + impact);
    lines.push('', '**Evidence** ' + evidence);
    if (new_evidence) lines.push('', '**New evidence** ' + new_evidence);
    if (remedy) lines.push('', '**Remedy** ' + remedy);
  }
  return lines.join('\n') + '\n';
}

function reviewVerdict() {
  const { head, summary, decisions } = read('engineering.json');
  const base = v('merge_base');
  if (head !== v('panel_head') || head !== v('source_sha') || head !== cleanHead() ||
      base !== git('merge-base', head, v('target_sha')) || !reviewString(summary)) throw Error('Expected pinned review head and summary');
  const candidates = reviewCandidates();
  if (v('candidate_digest') !== candidates.digest || v('prior_digest') !== priorDigest()) throw Error('Review inputs changed');
  const previous = reviewDecisions(v('prior_digest') ? read('prior.json').decisions : []);
  const current = reviewDecisions(decisions);
  const previousClaims = new Map();
  for (const [id, older] of previous) {
    const row = current.get(id);
    if (!row) throw Error('Missing prior decision ' + id);
    previousClaims.set(reviewKey(older.claim), id);
    if (['fixed','rejected','deferred'].includes(older.status) && ['accepted','unresolved'].includes(row.status) &&
        (!reviewString(row.new_evidence) || reviewKey(row.new_evidence) === reviewKey(older.evidence))) {
      throw Error('Reopening ' + id + ' requires new evidence');
    }
  }
  for (const row of decisions) {
    const original = previousClaims.get(reviewKey(row.claim));
    if (original && original !== row.id) throw Error('Keep prior ID ' + original + ' for this claim');
    if (!Array.isArray(row.candidates) || row.candidates.some(id => !candidates.ids.delete(id))) {
      throw Error('Expected each candidate once in decisions');
    }
    if (row.status !== 'accepted') continue;
    if (!['blocking','important','suggestion'].includes(row.severity) ||
        !['introduced','amplified','pre-existing'].includes(row.origin) ||
        !reviewString(row.impact) || !reviewString(row.remedy)) throw Error('Expected severity, origin, impact and remedy for ' + row.id);
    if (row.severity === 'blocking' && (row.origin === 'pre-existing' || !changedLine(base, head, row.source))) {
      throw Error('Blocker ' + row.id + ' must cite a changed line and an introduced or amplified defect');
    }
  }
  if (candidates.ids.size) throw Error('Missing candidate decisions for ' + [...candidates.ids].join(', '));
  const accepted = decisions.filter(item => item.status === 'accepted');
  const verdict = accepted.some(item => item.severity === 'blocking') ? 'Changes requested'
    : decisions.some(item => item.status === 'unresolved') ? 'Needs evidence'
    : accepted.length ? 'Review notes' : 'No actionable findings';
  const limit = v('prior_digest') && !v('prior_head') ? '\n\nThe prior review had no known revision.' : '';
  const record = { schema: 1, verdict, head, base, summary: summary + limit, decisions };
  write('review.json', record);
  write('engineering.md', reviewMarkdown(record));
  return { verdict, review_digest: digest(text('review.json')) };
}
