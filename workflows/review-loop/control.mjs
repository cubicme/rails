// Embedded verbatim in Rails scripts. Invoke with node --input-type=module - next|route.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const env = process.env;
const dir = env.WF_ARTIFACTS_DIR || env.WF_VAR_ARTIFACTS;
const phase = env.WF_VAR_PHASE;
const pending = env.WF_VAR_PENDING_ENDS || '';

function check(ok, message) {
  if (!ok) throw new Error(message);
}

function positive(value, name) {
  check(/^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value)), `Invalid ${name}: ${value}`);
  return Number(value);
}

function read(name) {
  const text = readFileSync(resolve(dir, name), 'utf8');
  check(text.trim(), `Empty ${name}`);
  return text;
}

function bounds(ends) {
  const units = positive(env.WF_VAR_UNITS, 'units');
  const last = phase === 'plan' ? 0 : positive(env.WF_VAR_BATCH_LAST, 'batch_last');
  check(last <= units && (phase !== 'whole' || last === units), 'Invalid batch position');
  const rest = ends === '' ? [] : ends.split(',').map(n => positive(n, 'batch end'));
  const all = [last, ...rest];
  check(all.at(-1) === units && rest.every((n, i) => n > all[i]),
    'Batch ends must increase from the current position through the final unit');
  return { units, last, rest };
}

function next() {
  const { units, last, rest } = bounds(pending);
  const batch = phase === 'plan' ? 0 : positive(env.WF_VAR_BATCH, 'batch');
  check(batch <= last, 'Invalid batch number');
  check(!batch || ['keep', 'adjust'].includes(env.WF_VAR_PLAN_CHECK), 'Missing plan check');
  read('brief.md');
  for (let i = 1; i <= units; i++) read(`unit-${i}.md`);
  if (!rest.length) return ['DONE', { phase: 'whole', plan_check: '' }];
  const base = execFileSync('git', ['rev-parse', '--verify', 'HEAD'], { cwd: env.WF_CWD || process.cwd(), encoding: 'utf8' });
  return ['MORE', {
    phase: 'batches', batch: String(batch + 1), batch_first: String(last + 1), batch_last: String(rest[0]),
    batch_base: base.trim(), pending_ends: rest.slice(1).join(','), plan_check: ''
  }];
}

try {
  check(dir, 'Missing WF_ARTIFACTS_DIR');
  check(['plan', 'batches', 'whole'].includes(phase), 'Invalid phase');
  const action = process.argv[2];
  check(action === 'next', 'Expected next');
  const [outcome, vars] = next();
  console.log('VARS: ' + JSON.stringify(vars));
  console.log('OUTCOME: ' + outcome);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
