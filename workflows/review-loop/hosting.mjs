// Embedded alongside the delivery script. Only origin chooses the API host and repository.
function hosting(originUrl, api) {
  const match = /^(?:git@(github\.com|gitlab\.com):|(?:https:\/\/|ssh:\/\/(?:git@)?)(github\.com|gitlab\.com)\/)([\w./-]+?)\/?$/i.exec(originUrl);
  if (!match) throw Error('Expected a github.com or gitlab.com origin');
  const host = (match[1] || match[2]).toLowerCase();
  const github = host === 'github.com';
  const repo = match[3].replace(/\.git$/, '');
  const parts = repo.split('/');
  if (parts.length < 2 || (github && parts.length !== 2) || parts.some(part => !part || part === '.' || part === '..')) {
    throw Error('Invalid origin repository');
  }

  const root = github ? '/repos/' + repo : '/projects/' + encodeURIComponent(repo);
  const pulls = root + (github ? '/pulls' : '/merge_requests');
  const web = 'https://' + host + '/' + repo + (github ? '/pull/' : '/-/merge_requests/');
  const call = (method, path, body) => api(github ? 'github' : 'gitlab', method, path, body);
  function numberOf(url) {
    const suffix = url?.slice(web.length);
    if (url?.slice(0, web.length).toLowerCase() !== web.toLowerCase() || !/^[1-9]\d*\/?$/.test(suffix)) {
      throw Error('Expected a pull or merge request URL on origin');
    }
    return suffix.replace(/\/$/, '');
  }

  function* list(path) {
    const prefix = path + (path.includes('?') ? '&' : '?') + 'per_page=100&page=';
    for (let page = 1; ; page++) {
      const items = call('GET', prefix + page);
      if (!Array.isArray(items)) throw Error('Expected a page of results');
      yield* items;
      if (items.length < 100) return;
    }
  }

  function check(item, branch, base, ready, expectedNumber, expectedSha) {
    const url = github ? item.html_url : item.web_url;
    const number = numberOf(url);
    const sameRepo = github
      ? [item.head, item.base].every(ref => ref?.repo?.full_name?.toLowerCase() === repo.toLowerCase())
      : item.source_project_id && item.source_project_id === item.target_project_id;
    const sha = github ? item.head?.sha : item.sha;
    if (number !== String(github ? item.number : item.iid) || (expectedNumber && number !== expectedNumber) ||
        !sameRepo || item.state !== (github ? 'open' : 'opened') ||
        (github ? item.head.ref : item.source_branch) !== branch ||
        (github ? item.base.ref : item.target_branch) !== base) {
      throw Error('Pull or merge request does not match the open origin branch and target');
    }
    if (ready && (item.draft || item.work_in_progress)) throw Error('Unexpected draft pull or merge request');
    if (!sha || (expectedSha && sha !== expectedSha)) throw Error('Pull or merge request head changed');
    return { url, sha };
  }

  function feature(branch, base) {
    const query = github ? '?state=open&head=' + encodeURIComponent(parts[0] + ':' + branch)
      : '?scope=all&state=opened&source_branch=' + encodeURIComponent(branch);
    const matches = [...list(pulls + query)];
    if (matches.length > 1) throw Error('Several open requests match the feature branch');
    return matches.length ? check(matches[0], branch, base, true) : null;
  }

  function saveFeature(branch, base, title, body, expectedSha) {
    if (!github && /^\s*(?:\[(?:draft|wip)\]|\((?:draft|wip)\)|(?:draft|wip):)/i.test(title)) {
      throw Error('GitLab would treat this title as a draft');
    }
    const prior = feature(branch, base);
    if (prior && expectedSha && prior.sha !== expectedSha) throw Error('Pull or merge request head changed');
    const number = prior && numberOf(prior.url);
    const change = github ? { title, body } : { title, description: body };
    const saved = prior
      ? call(github ? 'PATCH' : 'PUT', pulls + '/' + number, change)
      : call('POST', pulls, { ...change, ...(github ? { head: branch, base, draft: false }
        : { source_branch: branch, target_branch: base }) });
    return check(saved, branch, base, true, number, expectedSha);
  }

  function fixes(url, branch, base) {
    const number = numberOf(url);
    return check(call('GET', pulls + '/' + number), branch, base, false, number);
  }

  function comment(url, body, marker) {
    const number = numberOf(url);
    const path = github ? root + '/issues/' + number + '/comments' : pulls + '/' + number + '/notes';
    if (!marker || !body.includes(marker)) throw Error('Missing run marker on dispositions comment');
    for (const note of list(path)) {
      if (note.body.includes(marker)) return;
    }
    const saved = call('POST', path, { body });
    if (!saved?.body?.includes(marker)) throw Error('Could not confirm dispositions comment');
  }

  return { feature, saveFeature, fixes, comment };
}
