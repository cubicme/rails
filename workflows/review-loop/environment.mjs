// Rails embeds this script in the workflow snapshot. Run from the current project.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

const env = process.env;
const v = key => env['WF_VAR_' + key.toUpperCase()] ?? '';
const a = env.WF_ARTIFACTS_DIR;
const runDir = dirname(a);
const action = process.argv[2];
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim();
const head = () => git('rev-parse', '--verify', 'HEAD');
const commit = ref => git('rev-parse', '--verify', '--end-of-options', ref + '^{commit}');
const cleanHead = () => {
  if (git('status', '--porcelain')) throw Error('Commit the changes and leave a clean checkout first');
  return head();
};
function text(name, root = a) {
  const file = join(root, name);
  if (!lstatSync(file).isFile()) throw Error('Expected a regular file at ' + file);
  const raw = readFileSync(file, 'utf8');
  if (!raw.trim()) throw Error('Empty ' + file);
  return raw;
}
const read = (name, root) => JSON.parse(text(name, root));
function write(name, value) {
  const file = join(a, name);
  writeFileSync(file + '.tmp', typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  renameSync(file + '.tmp', file);
}
function report(outcome, vars = {}) {
  console.log('VARS: ' + JSON.stringify(vars));
  console.log('OUTCOME: ' + outcome);
}
function checkout(path, sha, branch = '') {
  if (!existsSync(path)) {
    git('worktree', 'add', '-q', ...(branch ? ['-b', branch] : ['--detach']), path, sha);
  }
  if (realpathSync(git('-C', path, 'rev-parse', '--show-toplevel')) !== realpathSync(path) ||
      git('-C', path, 'rev-parse', 'HEAD') !== sha ||
      git('-C', path, 'branch', '--show-current') !== branch ||
      git('-C', path, 'status', '--porcelain')) {
    throw Error('Cannot reuse a changed or unrelated checkout at ' + path);
  }
  return path;
}
const digest = data => createHash('sha256').update(data).digest('hex');
