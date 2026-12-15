#!/usr/bin/env node
// Store complete evidence for deterministic checks, local to one Rails run.
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const sha = data => createHash('sha256').update(data).digest('hex');
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const artifactDir = process.env.WF_ARTIFACTS_DIR;
const { values, positionals: argv } = parseArgs({
  options: {
    base: { type: 'string' }, profile: { type: 'string' }, input: { type: 'string', multiple: true },
    fresh: { type: 'boolean' },
  },
  allowPositionals: true,
});
if (!artifactDir || !values.base || !values.profile?.trim() || !argv.length) {
  throw Error('Set WF_ARTIFACTS_DIR and use rails-proof --base SHA --profile TOOLCHAIN [--input FILE] [--fresh] -- COMMAND [ARG…]');
}
const proofDir = join(resolve(artifactDir), 'proofs');
mkdirSync(proofDir, { recursive: true, mode: 0o700 });
const version = sha(readFileSync(fileURLToPath(import.meta.url)));
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(WF_|TMUX|SHLVL$|_$|OLDPWD$)/.test(name)));
function snapshot() {
  if (git('status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none')) {
    throw Error('A reusable check requires a clean checkout. Commit the batch or run the check directly.');
  }
  const rev = ref => git('rev-parse', '--verify', '--end-of-options', ref + '^{commit}');
  return {
    version, cwd: process.cwd(), head: rev('HEAD'), base: rev(values.base), profile: values.profile,
    platform: [process.platform, process.arch, process.version, process.execPath],
    argv, inputs: (values.input ?? []).map(p => [resolve(p), sha(readFileSync(p))]),
    environment: sha(JSON.stringify(Object.entries(env).sort())),
  };
}
const before = snapshot();
const key = sha(JSON.stringify(before));
const record = join(proofDir, key + '.json');
if (!values.fresh) {
  try {
    const result = JSON.parse(readFileSync(record, 'utf8'));
    const log = join(proofDir, result.log);
    if (result.status === 0 && sha(JSON.stringify(result.check)) === key &&
        dirname(log) === proofDir && statSync(log).isFile() && sha(readFileSync(log)) === result.digest) {
      console.log('Reused passing check', record, log);
      process.exit(0);
    }
  } catch (err) {
    if (!(err instanceof SyntaxError) && err.code !== 'ENOENT') throw err;
  }
}
// Every attempt gets its own log. Only an atomic success record can enable reuse.
rmSync(record, { force: true });
const id = key + '-' + randomUUID();
const log = join(proofDir, id + '.log');
const fd = openSync(log, 'wx', 0o600);
console.log('Check output', log);
const child = spawn(argv[0], argv.slice(1), { stdio: ['ignore', fd, fd], env });
closeSync(fd);
const status = await new Promise((done, reject) => {
  child.once('error', reject);
  child.once('close', code => done(code ?? 1));
});
const result = { check: before, status, log: id + '.log', digest: sha(readFileSync(log)) };
const receipt = join(proofDir, id + '.json');
writeFileSync(receipt, JSON.stringify(result) + '\n', { flag: 'wx', mode: 0o600 });
if (status === 0 && sha(JSON.stringify(snapshot())) === key) {
  renameSync(receipt, record);
  console.log('Saved passing check', record);
} else if (!status) {
  throw Error('Check inputs changed while the command was running.');
} else {
  console.error('Check failed', receipt);
  process.exitCode = status;
}
