import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Context, Edge, Step, Workflow } from '../shared/types';
import { createFsm, PREVIOUS_MESSAGE_LIMIT } from './fsm';
import type { PromptInput } from './interfaces';

const fsm = createFsm();
const now = '2026-10-14T00:00:00.000Z';

const context: Context = { id: 'c', name: 'proj', cwd: '/repo', text: 'Monorepo. Use pnpm.', createdAt: now, updatedAt: now };

function step(id: string, extra: Partial<Step> = {}): Step {
  return { id, name: `Step ${id}`, kind: 'agent', agent: 'claude', dispatch: `Do ${id}.`, script: '', position: { x: 0, y: 0 }, ...extra };
}

function wf(edges: [string, string, string][], steps = ['a', 'b', 'c', 'd']): Workflow {
  return {
    id: 'w',
    name: 'w',
    version: 1,
    initialStepId: steps[0],
    steps: steps.map((s) => step(s)),
    edges: edges.map(([from, to, outcome], i): Edge => ({ id: `e${i}`, from, to, outcome })),
    createdAt: now,
    updatedAt: now,
  };
}

function input(extra: Partial<PromptInput> = {}): PromptInput {
  return { context, step: step('a'), cwd: '/repo', vars: {}, allowedOutcomes: [], ...extra };
}

describe('composePrompt', () => {
  test('minimal prompt has context, task and how-to-finish sections only', () => {
    const p = fsm.composePrompt(input());
    assert.ok(p.startsWith('# Project context\n\nMonorepo. Use pnpm.\n\nWorking directory: /repo\n\n# Task\n\nDo a.\n\n# How to finish\n'));
    assert.ok(!p.includes('# Previous step'));
    assert.ok(!p.includes('# Variables'));
    assert.ok(!p.includes('OUTCOME'), 'no outcome demanded without labelled edges');
    assert.match(p, /VARS: \{"key": "value"\}/);
    assert.match(p, /reserved key `cwd`/);
  });

  test('sections appear in order with run dispatch, previous step and variables', () => {
    const p = fsm.composePrompt(
      input({
        cwd: '/repo/.worktrees/feat',
        runDispatch: 'Ticket: add OAuth login.',
        vars: { cwd: '/repo/.worktrees/feat', branch: 'feat/oauth' },
        previous: { stepName: 'Review', outcome: 'changes', lastMessage: 'Missing tests.\nOUTCOME: changes' },
        allowedOutcomes: ['approved', 'changes'],
      }),
    );
    const order = ['# Project context', '# Task', '# Previous step', '# Variables', '# How to finish'].map((h) => p.indexOf(h));
    assert.ok(order.every((i) => i >= 0), 'all sections present');
    assert.deepEqual([...order].sort((x, y) => x - y), order, 'sections in order');
    assert.match(p, /Working directory: \/repo\/\.worktrees\/feat/);
    assert.match(p, /# Task\n\nDo a\.\n\nTicket: add OAuth login\.\n/);
    assert.match(p, /# Previous step\n\nStep: Review\nOutcome: changes\n\nLast message:\n\nMissing tests\.\nOUTCOME: changes\n/);
    assert.match(p, /# Variables\n\ncwd: \/repo\/\.worktrees\/feat\nbranch: feat\/oauth\n/);
    assert.match(p, /`OUTCOME: <label>` where <label> is exactly one of: approved, changes\./);
  });

  test('previous step without outcome or message, empty context text, empty dispatch', () => {
    const p = fsm.composePrompt(
      input({ context: { ...context, text: '  ' }, step: step('a', { dispatch: '' }), previous: { stepName: 'Setup' } }),
    );
    assert.ok(p.startsWith('# Project context\n\nWorking directory: /repo\n\n# Task\n\n(no instructions given)\n'));
    assert.match(p, /Step: Setup\nOutcome: \(none\)\n\nLast message:\n\n\(none\)/);
  });

  test('a single allowed outcome is offered but not demanded', () => {
    const p = fsm.composePrompt(input({ allowedOutcomes: ['approved'] }));
    assert.match(p, /Optional: `OUTCOME: approved`/);
    assert.ok(!p.includes('Required'));
  });

  test('a huge previous message is clipped to its tail', () => {
    const long = 'a'.repeat(PREVIOUS_MESSAGE_LIMIT) + 'TAIL';
    const p = fsm.composePrompt(input({ previous: { stepName: 'Script', lastMessage: long } }));
    assert.match(p, /\(truncated, last 20000 characters\)/);
    assert.ok(p.includes('TAIL'));
    assert.ok(p.length < long.length + 2000);
  });
});

describe('parseResult', () => {
  test('absent or empty message', () => {
    assert.deepEqual(fsm.parseResult(undefined), { vars: {} });
    assert.deepEqual(fsm.parseResult(''), { vars: {} });
    assert.deepEqual(fsm.parseResult('All done, nothing to report.'), { vars: {} });
  });

  test('plain lines', () => {
    assert.deepEqual(fsm.parseResult('Done.\nOUTCOME: approved\nVARS: {"branch": "feat/x"}'), {
      outcome: 'approved',
      vars: { branch: 'feat/x' },
    });
  });

  test('uses the last OUTCOME and the last VARS line', () => {
    const r = fsm.parseResult('OUTCOME: first\nVARS: {"a": "1"}\nmore text\nOUTCOME:  Second \nVARS: {"b": "2"}\n');
    assert.equal(r.outcome, 'Second');
    assert.deepEqual(r.vars, { b: '2' });
  });

  test('the last VARS line wins even when invalid', () => {
    assert.deepEqual(fsm.parseResult('VARS: {"a": "1"}\nVARS: {not json}').vars, {});
    assert.deepEqual(fsm.parseResult('VARS: not json at all').vars, {});
    assert.deepEqual(fsm.parseResult('VARS:').vars, {});
  });

  test('VARS must be a JSON object', () => {
    assert.deepEqual(fsm.parseResult('VARS: ["a"]').vars, {});
    assert.deepEqual(fsm.parseResult('VARS: "x"').vars, {});
    assert.deepEqual(fsm.parseResult('VARS: null').vars, {});
    assert.deepEqual(fsm.parseResult('VARS: 3').vars, {});
  });

  test('VARS values are coerced to strings; objects and arrays are JSON-stringified', () => {
    const r = fsm.parseResult('VARS: {"n": 42, "f": 1.5, "t": true, "z": null, "o": {"k": [1, "x"]}, "arr": [1, 2], "s": "plain"}');
    assert.deepEqual(r.vars, { n: '42', f: '1.5', t: 'true', z: 'null', o: '{"k":[1,"x"]}', arr: '[1,2]', s: 'plain' });
  });

  test('leading whitespace and markdown decoration', () => {
    const cases: [string, string][] = [
      ['   OUTCOME: approved', 'approved'],
      ['\tOUTCOME:approved', 'approved'],
      ['**OUTCOME:** approved', 'approved'],
      ['**OUTCOME: approved**', 'approved'],
      ['*OUTCOME*: approved', 'approved'],
      ['__OUTCOME__: approved', 'approved'],
      ['`OUTCOME: approved`', 'approved'],
      ['OUTCOME: `approved`', 'approved'],
      ['OUTCOME: **approved**', 'approved'],
      ['- OUTCOME: approved', 'approved'],
      ['> OUTCOME: approved', 'approved'],
      ['## OUTCOME: approved', 'approved'],
      ['OUTCOME: approved.', 'approved'],
      ['OUTCOME: needs_work', 'needs_work'],
      ['OUTCOME: _approved_', 'approved'],
      ['OUTCOME: Needs Changes', 'Needs Changes'],
    ];
    for (const [line, expected] of cases) {
      assert.equal(fsm.parseResult(`summary\n${line}\n`).outcome, expected, line);
    }
  });

  test('VARS with decoration and surrounding backticks', () => {
    assert.deepEqual(fsm.parseResult('**VARS:** `{"a": "1"}`').vars, { a: '1' });
    assert.deepEqual(fsm.parseResult('  `VARS: {"a": "1"}`').vars, { a: '1' });
    assert.deepEqual(fsm.parseResult('VARS: ``{"a": "x`y"}``').vars, { a: 'x`y' });
  });

  test('CRLF line endings and code fences', () => {
    const r = fsm.parseResult('text\r\n```\r\nOUTCOME: done\r\nVARS: {"a": "1"}\r\n```\r\n');
    assert.equal(r.outcome, 'done');
    assert.deepEqual(r.vars, { a: '1' });
  });

  test('pretty-printed VARS object starting on the VARS line', () => {
    const r = fsm.parseResult('VARS: {\n  "cwd": "/tmp/wt",\n  "n": 1\n}\nOUTCOME: ok');
    assert.deepEqual(r.vars, { cwd: '/tmp/wt', n: '1' });
    assert.equal(r.outcome, 'ok');
    assert.deepEqual(fsm.parseResult('VARS: {\n  "a": \n```\n}').vars, {});
  });

  test('keyword must start the line, be upper case and be followed by a colon', () => {
    assert.equal(fsm.parseResult('The OUTCOME: approved').outcome, undefined);
    assert.equal(fsm.parseResult('Outcome: approved').outcome, undefined);
    assert.equal(fsm.parseResult('OUTCOMES: approved').outcome, undefined);
    assert.equal(fsm.parseResult('OUTCOME approved').outcome, undefined);
  });

  test('an empty last OUTCOME yields no outcome', () => {
    assert.equal(fsm.parseResult('OUTCOME: approved\nOUTCOME:   ').outcome, undefined);
    assert.equal(fsm.parseResult('OUTCOME: ** **').outcome, undefined);
  });

  test('long decoration-only lines parse quickly', () => {
    const started = Date.now();
    fsm.parseResult(`${'-*_'.repeat(20_000)}x\n${'*'.repeat(50_000)}`);
    assert.ok(Date.now() - started < 500);
  });
});

describe('allowedOutcomes', () => {
  test('excludes reserved labels, dedupes case-insensitively, keeps order', () => {
    const w = wf([
      ['a', 'b', 'approved'],
      ['a', 'c', ' Changes '],
      ['a', 'd', 'error'],
      ['a', 'd', '*'],
      ['a', 'b', ''],
      ['a', 'c', 'APPROVED'],
      ['b', 'c', 'other'],
    ]);
    assert.deepEqual(fsm.allowedOutcomes(w, 'a'), ['approved', 'Changes']);
    assert.deepEqual(fsm.allowedOutcomes(w, 'c'), []);
  });
});

describe('transition', () => {
  const ok = (outcome?: string) => ({ exitCode: 0, parsed: { outcome, vars: {} } });
  const exit = (code: number, outcome?: string) => ({ exitCode: code, parsed: { outcome, vars: {} } });

  test('rule 1: non-zero exit takes the error edge', () => {
    const w = wf([['a', 'b', 'approved'], ['a', 'c', 'Error']]);
    assert.deepEqual(fsm.transition(w, 'a', exit(1, 'approved')), { kind: 'next', stepId: 'c', edgeId: 'e1' });
  });

  test('rule 1: non-zero exit without an error edge fails', () => {
    const w = wf([['a', 'b', '']]);
    assert.deepEqual(fsm.transition(w, 'a', exit(137)), { kind: 'fail', reason: 'agent exited 137' });
    assert.deepEqual(fsm.transition(wf([]), 'a', exit(2)), { kind: 'fail', reason: 'agent exited 2' });
  });

  test('rule 2: no outgoing edges is done', () => {
    assert.deepEqual(fsm.transition(wf([['b', 'c', '']]), 'a', ok('whatever')), { kind: 'done' });
  });

  test('rule 2: only an error edge and a successful exit is done', () => {
    assert.deepEqual(fsm.transition(wf([['a', 'b', 'error']]), 'a', ok()), { kind: 'done' });
  });

  test('rule 3: a single edge is always taken, whatever its label or the outcome', () => {
    assert.deepEqual(fsm.transition(wf([['a', 'b', '']]), 'a', ok()), { kind: 'next', stepId: 'b', edgeId: 'e0' });
    assert.deepEqual(fsm.transition(wf([['a', 'b', 'approved']]), 'a', ok('rejected')), { kind: 'next', stepId: 'b', edgeId: 'e0' });
    assert.deepEqual(fsm.transition(wf([['a', 'b', '*']]), 'a', ok()), { kind: 'next', stepId: 'b', edgeId: 'e0' });
  });

  test('rule 3: the error edge does not count as the single edge', () => {
    const w = wf([['a', 'b', ''], ['a', 'c', 'error']]);
    assert.deepEqual(fsm.transition(w, 'a', ok()), { kind: 'next', stepId: 'b', edgeId: 'e0' });
  });

  test('rule 4: outcome matches a label case-insensitively and trimmed', () => {
    const w = wf([['a', 'b', 'approved'], ['a', 'c', ' Changes '], ['a', 'd', '*']]);
    assert.deepEqual(fsm.transition(w, 'a', ok('APPROVED')), { kind: 'next', stepId: 'b', edgeId: 'e0' });
    assert.deepEqual(fsm.transition(w, 'a', ok('changes')), { kind: 'next', stepId: 'c', edgeId: 'e1' });
  });

  test('rule 4: a reported outcome cannot select the error edge on success', () => {
    const w = wf([['a', 'b', 'approved'], ['a', 'c', 'error'], ['a', 'd', '*']]);
    assert.deepEqual(fsm.transition(w, 'a', ok('error')), { kind: 'next', stepId: 'd', edgeId: 'e2' });
  });

  test('rule 5: the wildcard catches unmatched and missing outcomes', () => {
    const w = wf([['a', 'b', 'approved'], ['a', 'c', '*']]);
    assert.deepEqual(fsm.transition(w, 'a', ok('meh')), { kind: 'next', stepId: 'c', edgeId: 'e1' });
    assert.deepEqual(fsm.transition(w, 'a', ok()), { kind: 'next', stepId: 'c', edgeId: 'e1' });
  });

  test('rule 6: no match and no wildcard fails', () => {
    const w = wf([['a', 'b', 'approved'], ['a', 'c', 'changes']]);
    assert.deepEqual(fsm.transition(w, 'a', ok('maybe')), { kind: 'fail', reason: 'no edge for outcome maybe' });
    assert.deepEqual(fsm.transition(w, 'a', ok()), { kind: 'fail', reason: 'no edge for outcome (none)' });
  });

  test('rule order: error edge beats a matching outcome when the exit is non-zero', () => {
    const w = wf([['a', 'b', 'approved'], ['a', 'c', 'error']]);
    assert.deepEqual(fsm.transition(w, 'a', exit(3, 'approved')), { kind: 'next', stepId: 'c', edgeId: 'e1' });
  });
});
