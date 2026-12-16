import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import type { Answer, Artifact, CallResult, Edge, EdgeRule, OpenCallView, Prompt, Protocol, Report, Request, RunContext, Step, ToolView, Workflow } from '../shared/types';
import { createFsm, HAND_OVER, messageBody } from './fsm';
import type { PromptInput } from './interfaces';

const fsm = createFsm();
const now = '2026-10-14T00:00:00.000Z';
const DIR = '/data/runs/r1/artifacts';

function step(id: string, extra: Partial<Step> = {}): Step {
  return { id, name: `Step ${id}`, kind: 'agent', model: 'opus', dispatch: `Do ${id}.`, script: '', position: { x: 0, y: 0 }, ...extra };
}

const always: EdgeRule = { kind: 'always' };
const fallback: EdgeRule = { kind: 'fallback' };
const error: EdgeRule = { kind: 'error' };
const out = (label: string): EdgeRule => ({ kind: 'outcome', label });

function wf(edges: [string, string, EdgeRule][], steps = ['a', 'b', 'c', 'd']): Workflow {
  return {
    id: 'w',
    name: 'w',
    version: 1,
    initialStepId: steps[0],
    variables: [],
    steps: steps.map((s) => step(s)),
    edges: edges.map(([from, to, rule], i): Edge => ({ id: `e${i}`, from, to, rule })),
    createdAt: now,
    updatedAt: now,
  };
}

function artifact(name: string, stepIndex: number, stepName: string, bytes = 10): Artifact {
  return { name, producedBy: { stepIndex, stepName }, createdAt: now, bytes };
}

function ctx(extra: Partial<RunContext> = {}): RunContext {
  return { vars: { cwd: '/repo' }, artifacts: [], ...extra };
}

function protocol(outcomes: string[] = [], outcomeRequired = outcomes.length >= 2): Protocol {
  return { outcomes, outcomeRequired, artifactsDir: DIR };
}

function input(extra: Partial<PromptInput> = {}): PromptInput {
  return {
    step: step('a'),
    project: { text: 'Monorepo. Use pnpm.', cwd: '/repo' },
    request: '',
    context: ctx(),
    protocol: protocol(),
    ...extra,
  };
}

function request(extra: Partial<Request> = {}): Request {
  return {
    id: 'q1',
    runId: 'r1',
    stepIndex: 2,
    stepName: 'Implement',
    to: 'user',
    title: 'Does the login work on the device?',
    options: ['works', 'broken'],
    status: 'answered',
    createdAt: now,
    ...extra,
  };
}

function answered(req: Request = request(), answer: Partial<Answer> = {}): NonNullable<PromptInput['answer']> {
  const a: Answer = { option: 'broken', text: 'The button does nothing.', by: 'user', at: now, ...answer };
  return { request: { ...req, answer: a }, answer: a, askedAt: { stepIndex: req.stepIndex, messageArtifact: '2-implement.md' } };
}

const kinds = (p: Prompt) => p.sections.map((s) => s.kind);
const headings = (text: string) => text.split('\n').filter((l) => l.startsWith('# '));

/** The rendered text of one `# Heading` section, up to the next heading. */
function section(text: string, heading: string): string {
  const start = text.indexOf(`# ${heading}\n`);
  assert.ok(start >= 0, `missing section ${heading}`);
  const end = text.indexOf('\n# ', start + 1);
  return text.slice(start, end < 0 ? undefined : end);
}

describe('protocolFor', () => {
  test('lists outcome labels in edge order and ignores other rules and other steps', () => {
    const w = wf([
      ['a', 'b', out('approved')],
      ['a', 'd', error],
      ['a', 'c', out(' Changes ')],
      ['a', 'd', fallback],
      ['b', 'c', out('other')],
    ]);
    assert.deepEqual(fsm.protocolFor(w, 'a', DIR), { outcomes: ['approved', 'Changes'], outcomeRequired: true, artifactsDir: DIR });
  });

  test('one outcome is optional; none is optional', () => {
    assert.deepEqual(fsm.protocolFor(wf([['a', 'b', out('ok')], ['a', 'c', fallback]]), 'a', DIR), {
      outcomes: ['ok'],
      outcomeRequired: false,
      artifactsDir: DIR,
    });
    assert.deepEqual(fsm.protocolFor(wf([['a', 'b', always]]), 'a', DIR), { outcomes: [], outcomeRequired: false, artifactsDir: DIR });
    assert.deepEqual(fsm.protocolFor(wf([]), 'a', DIR).outcomes, []);
  });

  test('defensive against unvalidated input: blank and duplicate labels are dropped', () => {
    const w = wf([['a', 'b', out('ok')], ['a', 'c', out('  ')], ['a', 'd', out('OK')]]);
    assert.deepEqual(fsm.protocolFor(w, 'a', DIR), { outcomes: ['ok'], outcomeRequired: false, artifactsDir: DIR });
  });

  test('an agent step that may not ask carries ask: false; asking steps carry no ask key', () => {
    const w = wf([['a', 'b', out('ok')]], ['a', 'b', 'c']);
    w.steps[0] = step('a', { ask: false });
    w.steps[1] = step('b', { ask: true });
    assert.deepEqual(fsm.protocolFor(w, 'a', DIR), { outcomes: ['ok'], outcomeRequired: false, artifactsDir: DIR, ask: false });
    assert.deepEqual(fsm.protocolFor(w, 'b', DIR), { outcomes: [], outcomeRequired: false, artifactsDir: DIR });
    assert.deepEqual(fsm.protocolFor(w, 'c', DIR), { outcomes: [], outcomeRequired: false, artifactsDir: DIR });
  });

  test('a script step may always ask: a stale ask: false is ignored', () => {
    const w = wf([], ['a']);
    w.steps[0] = step('a', { kind: 'script', script: 'echo hi', ask: false });
    assert.equal('ask' in fsm.protocolFor(w, 'a', DIR), false);
  });
});

describe('composePrompt', () => {
  test('first step with nothing optional: project, task, protocol', () => {
    assert.deepEqual(fsm.composePrompt(input()), {
      sections: [
        { kind: 'project', text: 'Monorepo. Use pnpm.', cwd: '/repo' },
        { kind: 'task', dispatch: 'Do a.' },
        { kind: 'protocol', protocol: protocol() },
      ],
    });
  });

  test('all sections, in order, fed from project, request and context', () => {
    const arts = [artifact('0-plan.md', 0, 'Plan')];
    const p = fsm.composePrompt(
      input({
        project: { text: 'Monorepo.', cwd: '/repo/.worktrees/feat' },
        request: 'Add OAuth login.',
        context: ctx({ vars: { cwd: '/repo/.worktrees/feat', branch: 'feat/oauth' }, artifacts: arts }),
        protocol: protocol(['approved', 'changes']),
        previous: { stepName: 'Plan', outcome: 'done', messageArtifact: '0-plan.md' },
      }),
    );
    assert.deepEqual(p.sections, [
      { kind: 'project', text: 'Monorepo.', cwd: '/repo/.worktrees/feat' },
      { kind: 'request', text: 'Add OAuth login.' },
      { kind: 'task', dispatch: 'Do a.' },
      { kind: 'previous', stepName: 'Plan', outcome: 'done', messageArtifact: '0-plan.md' },
      { kind: 'variables', vars: { branch: 'feat/oauth' } },
      { kind: 'artifacts', dir: DIR, items: arts },
      { kind: 'protocol', protocol: protocol(['approved', 'changes']) },
    ]);
  });

  test('a blank request, no vars besides cwd and no artifacts are omitted; previous without outcome has no outcome key', () => {
    const p = fsm.composePrompt(input({ request: '  \n ', previous: { stepName: 'Plan', messageArtifact: '0-plan.md' } }));
    assert.deepEqual(kinds(p), ['project', 'task', 'previous', 'protocol']);
    assert.ok(!('outcome' in p.sections[2]));
  });

  test('the reserved cwd var is not repeated under variables', () => {
    const p = fsm.composePrompt(input({ context: ctx({ vars: { cwd: '/repo', ticket: 'AB-1' } }) }));
    assert.deepEqual(p.sections.find((s) => s.kind === 'variables'), { kind: 'variables', vars: { ticket: 'AB-1' } });
    assert.deepEqual(kinds(fsm.composePrompt(input({ context: ctx({ vars: {} }) }))), ['project', 'task', 'protocol']);
  });

  test('the request appears for every step, first or later', () => {
    const first = fsm.renderPrompt(fsm.composePrompt(input({ request: 'Ship the login page.' })));
    const later = fsm.renderPrompt(
      fsm.composePrompt(
        input({
          step: step('c'),
          request: 'Ship the login page.',
          context: ctx({ vars: { cwd: '/repo', x: '1' }, artifacts: [artifact('1-step-b.md', 1, 'Step b')] }),
          previous: { stepName: 'Step b', messageArtifact: '1-step-b.md' },
        }),
      ),
    );
    for (const text of [first, later]) assert.match(section(text, 'Request'), /Ship the login page\./);
  });

  test('a fresh continuation keeps every section and puts the answer after previous', () => {
    const p = fsm.composePrompt(
      input({
        request: 'Add OAuth login.',
        context: ctx({ vars: { cwd: '/repo', branch: 'b' }, artifacts: [artifact('2-implement.md', 2, 'Implement')] }),
        previous: { stepName: 'Implement', messageArtifact: '2-implement.md' },
        answer: answered(),
        resumed: false,
      }),
    );
    assert.deepEqual(kinds(p), ['project', 'request', 'task', 'previous', 'answer', 'variables', 'artifacts', 'protocol']);
    assert.deepEqual(p.sections[4], { kind: 'answer', ...answered() });
  });

  test('a fresh continuation without a previous step puts the answer after the task', () => {
    assert.deepEqual(kinds(fsm.composePrompt(input({ answer: answered() }))), ['project', 'task', 'answer', 'protocol']);
  });

  test('a resumed continuation carries only the answer and the protocol', () => {
    const p = fsm.composePrompt(
      input({
        request: 'Add OAuth login.',
        context: ctx({ vars: { cwd: '/repo', branch: 'b' }, artifacts: [artifact('2-implement.md', 2, 'Implement')] }),
        previous: { stepName: 'Implement', messageArtifact: '2-implement.md' },
        answer: answered(),
        resumed: true,
      }),
    );
    assert.deepEqual(p.sections, [
      { kind: 'answer', ...answered() },
      { kind: 'protocol', protocol: protocol() },
    ]);
  });

  test('resumed without an answer is an ordinary prompt', () => {
    assert.deepEqual(kinds(fsm.composePrompt(input({ resumed: true }))), ['project', 'task', 'protocol']);
  });

  test('the answer section is a snapshot of the request', () => {
    const a = answered();
    const p = fsm.composePrompt(input({ answer: a }));
    a.request.options.push('later');
    const s = p.sections.find((x) => x.kind === 'answer');
    assert.deepEqual(s?.kind === 'answer' && s.request.options, ['works', 'broken']);
  });

  test('the prompt is a snapshot: later changes to the context do not leak in', () => {
    const c = ctx({ vars: { cwd: '/repo', a: '1' }, artifacts: [artifact('x.md', 0, 'Plan')] });
    const p = fsm.composePrompt(input({ context: c }));
    c.vars.a = '2';
    c.artifacts.push(artifact('y.md', 1, 'Build'));
    assert.deepEqual(p.sections.find((s) => s.kind === 'variables'), { kind: 'variables', vars: { a: '1' } });
    const arts = p.sections.find((s) => s.kind === 'artifacts');
    assert.equal(arts?.kind === 'artifacts' && arts.items.length, 1);
  });
});

describe('renderPrompt', () => {
  const full = (protocolValue = protocol(['approved', 'changes'])) =>
    fsm.renderPrompt(
      fsm.composePrompt(
        input({
          project: { text: 'Monorepo. Use pnpm.', cwd: '/repo/.worktrees/feat' },
          request: 'Add OAuth login.',
          context: ctx({
            vars: { cwd: '/repo/.worktrees/feat', branch: 'feat/oauth', notes: 'line one\nline two' },
            artifacts: [artifact('0-plan.md', 0, 'Plan', 812), artifact('design.md', 0, 'Plan', 2048), artifact('1-build.md', 1, 'Build')],
          }),
          protocol: protocolValue,
          previous: { stepName: 'Build', outcome: 'done', messageArtifact: '1-build.md' },
        }),
      ),
    );

  test('one heading per section, in order', () => {
    const text = full();
    assert.deepEqual(headings(text), ['# Project context', '# Request', '# Task', '# Previous step', '# Variables', '# Artifacts', '# How to finish']);
    assert.ok(text.endsWith('\n'));
  });

  test('minimal prompt renders project, task and how-to-finish only', () => {
    const text = fsm.renderPrompt(fsm.composePrompt(input()));
    assert.ok(text.startsWith('# Project context\n\nMonorepo. Use pnpm.\n\nWorking directory: /repo\n\n# Task\n\nDo a.\n\n# How to finish\n'));
    assert.deepEqual(headings(text), ['# Project context', '# Task', '# How to finish']);
  });

  test('blank project text and blank dispatch', () => {
    const text = fsm.renderPrompt(fsm.composePrompt(input({ project: { text: '  ', cwd: '/repo' }, step: step('a', { dispatch: ' ' }) })));
    assert.ok(text.startsWith('# Project context\n\nWorking directory: /repo\n\n# Task\n\n(no instructions given)\n'));
  });

  test('project context shows the directory the step runs in', () => {
    assert.match(section(full(), 'Project context'), /Working directory: \/repo\/\.worktrees\/feat/);
  });

  test('the previous section names the message artifact and its path', () => {
    const prev = section(full(), 'Previous step');
    assert.match(prev, /Step: Build\n/);
    assert.match(prev, /Outcome: done\n/);
    assert.ok(prev.includes(`artifact 1-build.md at ${DIR}/1-build.md`), prev);
  });

  test('the previous section without an outcome says so', () => {
    const text = fsm.renderPrompt(fsm.composePrompt(input({ previous: { stepName: 'Setup', messageArtifact: '0-setup.md' } })));
    assert.match(section(text, 'Previous step'), /Outcome: \(none\)/);
  });

  test('variables are listed one per line; multi-line values stay on one line', () => {
    const vars = section(full(), 'Variables');
    assert.match(vars, /\nbranch: feat\/oauth\n/);
    assert.match(vars, /\nnotes: "line one\\nline two"/);
    assert.ok(!vars.includes('cwd:'));
  });

  test('variables say they come from the run start or from earlier steps', () => {
    assert.match(section(full(), 'Variables'), /^# Variables\n\nRun variables and values set by earlier steps:\n/);
  });

  test('artifacts are listed with path, producer and size', () => {
    const arts = section(full(), 'Artifacts');
    assert.ok(arts.includes(DIR));
    assert.ok(arts.includes(`- ${DIR}/0-plan.md (from step 0 "Plan", 812 bytes)`), arts);
    assert.ok(arts.includes(`- ${DIR}/design.md (from step 0 "Plan", 2048 bytes)`), arts);
    assert.ok(arts.includes(`- ${DIR}/1-build.md (from step 1 "Build", 10 bytes)`), arts);
  });

  test('protocol: required outcomes are listed and called required', () => {
    const finish = section(full(), 'How to finish');
    assert.match(finish, /OUTCOME \(required\)/);
    assert.match(finish, /exactly one of: `approved`, `changes`/);
    assert.match(finish, /Example: OUTCOME: approved/);
    assert.ok(!finish.includes('OUTCOME (optional)'));
  });

  test('protocol: a single outcome is offered as optional', () => {
    const finish = section(full(protocol(['approved'])), 'How to finish');
    assert.match(finish, /OUTCOME \(optional\): `approved`/);
    assert.ok(!finish.includes('required'));
  });

  test('protocol: no outcomes means no OUTCOME line is asked for', () => {
    const finish = section(full(protocol([])), 'How to finish');
    assert.ok(!finish.includes('- OUTCOME'));
    assert.ok(!/OUTCOME \((required|optional)\)/.test(finish));
  });

  test('protocol: a step is told what it owes for the processes it starts, whether or not it may ask', () => {
    for (const p of [protocol(['approved']), { ...protocol([]), ask: false as const }]) {
      const finish = section(full(p), 'How to finish');
      assert.match(finish, /Before you finish, wait for it or stop it/);
      assert.match(finish, /hand it over: .*process group of its own, without file descriptor 3, WF_ATTEMPT and WF_STEP_DIR/);
      assert.ok(finish.includes(HAND_OVER));
    }
  });

  test('protocol: placement, VARS, the cwd key and the artifacts directory are explained', () => {
    const finish = section(full(), 'How to finish');
    assert.match(finish, /very end of the message, each on its own line/);
    assert.match(finish, /not inside a code block/);
    assert.match(finish, /VARS \(optional\): .*JSON object on one line whose values are all strings/);
    assert.match(finish, /Example: VARS: \{"key": "value"\}/);
    assert.match(finish, /single VARS line; if you write several, only the last one counts/);
    assert.match(finish, /reserved VARS key `cwd` sets the directory every later step runs in/);
    assert.match(finish, /absolute path, or one relative to your working directory/);
    assert.match(finish, /Example: VARS: \{"cwd": "\/absolute\/path\/to\/worktree", "key": "value"\}/);
    assert.ok(!/^\W*CWD:/m.test(finish), 'no CWD line any more');
    assert.ok(finish.includes(`Artifacts directory: ${DIR}`));
    assert.match(finish, /every file in it is passed on to the steps after you/);
  });

  test('protocol: ASK is explained, with the inbox, both forms and the shape of the message', () => {
    const finish = section(full(), 'How to finish');
    assert.ok(
      finish.includes(
        '- ASK (optional): when you cannot finish without something from the user, such as a test on a ' +
          'device, a decision or a review, end with ASK instead of OUTCOME. The run waits until the user ' +
          'answers in the inbox; then you continue in this same session with the answer and finish as usual, ' +
          'or ask again. Describe what to check in your message above these lines. Write `ASK: <one-line question>` ' +
          'for a free-text answer, or `ASK: {"title": "<question>", "options": ["works", "broken"]}` to offer choices. ' +
          "Never ask through your harness's own question tool: nobody is watching the terminal.",
      ),
      finish,
    );
    assert.ok(finish.indexOf('- ASK') > finish.indexOf('reserved VARS key'), 'ASK comes after the VARS lines');
    for (const rule of [
      'The person who answers has ADHD and reads your message in the inbox.',
      '- First line: the one thing to do, as a command, a path or a concrete action. No preamble.',
      '- Steps: a numbered list, one bounded action per step, at most five.',
      '- Say exactly what to report back: the options you offered, or the one fact you need.',
      '- A time estimate in concrete units, such as "about 10 minutes".',
      '- One line on what already works, one on what is unverified. Nothing unrelated to the question: no recap, no closer.',
    ]) {
      assert.ok(finish.includes(rule), rule);
    }
    assert.ok(finish.indexOf('The person who answers has ADHD') > finish.indexOf('- ASK'), 'the shape follows the ASK bullet');
  });

  test('protocol: a step that may not ask is told nothing about asking', () => {
    const finish = section(full({ ...protocol(['approved', 'changes']), ask: false }), 'How to finish');
    assert.match(finish, /Artifacts directory: /);
    assert.match(finish, /When you are done, end your final message with the reporting lines below/);
    assert.match(finish, /OUTCOME \(required\)/);
    assert.match(finish, /VARS \(optional\)/);
    assert.match(finish, /reserved VARS key `cwd`/);
    for (const word of ['ASK', 'inbox', 'ADHD', 'question tool']) assert.ok(!finish.includes(word), word);
  });

  test('protocol: a stored protocol without an ask key (an old record) still explains ASK', () => {
    const finish = section(full(protocol(['approved'])), 'How to finish');
    assert.ok(finish.includes('- ASK (optional)'));
    assert.ok(finish.includes('The person who answers has ADHD'));
  });

  test('the rendered prompt contains no reporting lines of its own', () => {
    assert.deepEqual(fsm.parseReport(full(), protocol(['approved', 'changes'])), { vars: {} });
  });

  test('a resumed continuation renders the answer and how to finish only', () => {
    const text = fsm.renderPrompt(fsm.composePrompt(input({ answer: answered(), resumed: true })));
    assert.deepEqual(headings(text), ['# Answer', '# How to finish']);
    assert.ok(text.startsWith('# Answer\n'));
    assert.deepEqual(fsm.parseReport(text, protocol()), { vars: {} });
  });

  test('a fresh continuation renders the answer after the previous step', () => {
    const text = fsm.renderPrompt(
      fsm.composePrompt(input({ previous: { stepName: 'Implement', messageArtifact: '2-implement.md' }, answer: answered() })),
    );
    assert.deepEqual(headings(text), ['# Project context', '# Task', '# Previous step', '# Answer', '# How to finish']);
  });

  test('the answer names the asking step, its message, the question, the options, the choice and the text', () => {
    const ans = section(fsm.renderPrompt(fsm.composePrompt(input({ answer: answered() }))), 'Answer');
    assert.ok(ans.includes('step 2 "Implement"'), ans);
    assert.ok(ans.includes(`artifact 2-implement.md at ${DIR}/2-implement.md`), ans);
    assert.match(ans, /\nQuestion: Does the login work on the device\?\n/);
    assert.match(ans, /\nOptions: `works`, `broken`\n/);
    assert.match(ans, /\nChosen option: broken\n/);
    assert.match(ans, /\nAnswer:\nThe button does nothing\.\n/);
    assert.match(ans, /Continue your task from there and finish as usual, or ask again\./);
  });

  test('a free-text answer has no options or choice; a blank text says so', () => {
    const free = answered(request({ options: [] }), { option: undefined, text: 'Use the staging server.' });
    delete free.answer.option;
    const ans = section(fsm.renderPrompt(fsm.composePrompt(input({ answer: free }))), 'Answer');
    assert.ok(!ans.includes('Options:'), ans);
    assert.ok(!ans.includes('Chosen option:'), ans);
    assert.match(ans, /\nAnswer:\nUse the staging server\.\n/);
    const blank = section(fsm.renderPrompt(fsm.composePrompt(input({ answer: answered(request(), { text: '  ' }) }))), 'Answer');
    assert.match(blank, /\nAnswer: \(no text\)\n/);
  });
});

describe('parseReport', () => {
  const p = protocol(['approved', 'changes']);
  const parse = (output: string | undefined) => fsm.parseReport(output, p);

  test('absent, empty or report-less output', () => {
    assert.deepEqual(parse(undefined), { vars: {} });
    assert.deepEqual(parse(''), { vars: {} });
    assert.deepEqual(parse('All done, nothing to report.'), { vars: {} });
  });

  test('plain lines', () => {
    assert.deepEqual(parse('Done.\nOUTCOME: approved\nVARS: {"branch": "feat/x"}'), { outcome: 'approved', vars: { branch: 'feat/x' } });
  });

  test('the last OUTCOME and the last VARS line win', () => {
    const r = parse('OUTCOME: first\nVARS: {"a": "1"}\nmore text\nOUTCOME:  Second \nVARS: {"b": "2"}\n');
    assert.deepEqual(r, { outcome: 'Second', vars: { b: '2' } });
  });

  test('invalid JSON yields no vars, even when an earlier VARS line was valid', () => {
    assert.deepEqual(parse('VARS: {"a": "1"}\nVARS: {not json}').vars, {});
    assert.deepEqual(parse('VARS: not json at all').vars, {});
    assert.deepEqual(parse('VARS:').vars, {});
  });

  test('VARS must be a JSON object', () => {
    for (const v of ['["a"]', '"x"', 'null', '3']) assert.deepEqual(parse(`VARS: ${v}`).vars, {}, v);
  });

  test('VARS values are coerced to strings; objects and arrays are JSON-stringified', () => {
    const r = parse('VARS: {"n": 42, "f": 1.5, "t": true, "z": null, "o": {"k": [1, "x"]}, "arr": [1, 2], "s": "plain"}');
    assert.deepEqual(r.vars, { n: '42', f: '1.5', t: 'true', z: 'null', o: '{"k":[1,"x"]}', arr: '[1,2]', s: 'plain' });
  });

  test('a VARS key named __proto__ is a variable like any other', () => {
    assert.deepEqual(Object.entries(parse('VARS: {"__proto__": "x", "url": "u"}').vars), [['__proto__', 'x'], ['url', 'u']]);
  });

  test('the reserved cwd key stays in vars as written; applyReport resolves it', () => {
    assert.deepEqual(parse('VARS: {"cwd": "../wt", "branch": "b"}'), { vars: { cwd: '../wt', branch: 'b' } });
  });

  test('a CWD line is not part of the protocol', () => {
    assert.deepEqual(parse('CWD: /repo/wt\nOUTCOME: approved'), { outcome: 'approved', vars: {} });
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
    for (const [line, expected] of cases) assert.equal(parse(`summary\n${line}\n`).outcome, expected, line);
  });

  test('VARS with decoration and surrounding backticks', () => {
    assert.deepEqual(parse('**VARS:** `{"a": "1"}`').vars, { a: '1' });
    assert.deepEqual(parse('  `VARS: {"a": "1"}`').vars, { a: '1' });
    assert.deepEqual(parse('VARS: ``{"a": "x`y"}``').vars, { a: 'x`y' });
  });

  test('CRLF line endings and code fences', () => {
    assert.deepEqual(parse('text\r\n```\r\nOUTCOME: done\r\nVARS: {"a": "1"}\r\n```\r\n'), { outcome: 'done', vars: { a: '1' } });
  });

  test('pretty-printed VARS object starting on the VARS line', () => {
    assert.deepEqual(parse('VARS: {\n  "cwd": "/tmp/wt",\n  "n": 1\n}\nOUTCOME: ok'), { outcome: 'ok', vars: { cwd: '/tmp/wt', n: '1' } });
    assert.deepEqual(parse('VARS: {\n  "a": \n```\n}').vars, {});
  });

  test('keyword must start the line, be upper case and be followed by a colon', () => {
    assert.equal(parse('The OUTCOME: approved').outcome, undefined);
    assert.equal(parse('Outcome: approved').outcome, undefined);
    assert.equal(parse('OUTCOMES: approved').outcome, undefined);
    assert.equal(parse('OUTCOME approved').outcome, undefined);
    assert.deepEqual(parse('Vars: {"a": "1"}').vars, {});
  });

  test('a blank last OUTCOME means no outcome', () => {
    assert.equal(parse('OUTCOME: approved\nOUTCOME:   ').outcome, undefined);
    assert.equal(parse('OUTCOME: ** **').outcome, undefined);
    assert.equal(parse('OUTCOME: .').outcome, undefined);
  });

  test('the outcome keeps its case and is not checked against the protocol', () => {
    assert.equal(parse('OUTCOME: Something Else').outcome, 'Something Else');
  });

  test('ASK: a plain question asks for free text, addressed to the user', () => {
    assert.deepEqual(parse('Check the build.\nASK: Does it start on the device?'), {
      vars: {},
      ask: { title: 'Does it start on the device?', options: [], to: 'user' },
    });
  });

  test('ASK: the JSON form offers options and may name who answers', () => {
    assert.deepEqual(parse('ASK: {"title": "Does it work?", "options": ["works", "broken"]}').ask, {
      title: 'Does it work?',
      options: ['works', 'broken'],
      to: 'user',
    });
    assert.deepEqual(parse('ASK: {"title": " Review? ", "to": " lead "}').ask, { title: 'Review?', options: [], to: 'lead' });
    assert.deepEqual(parse('ASK: {"title": "Review?", "to": "  "}').ask?.to, 'user');
    assert.deepEqual(parse('ASK: {"title": "Review?", "to": 3}').ask?.to, 'user');
  });

  test('ASK: options are trimmed, non-empty strings, de-duplicated ignoring case (first spelling kept)', () => {
    const r = parse('ASK: {"title": "Pick", "options": [" Works ", "works", "", "  ", 3, null, "Broken", "BROKEN", "later"]}');
    assert.deepEqual(r.ask?.options, ['Works', 'Broken', 'later']);
    assert.deepEqual(parse('ASK: {"title": "Pick", "options": "works"}').ask?.options, []);
  });

  test('ASK: invalid JSON, or JSON without a usable title, is taken as a plain title', () => {
    assert.deepEqual(parse('ASK: {not json}').ask, { title: '{not json}', options: [], to: 'user' });
    assert.deepEqual(parse('ASK: {"options": ["a"]}').ask, { title: '{"options": ["a"]}', options: [], to: 'user' });
    assert.deepEqual(parse('ASK: {"title": "  "}').ask, { title: '{"title": "  "}', options: [], to: 'user' });
  });

  test('ASK: the last line wins; a blank last ASK means no ask', () => {
    assert.equal(parse('ASK: first?\ntext\nASK: second?').ask?.title, 'second?');
    assert.equal(parse('ASK: first?\nASK:   ').ask, undefined);
    assert.equal(parse('ASK: ** **').ask, undefined);
    assert.equal(parse('ASK:').ask, undefined);
  });

  test('ASK counts only in the closing block: a line of prose that starts with ASK is not a question', () => {
    // A report about the ASK protocol itself: a bullet starts with the keyword, and the step did not ask.
    const report = [
      'Nothing needs your decision now, so I am not asking anything.',
      '- **Prompt:** each step sees the tools.',
      '- **ASK:** a new optional `"to": "caller"` field.',
      '- **Screens:** the five listed in the request.',
      '',
      'VARS: {"goal": "/tmp/goal.md"}',
    ].join('\n');
    assert.deepEqual(parse(report), { vars: { goal: '/tmp/goal.md' } });
    // Text after the line takes it out of the closing block; blank lines, fences and other
    // reporting lines do not.
    assert.equal(parse('ASK: Ready?\nI will wait here.').ask, undefined);
    assert.equal(parse('Check it.\n\nASK: Ready?\n\nVARS: {"a": "1"}\n').ask?.title, 'Ready?');
    assert.equal(parse('Check it.\n```\nASK: Ready?\n```\n').ask?.title, 'Ready?');
    assert.equal(parse('Check it.\nASK: Ready?\nVARS: {\n  "a": "1"\n}\nOUTCOME: ok').ask?.title, 'Ready?');
    // OUTCOME and VARS keep the old rule: the last one in the message counts.
    assert.equal(parse('OUTCOME: done\nThanks.').outcome, 'done');
  });

  test('ASK: decoration, bullets and backticks', () => {
    assert.equal(parse('- ASK: Ready?').ask?.title, 'Ready?');
    assert.equal(parse('**ASK:** Ready?').ask?.title, 'Ready?');
    assert.equal(parse('`ASK: Ready?`').ask?.title, 'Ready?');
    assert.deepEqual(parse('ASK: `{"title": "Ready?", "options": ["yes", "no"]}`').ask, { title: 'Ready?', options: ['yes', 'no'], to: 'user' });
    assert.equal(parse('Ask: Ready?').ask, undefined);
    assert.equal(parse('Please ASK: Ready?').ask, undefined);
  });

  test('ASK next to OUTCOME and VARS keeps all of them in the report', () => {
    assert.deepEqual(parse('OUTCOME: approved\nVARS: {"a": "1"}\nASK: Ship it?'), {
      outcome: 'approved',
      vars: { a: '1' },
      ask: { title: 'Ship it?', options: [], to: 'user' },
    });
  });

  test('a step that may not ask: the ASK line is ignored, OUTCOME and VARS are kept', () => {
    assert.deepEqual(fsm.parseReport('OUTCOME: done\nVARS: {"a":"1"}\nASK: Does it work?', { ...protocol(['done']), ask: false }), {
      outcome: 'done',
      vars: { a: '1' },
    });
    assert.deepEqual(fsm.parseReport('ASK: Does it work?', { ...protocol([]), ask: false as const }), { vars: {} });
  });

  test('long decoration-only lines parse quickly', () => {
    const started = Date.now();
    parse(`${'-*_'.repeat(20_000)}x\n${'*'.repeat(50_000)}`);
    assert.ok(Date.now() - started < 500);
  });
});

describe('applyReport', () => {
  const base = ctx({ vars: { cwd: '/repo', a: '1', b: '2' }, artifacts: [artifact('0-plan.md', 0, 'Plan')] });
  const apply = (report: Report, stepCwd = '/repo') => fsm.applyReport(base, report, stepCwd);
  const cwdOf = (cwd: string, stepCwd?: string) => apply({ vars: { cwd } }, stepCwd).vars.cwd;

  test('merges vars, report wins, and keeps everything else', () => {
    assert.deepEqual(apply({ vars: { b: 'two', c: '3' } }), { ...base, vars: { cwd: '/repo', a: '1', b: 'two', c: '3' } });
  });

  test('does not mutate the input context', () => {
    const before = structuredClone(base);
    apply({ vars: { a: 'x', cwd: '/elsewhere' } });
    assert.deepEqual(base, before);
  });

  test('never touches artifacts', () => {
    assert.deepEqual(apply({ vars: { x: '1', cwd: '/wt' } }).artifacts, base.artifacts);
  });

  test('an absolute cwd replaces the old one, normalized', () => {
    assert.equal(cwdOf('/repo/.worktrees/feat'), '/repo/.worktrees/feat');
    assert.equal(cwdOf('/repo/x/../wt/'), '/repo/wt');
    assert.equal(cwdOf('  /trimmed  '), '/trimmed');
    assert.equal(cwdOf('/'), '/');
  });

  test('a relative cwd resolves against the step cwd and ends up absolute', () => {
    assert.equal(cwdOf('wt', '/work/main'), '/work/main/wt');
    assert.equal(cwdOf('../wt', '/work/main'), '/work/wt');
    assert.equal(cwdOf('.', '/work/main'), '/work/main');
  });

  test('~ expands to the home directory', () => {
    assert.equal(cwdOf('~'), homedir());
    assert.equal(cwdOf('~/src/app'), join(homedir(), 'src/app'));
  });

  test('a report without cwd keeps the old one; a blank cwd is ignored', () => {
    assert.equal(apply({ vars: {} }, '/elsewhere').vars.cwd, '/repo');
    assert.equal(cwdOf('', '/elsewhere'), '/repo');
    assert.equal(cwdOf('   ', '/elsewhere'), '/repo');
    assert.deepEqual(fsm.applyReport(ctx({ vars: {} }), { vars: { cwd: ' ', x: '1' } }, '/repo').vars, { x: '1' });
  });
});

describe('transition', () => {
  const ok = (outcome?: string) => ({ exitCode: 0, report: { outcome, vars: {} } });
  const exit = (code: number, outcome?: string) => ({ exitCode: code, report: { outcome, vars: {} } });
  const to = (stepId: string, edgeId: string) => ({ kind: 'next', targets: [{ stepId, edgeId }] });

  test('rule 1: non-zero exit takes the error edge', () => {
    const w = wf([['a', 'b', out('approved')], ['a', 'c', error]]);
    assert.deepEqual(fsm.transition(w, 'a', exit(1, 'approved')), to('c', 'e1'));
  });

  test('rule 1: a single error edge on exit 1 is taken', () => {
    assert.deepEqual(fsm.transition(wf([['a', 'b', error]]), 'a', exit(1)), to('b', 'e0'));
  });

  test('rule 1: non-zero exit without an error edge fails', () => {
    assert.deepEqual(fsm.transition(wf([['a', 'b', always]]), 'a', exit(137)), { kind: 'fail', reason: 'step exited 137' });
    assert.deepEqual(fsm.transition(wf([['a', 'b', fallback]]), 'a', exit(1)), { kind: 'fail', reason: 'step exited 1' });
    assert.deepEqual(fsm.transition(wf([]), 'a', exit(2)), { kind: 'fail', reason: 'step exited 2' });
  });

  test('rule 2: no outgoing edges is done', () => {
    assert.deepEqual(fsm.transition(wf([['b', 'c', always]]), 'a', ok('whatever')), { kind: 'done' });
  });

  test('rule 2: an error-only step that exits 0 is done', () => {
    assert.deepEqual(fsm.transition(wf([['a', 'b', error]]), 'a', ok()), { kind: 'done' });
    assert.deepEqual(fsm.transition(wf([['a', 'b', error]]), 'a', ok('error')), { kind: 'done' });
  });

  test('rule 3: a single edge is taken whatever its rule or the outcome', () => {
    assert.deepEqual(fsm.transition(wf([['a', 'b', always]]), 'a', ok()), to('b', 'e0'));
    assert.deepEqual(fsm.transition(wf([['a', 'b', out('approved')]]), 'a', ok('rejected')), to('b', 'e0'));
    assert.deepEqual(fsm.transition(wf([['a', 'b', out('approved')]]), 'a', ok()), to('b', 'e0'));
    assert.deepEqual(fsm.transition(wf([['a', 'b', fallback]]), 'a', ok('x')), to('b', 'e0'));
  });

  test('rule 3: the error edge does not count as the single edge', () => {
    const w = wf([['a', 'c', error], ['a', 'b', always]]);
    assert.deepEqual(fsm.transition(w, 'a', ok()), to('b', 'e1'));
  });

  test('rule 4: outcome matches a label trimmed and case-insensitively', () => {
    const w = wf([['a', 'b', out('approved')], ['a', 'c', out(' Changes ')], ['a', 'd', fallback]]);
    assert.deepEqual(fsm.transition(w, 'a', ok('APPROVED')), to('b', 'e0'));
    assert.deepEqual(fsm.transition(w, 'a', ok('  changes ')), to('c', 'e1'));
  });

  test('rule 4: a reported outcome cannot select the error edge on success', () => {
    const w = wf([['a', 'b', out('approved')], ['a', 'c', error], ['a', 'd', fallback]]);
    assert.deepEqual(fsm.transition(w, 'a', ok('error')), to('d', 'e2'));
  });

  test('rule 5: the fallback catches unmatched and missing outcomes', () => {
    const w = wf([['a', 'b', out('approved')], ['a', 'c', fallback]]);
    assert.deepEqual(fsm.transition(w, 'a', ok('meh')), to('c', 'e1'));
    assert.deepEqual(fsm.transition(w, 'a', ok()), to('c', 'e1'));
  });

  test('rule 6: no match and no fallback fails', () => {
    const w = wf([['a', 'b', out('approved')], ['a', 'c', out('changes')]]);
    assert.deepEqual(fsm.transition(w, 'a', ok('maybe')), { kind: 'fail', reason: 'no edge for outcome maybe' });
    assert.deepEqual(fsm.transition(w, 'a', ok()), { kind: 'fail', reason: 'no edge for outcome (none)' });
    assert.deepEqual(fsm.transition(w, 'a', ok('  ')), { kind: 'fail', reason: 'no edge for outcome (none)' });
  });

  test('a split takes every outgoing edge at once, in edge order', () => {
    const w = { ...wf([['a', 'b', always], ['a', 'c', always], ['a', 'd', always]]) };
    w.steps = w.steps.map((s) => (s.id === 'a' ? { ...s, kind: 'split' as const, model: '', dispatch: '' } : s));
    assert.deepEqual(fsm.transition(w, 'a', ok()), {
      kind: 'next',
      targets: [
        { stepId: 'b', edgeId: 'e0' },
        { stepId: 'c', edgeId: 'e1' },
        { stepId: 'd', edgeId: 'e2' },
      ],
    });
  });

  test('a join takes its one always edge, with one target', () => {
    const w = wf([['b', 'a', always], ['c', 'a', always], ['a', 'd', always]]);
    w.steps = w.steps.map((s) => (s.id === 'a' ? { ...s, kind: 'join' as const, model: '', dispatch: '' } : s));
    assert.deepEqual(fsm.transition(w, 'a', ok()), to('d', 'e2'));
  });

  test('rule order: the error edge beats a matching outcome when the exit is non-zero', () => {
    const w = wf([['a', 'b', out('approved')], ['a', 'c', error]]);
    assert.deepEqual(fsm.transition(w, 'a', exit(3, 'approved')), to('c', 'e1'));
  });
});

describe('tools and calls', () => {
  const parse = (output: string, p: Protocol = protocol(['approved', 'changes'])) => fsm.parseReport(output, p);

  const tool: ToolView = {
    name: 'run app',
    description: 'Starts the app and holds while you test it.',
    inputs: [
      { name: 'platform', type: 'enum', default: 'ios', options: ['ios', 'android'], description: 'where to run it' },
      { name: 'port', type: 'string', default: '' },
    ],
    outputs: [{ name: 'url', description: 'where the app listens' }],
  };
  const open: OpenCallView = {
    id: 'c1',
    tool: 'run app',
    input: { platform: 'ios' },
    requestId: 'q9',
    question: { title: 'Stop the app?', options: ['stop'] },
    outputs: { url: 'http://localhost:9999' },
    messageArtifact: '0-run.md',
  };
  const ready: CallResult = {
    state: 'ready',
    requestId: 'q9',
    question: { title: 'Stop the app?', options: ['stop'] },
    outputs: { url: 'http://localhost:9999' },
    messageArtifact: '1-run-app.result.md',
    at: now,
  };
  const result = (r: CallResult, how: 'called' | 'answered' = 'called'): NonNullable<PromptInput['result']> => ({
    call: { id: 'c1', tool: 'run app' },
    result: r,
    how,
    askedAt: { stepIndex: 1, stepName: 'Build', messageArtifact: '1-build.md' },
  });

  test('CALL is read with its input, values as text; OUTCOME stays next to it', () => {
    assert.deepEqual(parse('Starting.\nOUTCOME: approved\nCALL: {"tool": " run app ", "input": {"port": 8080, "flags": {"a": 1}}}'), {
      outcome: 'approved',
      vars: {},
      call: { ok: true, tool: 'run app', input: { port: '8080', flags: '{"a":1}' } },
    });
    assert.deepEqual(parse('CALL: {"tool": "echo"}').call, { ok: true, tool: 'echo', input: {} });
  });

  test('a CALL input named __proto__ is an input like any other', () => {
    const call = parse('CALL: {"tool": "paint", "input": {"__proto__": "blue", "size": "1"}}').call;
    assert.equal(call?.ok, true);
    assert.deepEqual(Object.entries((call as { input: Record<string, string> }).input), [['__proto__', 'blue'], ['size', '1']]);
  });

  test('a CALL line that cannot be read is kept as not ok with its reason', () => {
    assert.deepEqual(parse('CALL: {not json}').call?.ok, false);
    assert.match((parse('CALL: echo').call as { problem: string }).problem, /not a one-line JSON object/);
    assert.match((parse('CALL: {"tool": "  "}').call as { problem: string }).problem, /names no tool/);
    assert.deepEqual(parse('CALL: {"tool": "echo", "input": ["a"]}').call, { ok: false, tool: 'echo', problem: 'the CALL line\'s "input" must be a JSON object' });
  });

  test('ANSWER is read with its request, option and text; a blank option is none and absent text is empty', () => {
    assert.deepEqual(parse('ANSWER: {"call": "c1", "request": " q9 ", "option": "stop", "text": "done testing"}').answer, {
      ok: true,
      call: 'c1',
      request: 'q9',
      option: 'stop',
      text: 'done testing',
    });
    assert.deepEqual(parse('ANSWER: {"call": "c1", "request": "q9", "option": " "}').answer, { ok: true, call: 'c1', request: 'q9', text: '' });
    assert.deepEqual(parse('ANSWER: {"call": "c1", "request": "q9", "option": 3}').answer?.ok, false);
    assert.match((parse('ANSWER: {"option": "stop"}').answer as { problem: string }).problem, /names no call/);
  });

  test('an ANSWER that names no request is not ok: it says to name the request id of the question', () => {
    for (const line of ['ANSWER: {"call": "c1", "option": "stop"}', 'ANSWER: {"call": "c1", "request": "  ", "option": "stop"}', 'ANSWER: {"call": "c1", "request": 9}']) {
      const answer = parse(line).answer;
      assert.deepEqual([answer?.ok, answer?.call], [false, 'c1'], line);
      assert.match((answer as { problem: string }).problem, /names no request: "request" must be the request id of the question you answer/, line);
    }
  });

  test('CALL and ANSWER count only in the closing block', () => {
    assert.deepEqual(parse('CALL: {"tool": "echo"}\nThen I wait.'), { vars: {} });
    assert.deepEqual(parse('- ANSWER: {"call": "c1"} is how to answer.\nMore prose.'), { vars: {} });
    assert.equal(parse('Done.\n\nCALL: {"tool": "echo"}\n\nVARS: {"a": "1"}\n').call?.ok, true);
  });

  test('of ASK, CALL and ANSWER the last one wins and the others are dropped', () => {
    const r = parse('ASK: Ready?\nCALL: {"tool": "echo"}');
    assert.equal(r.ask, undefined);
    assert.equal(r.call?.ok, true);
    const r2 = parse('CALL: {"tool": "echo"}\nANSWER: {"call": "c1", "request": "q9", "text": "go"}\nASK: Ready?');
    assert.deepEqual([r2.call, r2.answer, r2.ask?.title], [undefined, undefined, 'Ready?']);
    const r3 = parse('ASK: Ready?\nANSWER: {"call": "c1", "request": "q9", "text": "go"}');
    assert.deepEqual([r3.ask, r3.answer?.ok], [undefined, true]);
  });

  test('a blank ASK, CALL or ANSWER line is absent: it neither suspends nor drops the line before it', () => {
    assert.equal(parse('ASK: Should I go on?\nCALL:').ask?.title, 'Should I go on?');
    assert.equal(parse('ASK: Should I go on?\nANSWER:').ask?.title, 'Should I go on?');
    assert.deepEqual(parse('CALL: {"tool": "echo", "input": {}}\nASK:').call, { ok: true, tool: 'echo', input: {} });
    assert.deepEqual(parse('ASK: Ready?\nASK:'), { vars: {} }, 'a repeated line: the last one counts, and blank is absent');
    assert.deepEqual(parse('CALL:\nANSWER: **'), { vars: {} });
  });

  test('a step that may not ask still calls and answers; its ASK line never wins', () => {
    const p: Protocol = { ...protocol([]), ask: false as const };
    assert.equal(parse('CALL: {"tool": "echo"}', p).call?.ok, true);
    assert.equal(parse('ANSWER: {"call": "c1", "request": "q9", "text": "go"}', p).answer?.ok, true);
    const r = parse('CALL: {"tool": "echo"}\nASK: Ready?', p);
    assert.deepEqual([r.call?.ok, r.ask], [true, undefined]);
  });

  test('composePrompt: tools, open calls and caller sit after the continuation and before the variables', () => {
    const p = fsm.composePrompt(
      input({
        context: ctx({ vars: { cwd: '/repo', a: '1' } }),
        result: result({ state: 'done', outputs: {}, at: now }),
        tools: [tool],
        calls: [open],
        caller: true,
      }),
    );
    assert.deepEqual(kinds(p), ['project', 'task', 'result', 'tools', 'calls', 'askCaller', 'variables', 'protocol']);
    assert.deepEqual(kinds(fsm.composePrompt(input({ tools: [], calls: [] }))), ['project', 'task', 'protocol']);
  });

  test('a resumed continuation gets the result or answer, the tools when given, the open calls and how to finish only', () => {
    assert.deepEqual(kinds(fsm.composePrompt(input({ result: result(ready), resumed: true, calls: [open], caller: true }))), ['result', 'calls', 'protocol']);
    assert.deepEqual(kinds(fsm.composePrompt(input({ result: result(ready), resumed: true, tools: [tool], calls: [open], caller: true }))), ['result', 'tools', 'calls', 'protocol']);
    assert.deepEqual(kinds(fsm.composePrompt(input({ answer: answered(), resumed: true, tools: [tool], calls: [open] }))), ['answer', 'tools', 'calls', 'protocol']);
    assert.deepEqual(kinds(fsm.composePrompt(input({ result: result(ready), resumed: true }))), ['result', 'protocol']);
  });

  test('# Tools lists each tool with its inputs (type, options, default, description), outputs and how to call', () => {
    const text = section(fsm.renderPrompt(fsm.composePrompt(input({ tools: [tool, { name: 'echo', description: '', inputs: [], outputs: [] }] }))), 'Tools');
    assert.match(text, /^## run app\nStarts the app and holds while you test it\.\n/m);
    assert.match(text, /^- platform \(enum: ios, android, default ios\): where to run it$/m);
    assert.match(text, /^- port \(string, default empty\)$/m);
    assert.match(text, /^Returns: url: where the app listens$/m);
    assert.match(text, /^## echo\n\(no description\)\n\nInputs you may set: none\.\nReturns: nothing$/m);
    assert.match(text, /^CALL: \{"tool": "<name>", "input": \{"<input>": "<value>"\}\}$/m);
    assert.match(text, /- failed: the tool failed, or the call was refused/);
    assert.match(text, /- ready: the tool holds and asks you a question/);
  });

  test('# Tools promises only that the step continues with the result, not the same session', () => {
    const text = section(fsm.renderPrompt(fsm.composePrompt(input({ tools: [tool] }))), 'Tools');
    assert.match(text, /your step continues with the result when the tool ends or holds\./);
    assert.doesNotMatch(text, /same session/);
  });

  test("# Tools names the directory a tool's run starts in: the project's, not the step's own", () => {
    const prompt = fsm.composePrompt(input({ project: { text: '', cwd: '/repo/.worktrees/feature' }, tools: [tool], toolsCwd: '/repo' }));
    assert.deepEqual(prompt.sections.find((s) => s.kind === 'tools'), { kind: 'tools', tools: [tool], cwd: '/repo' });
    const text = section(fsm.renderPrompt(prompt), 'Tools');
    assert.match(text, /A tool's run starts in \/repo, the project's directory, whatever directory you work in\./);
    assert.doesNotMatch(text, /\.worktrees/);
    assert.doesNotMatch(section(fsm.renderPrompt(fsm.composePrompt(input({ tools: [tool] }))), 'Tools'), /starts in/, 'a prompt stored without the directory says nothing about it');
  });

  test('# Open calls names each call, its question, options, outputs and message, and how to answer', () => {
    const text = section(fsm.renderPrompt(fsm.composePrompt(input({ calls: [open] }))), 'Open calls');
    assert.ok(
      text.includes(
        `- Call c1, tool "run app", input {"platform":"ios"}. Request q9 asks: Stop the app?. Options: \`stop\`. Outputs: url=http://localhost:9999. Message: artifact 0-run.md at ${join(DIR, '0-run.md')}.`,
      ),
      text,
    );
    assert.match(text, /^ANSWER: \{"call": "<call id>", "request": "<request id>", "option": "<one of the options>", "text": "<optional text>"\}$/m);
  });

  test('# Call result for each state', () => {
    const render = (r: CallResult, how: 'called' | 'answered' = 'called') =>
      section(fsm.renderPrompt(fsm.composePrompt(input({ result: result(r, how) }))), 'Call result');
    const done = render({ state: 'done', outputs: { reply: 'hi back' }, messageArtifact: '1-echo.result.md', at: now });
    assert.match(done, /You continue step 1 "Build", which called tool "run app" \(call c1\)\./);
    assert.match(done, /^State: done$/m);
    assert.match(done, /^Outputs: reply=hi back$/m);
    assert.match(done, /^Message: artifact 1-echo\.result\.md at .*\(the tool's final message\)$/m);
    const failed = render({ state: 'failed', error: 'no tool is called "nope"', outputs: {}, at: now });
    assert.match(failed, /^State: failed$/m);
    assert.match(failed, /^Outputs: none$/m);
    assert.match(failed, /^Reason: no tool is called "nope"$/m);
    const held = render(ready, 'answered');
    assert.match(held, /which answered call c1 of tool "run app"\./);
    assert.match(held, /^Request: q9\nQuestion: Stop the app\?$/m);
    assert.match(held, /answer it with ANSWER, naming call c1 and request q9/);
    assert.match(held, /^Options: `stop`$/m);
    assert.match(held, /The call stays open/);
    const grouped = render({ ...ready, question: { title: 'Choose settings', options: [], questions: [{ title: 'Platform?', options: ['iOS', 'Android'] }, { title: 'Build?', options: [] }] } });
    assert.match(grouped, /^Question: Choose settings\nQuestions, answer each one in the text: 1\. Platform\? \(`iOS`, `Android`\) 2\. Build\?$/m);
  });

  const mayAsk = protocol(['yes', 'no']);
  const mayNotAsk: Protocol = { ...mayAsk, ask: false };
  const resultPrompt = (p: Protocol, resumed: boolean) =>
    fsm.renderPrompt(fsm.composePrompt(input({ result: result({ state: 'done', outputs: {}, at: now }), resumed, tools: [tool], protocol: p })));

  test('# Call result of a step that may not ask says to finish as usual, and no line of its prompt mentions asking', () => {
    for (const resumed of [true, false]) {
      const text = resultPrompt(mayNotAsk, resumed);
      assert.match(section(text, 'Call result'), /\nContinue your task from there and finish as usual\.\s*$/, `resumed=${resumed}`);
      assert.deepEqual(text.split('\n').filter((line) => /ask again|\bASK\b/.test(line)), [], `resumed=${resumed}`);
    }
  });

  test('a step that may ask is still told how to ASK after a call result', () => {
    for (const resumed of [true, false]) {
      assert.match(section(resultPrompt(mayAsk, resumed), 'How to finish'), /^- ASK \(optional\)/m, `resumed=${resumed}`);
    }
  });

  test('# Your caller says how to ask the calling step', () => {
    const text = section(fsm.renderPrompt(fsm.composePrompt(input({ caller: true }))), 'Your caller');
    assert.match(text, /"to": "caller"/);
    assert.match(text, /A plain ASK goes to the person's inbox\./);
  });
});

describe('messageBody', () => {
  test('drops the closing block the parser reads, fenced or not, and keeps an example followed by prose', () => {
    const cases: [string, string][] = [
      ['echoed hi\nVARS: {"reply": "hi back"}', 'echoed hi'],
      ['echoed hi\n```\nVARS: {"reply": "hi back"}\n```', 'echoed hi'],
      ['Example:\n```\nVARS: {"a": "1"}\n```\nThat is all.', 'Example:\n```\nVARS: {"a": "1"}\n```\nThat is all.'],
      ['Run:\n```bash\nmake\n```\nOUTCOME: done', 'Run:\n```bash\nmake\n```'],
      ['Done.\nVARS: {\n  "a": "1"\n}\nOUTCOME: ok', 'Done.'],
      ['Deployment failed', 'Deployment failed'],
    ];
    for (const [message, body] of cases) assert.equal(messageBody(message), body, message);
  });

  test('keeps the closing fence of a code block whose opening line has an info string of any shape, or a nested or mixed fence', () => {
    const kept = [
      'The fix:\n\n```c++\nint x = 1;\n```',
      'Changed lines:\n```12:15:src/a.ts\nconst x = 1;\n```',
      'Code:\n```ts title="a.ts"\nconst x = 1;\n```',
      'Doc:\n````md\n```sh\nls\n```\n````',
      'Example:\n```text\n~~~\ny\n```',
      '```\nprose\n~~~\n```',
      '```\nprose\n\n~~~\n```',
    ];
    for (const body of kept) {
      assert.equal(messageBody(body), body, body);
      assert.equal(messageBody(`${body}\nOUTCOME: done\nVARS: {"a": "1"}`), body, `${body} + footer`);
    }
  });

  test('drops reporting lines written inside a code block that ends the message, and keeps the block closed', () => {
    assert.equal(messageBody('Summary:\n```text\nbuilt ok\nOUTCOME: done\nVARS: {"a": "1"}\n```'), 'Summary:\n```text\nbuilt ok\n```');
    assert.equal(messageBody('Summary:\n```text\nbuilt ok\nVARS: {\n  "a": "1"\n}\n```'), 'Summary:\n```text\nbuilt ok\n```');
  });
});
