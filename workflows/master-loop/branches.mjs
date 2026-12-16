// Only the collector writes shared artifacts. Scratch is outside the run's flat
// artifact directory. These are cooperative workspaces, not a security boundary.
import { mkdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

function bytes(name, dir = a) {
  const file = join(dir,name);
  const stat = lstatSync(file);
  if (!stat.isFile() || !stat.size) throw Error('Expected a nonempty regular file at ' + file);
  return readFileSync(file);
}

function exportFile(name, data) {
  // Atomic publication in a single collector. Keep temporary files out of
  // the artifact scan and preserve binary evidence byte for byte.
  const tmp = join(runDir, '.export-' + randomUUID());
  writeFileSync(tmp, data, {flag:'wx',mode:0o600});
  renameSync(tmp, join(a,name));
}

function privateDirectory(parent, name, create) {
  if (!/^[a-z][a-z0-9-]*$/.test(name)) throw Error('Invalid directory name');
  const dir = join(parent, name);
  if (create && !existsSync(dir)) mkdirSync(dir, { mode: 0o700 });
  if (!lstatSync(dir).isDirectory()) throw Error('Expected branch directory ' + dir);
  return dir;
}

function branchPaths(key, role, sha, create = false) {
  const root = privateDirectory(runDir, 'branches', create);
  const dir = privateDirectory(root, key, create);
  const scratch = privateDirectory(dir, role, create);
  const work = join(dir, 'checkout-' + role);
  const owner = role + '.json';
  const marker = JSON.stringify({key, role, head: sha});
  if (create && !existsSync(join(dir, owner))) {
    if (existsSync(work) || readdirSync(scratch).length) throw Error('Unowned branch ' + role);
    writeFileSync(join(dir, owner), marker, {flag:'wx', mode:0o600});
  }
  if (text(owner, dir) !== marker) throw Error('Branch identity changed for ' + role);
  return {dir, scratch, work};
}

function openBranches(key, roles, sha) {
  const vars = {};
  for (const role of roles) {
    const {dir, work} = branchPaths(key, role, sha, true);
    vars.branch_dir = dir;
    vars['work_' + role] = checkout(work, sha);
  }
  return vars;
}

function selectedFiles(scratch, names) {
  const files = new Map();
  const used = new Set();
  for (const name of names) {
    if (typeof name !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(name) || used.has(name.toLowerCase())) {
      throw Error('Invalid branch evidence name ' + name);
    }
    used.add(name.toLowerCase());
    files.set(name, bytes(name, scratch));
  }
  return files;
}

const inspectedBranches = new Map();
function readBranch(key, role, sha) {
  const {scratch} = branchPaths(key, role, sha);
  const raw = text('result.json', scratch);
  const result = JSON.parse(raw);
  if (result?.head !== sha || typeof result.summary !== 'string' || !result.summary.trim() || !Array.isArray(result.files)) {
    throw Error('Invalid branch result for ' + role);
  }
  const files = selectedFiles(scratch, ['result.json', ...result.files]);
  if (files.get('result.json').toString('utf8') !== raw) throw Error('Branch result changed during validation');
  inspectedBranches.set(scratch, files);
  return result;
}

// On replay, a partially released split is safe only if all exports exist.
function publishBranches(key, roles, sha) {
  const todo = [], release = [], receipts = {};
  let missing = false;
  for (const role of roles) {
    const {work, scratch} = branchPaths(key, role, sha);
    const files = inspectedBranches.get(scratch);
    if (!files) throw Error('Validate ' + role + ' before publishing');
    if (existsSync(work)) {
      checkout(work, sha);
      release.push(work);
    } else missing = true;
    receipts[role] = Object.fromEntries([...files].map(([name, data]) => {
      if (!bytes(name, scratch).equals(data)) throw Error('Branch evidence changed ' + name);
      const out = key + '-' + role + '-' + name;
      if (!existsSync(join(a, out))) todo.push({out, data});
      else if (!bytes(out).equals(data)) throw Error('Published evidence conflicts with ' + out);
      return [name, digest(data)];
    }));
  }
  if (missing && todo.length) throw Error('Missing branch checkout before publication');
  for (const {out, data} of todo) exportFile(out, data);
  for (const work of release) git('worktree', 'remove', work);
  return receipts;
}

// Keep the original panel contract and the standalone review history format.
function panelFiles(create) {
  if (cleanHead() !== v('panel_head')) throw Error('Panel checkout changed');
  const dir = privateDirectory(runDir, 'panel', create);
  const exports = [];
  for (const seat of ['seat-1', 'seat-2']) {
    const scratch = privateDirectory(dir, seat, create);
    if (create) continue;
    const {probes} = read(seat + '.json', scratch);
    if (!Array.isArray(probes) || probes.some(f => typeof f !== 'string' || !f.startsWith(seat + '-'))) {
      throw Error('Invalid panel probes for ' + seat);
    }
    for (const [name, data] of selectedFiles(scratch, [seat + '.md',seat + '.json',...probes])) {
      if (existsSync(join(a, name)) && !bytes(name).equals(data)) throw Error('Panel export conflicts with ' + name);
      exports.push([name, data]);
    }
  }
  for (const [name, data] of exports) exportFile(name, data);
  if (create) report('READY', {panel_dir:dir});
}
