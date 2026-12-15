// Install through Rails so workflow validation uses the same catalog as a real run.
import { isDeepStrictEqual } from 'node:util';
import { pathToFileURL } from 'node:url';
import { build } from './build.mjs';

export async function install(base, updateId) {
  const workflow = build();
  const url = new URL('/api/workflows', base);
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw Error('Expected a local Rails URL');
  async function request(path, method = 'GET') {
    const response = await fetch(url.href + path, {
      method, redirect: 'error', signal: AbortSignal.timeout(15000),
      ...(method === 'GET' ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(workflow) }),
    });
    if (!response.ok) throw Error('Rails returned ' + response.status + ' ' + (await response.text()).slice(0, 800));
    return response.json();
  }
  const matches = (await request('')).filter(w => w.name === workflow.name);
  if (matches.length > 1) throw Error('Several workflows share this name. Resolve duplicates in Rails.');
  const same = item => Object.keys(workflow).every(k => isDeepStrictEqual(workflow[k], item[k]));
  const previous = matches[0];
  if (previous && same(previous)) return { id: previous.id, version: previous.version, action: 'unchanged' };
  if (previous?.id !== updateId) {
    throw Error(previous ? 'Existing workflow differs. To replace it explicitly pass its id ' + previous.id : 'Update id does not match any workflow with this name');
  }
  const saved = previous ? await request('/' + previous.id, 'PUT') : await request('', 'POST');
  const readback = await request('/' + saved.id);
  if (!same(readback)) throw Error('Workflow readback differs from generated definition for ' + saved.id);
  return {id: readback.id, version: readback.version, action: previous ? 'updated' : 'created'};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(await install(process.env.RAILS_URL || 'http://127.0.0.1:3001', process.argv[2]));
}
