// Opt-in live board check: npm run check:board -- <boardId>. It starts the dashboard as a child with only
// this board in JIRA_VERIFIED_BOARDS, reads the board's complete list through /jira/api/issues for both
// sorts (hide finished on), and compares complete ID sets with a second computation of the documented rule
// through twg (checks/boardRun.ts). It needs the owner's own JIRA_EMAIL and JIRA_API_TOKEN.
//
// Outcomes: pass, fail, inconclusive. Only pass exits 0. It prints counts and fixed tokens only: no key,
// summary, account, token or email. Jira is read, never written. A pass is the only thing that justifies
// adding the board's ID to JIRA_VERIFIED_BOARDS.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ConfigError, parseConfig } from '../src/server/config';
import { parseJson } from '../src/server/json';
import { startDashboardChild } from './dashboardChild';
import { boardChildEnv, readBoardList, runBoardCheck, type Post } from './boardRun';

const arg = process.argv.slice(2).find((a) => a !== '--');
const boardId = /^[1-9][0-9]{0,9}$/.test(arg ?? '') ? Number(arg) : undefined;

const print = (line: Record<string, unknown>) => console.log(JSON.stringify(line));

/** A POST to the dashboard child, as `readBoardList` wants it. */
const poster = (base: string): Post => async (route, body) => {
  const res = await fetch(`${base}/${route}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(120_000) });
  return { status: res.status, json: parseJson(await res.text()) };
};

async function main(): Promise<number> {
  if (boardId === undefined) {
    print({ check: 'board', outcome: 'inconclusive', reason: 'usage', usage: 'check:board -- <boardId>' });
    return 1;
  }
  let config;
  try {
    config = parseConfig(process.env);
  } catch (err) {
    print({ check: 'board', board: boardId, outcome: 'inconclusive', reason: 'config', variable: err instanceof ConfigError ? err.variable : 'unknown' });
    return 1;
  }
  if (!config.credentials) {
    // Without the owner's REST login the board cannot be read at all: nothing was verified, nothing may be enabled.
    print({ check: 'board', board: boardId, outcome: 'inconclusive', reason: 'no_credentials' });
    return 1;
  }
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'jira-board-check-'));
  let child;
  try {
    try {
      child = await startDashboardChild(boardChildEnv(process.env, boardId, dataDir));
    } catch (err) {
      print({ check: 'board', board: boardId, outcome: 'inconclusive', reason: (err as { code?: string }).code ?? 'dashboard_not_started' });
      return 1;
    }
    const post = poster(child.base);
    const { judgement, attempts } = await runBoardCheck({ config, boardId, readApp: (sort) => readBoardList(post, boardId, sort) });
    print({ check: 'board', board: boardId, outcome: judgement.outcome, reason: judgement.reason, attempts, outsideFirstColumn: judgement.outsideFirstColumn, projectOnly: judgement.projectOnly });
    for (const f of judgement.perSort) print({ check: 'board', board: boardId, ...f });
    return judgement.outcome === 'pass' ? 0 : 1;
  } finally {
    await child?.stop();
    await rm(dataDir, { recursive: true, force: true });
  }
}

process.exitCode = await main();
