import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const source = readFileSync(new URL('./hosting.mjs', import.meta.url), 'utf8');
const { hosting } = await import('data:text/javascript,' + encodeURIComponent(source + '\nexport { hosting };'));
const branch = 'feature/abc+123', base = 'release/v2', sha = 'a'.repeat(40);
const title = 'feat(api): add a route', body = '## Why\n\nExpose the route.';
const marker = '<!-- review-loop-123 -->', comment = 'One finding fixed.\n' + marker;

for (const github of [true, false]) {
  const provider = github ? 'github' : 'gitlab';
  const repo = github ? 'owner/project' : 'org/group/project';
  const origin = 'git@' + provider + '.com:' + repo + '.git';
  const url = 'https://' + provider + '.com/' + repo + (github ? '/pull/7' : '/-/merge_requests/7');
  const pulls = github ? '/repos/owner/project/pulls' : '/projects/org%2Fgroup%2Fproject/merge_requests';
  const notes = github ? '/repos/owner/project/issues/7/comments' : pulls + '/7/notes';
  const ref = { repo: { full_name: repo } };
  const item = github
    ? { state: 'open', head: { ...ref, ref: branch, sha }, base: { ...ref, ref: base }, html_url: url, number: 7, draft: false }
    : { state: 'opened', source_project_id: 9, target_project_id: 9, source_branch: branch, target_branch: base,
      web_url: url, iid: 7, sha, draft: false };

  test(provider + ' creates a ready request and updates only its text on replay', () => {
    const writes = [];
    const host = hosting(origin, (kind, method, path, data) => {
      assert.equal(kind, provider);
      if (method === 'GET') {
        const address = new URL(path, 'https://example.org');
        assert.equal(address.pathname, pulls);
        assert.equal(address.searchParams.get(github ? 'head' : 'source_branch'), github ? 'owner:' + branch : branch);
        assert.equal(address.searchParams.get('state'), item.state);
        return writes.length ? [item] : [];
      }
      writes.push({ method, path, data });
      return item;
    });
    assert.equal(host.feature(branch, base), null);
    assert.deepEqual(host.saveFeature(branch, base, title, body, sha), { url, sha });
    assert.deepEqual(host.saveFeature(branch, base, title, body, sha), { url, sha });
    assert.deepEqual(writes, [
      { method: 'POST', path: pulls, data: github ? { title, body, head: branch, base, draft: false }
        : { title, description: body, source_branch: branch, target_branch: base } },
      { method: github ? 'PATCH' : 'PUT', path: pulls + '/7', data: github ? { title, body } : { title, description: body } },
    ]);
  });

  test(provider + ' rejects ambiguous, draft, stale and cross-repository publication', () => {
    const host = records => hosting(origin, (_, method) => {
      assert.equal(method, 'GET');
      return records;
    });
    assert.throws(() => host([item, item]).feature(branch, base), /Several/);
    assert.throws(() => host([{ ...item, draft: true }]).feature(branch, base), /draft/);
    assert.throws(() => host([item]).saveFeature(branch, base, title, body, 'other'), /head changed/);
    assert.throws(() => host([item]).feature(branch, 'another'), /does not match/);
    assert.throws(() => host(item).fixes(url, 'another', base), /does not match/);
    assert.throws(() => host(item).fixes(url + '2', branch, base), /does not match/);
    assert.throws(() => host({ ...item, state: 'closed' }).fixes(url, branch, base), /does not match/);
    const fork = github ? { head: { ...item.head, repo: { full_name: 'fork/project' } } } : { source_project_id: 8 };
    assert.throws(() => host({ ...item, ...fork }).fixes(url, branch, base), /does not match/);
    const wrong = hosting(origin, () => assert.fail('Unexpected request'));
    if (!github) assert.throws(() => wrong.saveFeature(branch, base, 'Draft: ' + title, body, sha), /draft/);
    assert.throws(() => wrong.fixes(url.replace(repo, 'other/project'), branch, base), /URL on origin/);
    assert.throws(() => wrong.comment(url + '/notes', comment, marker), /URL on origin/);
  });

  test(provider + ' retries a lost comment response by checking page two of the draft review', () => {
    let sent = 0;
    const host = hosting('https://' + provider + '.com/' + repo, (kind, method, path, data) => {
      assert.equal(kind, provider);
      if (method === 'GET') {
        if (path === pulls + '/7') return { ...item, draft: true };
        if (path === notes + '?per_page=100&page=1') return Array(100).fill({ body: 'prior note' });
        assert.equal(path, notes + '?per_page=100&page=2');
        return sent ? [{ body: comment }] : [];
      }
      assert.equal(method, 'POST');
      assert.equal(path, notes);
      assert.deepEqual(data, { body: comment });
      sent++;
      throw Error('Response lost');
    });
    assert.deepEqual(host.fixes(url, branch, base), { url, sha });
    assert.throws(() => host.comment(url, comment, marker), /Response lost/);
    host.comment(url, comment, marker);
    assert.equal(sent, 1);
  });
}

test('origin validation rejects unrecognized hosts, embedded credentials and traversal', () => {
  for (const remote of ['git@other.test:owner/path', 'https://github.com.other.test/x/y',
    'https://user:pass@github.com/a/b', 'ssh://git@gitlab.com/team/../x', 'https://github.com/org/sub/repo']) {
    assert.throws(() => hosting(remote, () => assert.fail()), /origin/);
  }
  assert.equal(hosting('ssh://git@github.com/owner/repo.git', () => []).feature(branch, base), null);
});
