// Fsm: pure domain rules over a workflow, a run context and a step's output. No I/O.

import { homedir } from 'node:os';
import path from 'node:path';
import { REPORT_LINE } from '../shared/decisionBrief';
import { RESERVED_VARS } from '../shared/types';
import type { AnswerLine, Artifact, Ask, CallLine, Edge, HoldQuestion, Prompt, PromptSection, Protocol, Report, RunContext, Vars, Workflow } from '../shared/types';
import type { Fsm, PromptInput, Transition } from './interfaces';

const CWD = RESERVED_VARS.cwd;

/** Edge labels and outcomes compare trimmed and case-insensitively. */
function norm(label: string | undefined): string {
  return (label ?? '').trim().toLowerCase();
}

function outgoing(workflow: Workflow, stepId: string): Edge[] {
  return workflow.edges.filter((e) => e.from === stepId);
}

// ---------------------------------------------------------------------------
// Protocol
// ---------------------------------------------------------------------------

function protocolFor(workflow: Workflow, stepId: string, artifactsDir: string): Protocol {
  // Validation keeps labels non-empty and unique; stay defensive for unvalidated input.
  const seen = new Set<string>();
  const outcomes: string[] = [];
  for (const e of outgoing(workflow, stepId)) {
    if (e.rule.kind !== 'outcome') continue;
    const label = e.rule.label.trim();
    const key = norm(label);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    outcomes.push(label);
  }
  const step = workflow.steps.find((s) => s.id === stepId);
  // Only an agent step can be barred from asking; a script decides for itself whether to print ASK.
  const mayNotAsk = step?.kind === 'agent' && step.ask === false;
  return { outcomes, outcomeRequired: outcomes.length >= 2, artifactsDir, ...(mayNotAsk && { ask: false as const }) };
}

// ---------------------------------------------------------------------------
// Prompt: structure
// ---------------------------------------------------------------------------

/** A copy, so the prompt stays a snapshot like the other sections. */
function answerSection({ request, answer, askedAt }: NonNullable<PromptInput['answer']>): PromptSection {
  return {
    kind: 'answer',
    request: { ...request, options: [...request.options], ...(request.answer ? { answer: { ...request.answer } } : {}) },
    answer: { ...answer },
    askedAt: { ...askedAt },
  };
}

function resultSection({ call, result, how, askedAt }: NonNullable<PromptInput['result']>): PromptSection {
  return { kind: 'result', call: { ...call }, result: structuredClone(result), how, askedAt: { ...askedAt } };
}

function composePrompt(input: PromptInput): Prompt {
  const { step, project, request, context, protocol, previous, answer, result } = input;
  const protocolSection: PromptSection = { kind: 'protocol', protocol: { ...protocol, outcomes: [...protocol.outcomes] } };
  const continued: PromptSection[] = answer ? [answerSection(answer)] : result ? [resultSection(result)] : [];
  const calls: PromptSection[] = input.calls?.length ? [{ kind: 'calls', calls: structuredClone(input.calls) }] : [];
  const tools: PromptSection[] = input.tools?.length
    ? [{ kind: 'tools', tools: structuredClone(input.tools), ...(input.toolsCwd !== undefined ? { cwd: input.toolsCwd } : {}) }]
    : [];
  if (continued.length && input.resumed) return { sections: [...continued, ...tools, ...calls, protocolSection] };

  const sections: PromptSection[] = [{ kind: 'project', text: project.text, cwd: project.cwd }];
  if (request.trim()) sections.push({ kind: 'request', text: request });
  sections.push({ kind: 'task', dispatch: step.dispatch });
  if (previous) {
    sections.push({
      kind: 'previous',
      stepName: previous.stepName,
      ...(previous.outcome !== undefined ? { outcome: previous.outcome } : {}),
      messageArtifact: previous.messageArtifact,
    });
  }
  sections.push(...continued);
  sections.push(...tools, ...calls);
  if (input.caller) sections.push({ kind: 'askCaller' });
  // The reserved cwd is the project section's working directory; list only the other vars.
  const { [CWD]: _cwd, ...vars } = context.vars;
  if (Object.keys(vars).length) sections.push({ kind: 'variables', vars });
  if (context.artifacts.length) {
    sections.push({
      kind: 'artifacts',
      dir: protocol.artifactsDir,
      items: context.artifacts.map((a) => ({ ...a, producedBy: { ...a.producedBy } })),
    });
  }
  sections.push(protocolSection);
  return { sections };
}

// ---------------------------------------------------------------------------
// Prompt: text
// ---------------------------------------------------------------------------

/** Joins a file name onto a directory without touching the file system. */
function inDir(dir: string, name: string): string {
  return dir ? path.join(dir, name) : name;
}

function codeList(labels: string[]): string {
  return labels.map((l) => `\`${l}\``).join(', ');
}

/** Multi-line values are JSON-encoded so each variable stays on one line. */
function varValue(value: string): string {
  return /[\r\n]/.test(value) ? JSON.stringify(value) : value;
}

function producer(a: Artifact): string {
  return `step ${a.producedBy.stepIndex} "${a.producedBy.stepName}"`;
}

function renderProject(s: Extract<PromptSection, { kind: 'project' }>): string {
  const lines: string[] = [];
  if (s.text.trim()) lines.push(s.text.trim(), '');
  lines.push(`Working directory: ${s.cwd}`);
  return `# Project context\n\n${lines.join('\n')}`;
}

function renderRequest(s: Extract<PromptSection, { kind: 'request' }>): string {
  return [
    '# Request',
    'What this whole run is for. Every step of the run sees it; your own part is described under Task.',
    s.text.trim(),
  ].join('\n\n');
}

function renderTask(s: Extract<PromptSection, { kind: 'task' }>): string {
  return `# Task\n\n${s.dispatch.trim() || '(no instructions given)'}`;
}

function renderPrevious(s: Extract<PromptSection, { kind: 'previous' }>, artifactsDir: string): string {
  const where = artifactsDir ? ` at ${inDir(artifactsDir, s.messageArtifact)}` : '';
  return [
    '# Previous step',
    '',
    `Step: ${s.stepName}`,
    `Outcome: ${s.outcome?.trim() || '(none)'}`,
    `Final message: artifact ${s.messageArtifact}${where}. Read it to see what that step did and found.`,
  ].join('\n');
}

function renderAnswer(s: Extract<PromptSection, { kind: 'answer' }>, artifactsDir: string): string {
  const { request, answer, askedAt } = s;
  const where = artifactsDir ? ` at ${inDir(artifactsDir, askedAt.messageArtifact)}` : '';
  const lines = [
    '# Answer',
    '',
    `You continue step ${askedAt.stepIndex} "${request.stepName}", which asked a question; the run waited for the answer. ` +
      `Its final message: artifact ${askedAt.messageArtifact}${where}.`,
    '',
    `Question: ${request.title.trim()}`,
  ];
  if (request.options.length) lines.push(`Options: ${codeList(request.options)}`);
  if (answer.option !== undefined) lines.push(`Chosen option: ${answer.option}`);
  if (answer.text.trim()) lines.push('Answer:', answer.text.trim());
  else lines.push('Answer: (no text)');
  lines.push('', 'Continue your task from there and finish as usual, or ask again.');
  return lines.join('\n');
}

function pairs(vars: Vars): string {
  const entries = Object.entries(vars);
  return entries.length ? entries.map(([k, v]) => `${k}=${varValue(v)}`).join(', ') : 'none';
}

function messageWhere(name: string | undefined, artifactsDir: string): string | undefined {
  if (!name) return undefined;
  return artifactsDir ? `artifact ${name} at ${inDir(artifactsDir, name)}` : `artifact ${name}`;
}

function renderInput(v: Extract<PromptSection, { kind: 'tools' }>['tools'][number]['inputs'][number]): string {
  const options = v.type === 'enum' && v.options?.length ? `: ${v.options.join(', ')}` : '';
  const fallback = v.default === '' ? 'empty' : varValue(v.default);
  const description = v.description?.trim() ? `: ${v.description.trim()}` : '';
  return `- ${v.name} (${v.type}${options}, default ${fallback})${description}`;
}

function renderTools(s: Extract<PromptSection, { kind: 'tools' }>): string {
  const tools = s.tools.map((tool) => {
    const lines = [`## ${tool.name}`, tool.description.trim() || '(no description)', ''];
    if (tool.inputs.length) lines.push('Inputs you may set (an input you leave out takes its default):', ...tool.inputs.map(renderInput));
    else lines.push('Inputs you may set: none.');
    const outputs = tool.outputs.map((o) => (o.description?.trim() ? `${o.name}: ${o.description.trim()}` : o.name));
    lines.push(`Returns: ${outputs.length ? outputs.join(', ') : 'nothing'}`);
    return lines.join('\n');
  });
  const where = s.cwd
    ? ` A tool's run starts in ${s.cwd}, the project's directory, whatever directory you work in. ` +
      'To point a tool elsewhere, pass the directory as an input when the tool takes one.'
    : '';
  return [
    '# Tools',
    'Workflows this project provides. Call one when your task needs what it does. A call starts a run of the ' +
      `tool's workflow; your step continues with the result when the tool ends or holds.${where}`,
    ...tools,
    [
      'To call a tool, end your message with this line among the reporting lines:',
      'CALL: {"tool": "<name>", "input": {"<input>": "<value>"}}',
      'OUTCOME is then ignored; VARS still apply. You continue with the result:',
      '- done: the tool finished. You get its outputs and its final message.',
      '- failed: the tool failed, or the call was refused (unknown tool, an input it does not take or that is fixed, ' +
        'too deep). You get the reason. Decide what to do.',
      '- ready: the tool holds and asks you a question; it keeps what it started (an app, a server). Answer it now ' +
        'or in a later step with ANSWER (see Open calls). When this run ends, the tool is released.',
    ].join('\n'),
  ].join('\n\n');
}

function groupedQuestions(q: HoldQuestion): string | undefined {
  if (!q.questions?.length) return undefined;
  const items = q.questions.map((d, i) => `${i + 1}. ${d.title.trim()}${d.options.length ? ` (${codeList(d.options)})` : ''}`);
  return `Questions, answer each one in the text: ${items.join(' ')}`;
}

function renderCalls(s: Extract<PromptSection, { kind: 'calls' }>, artifactsDir: string): string {
  const items = s.calls.map((c) => {
    const parts = [`- Call ${c.id}, tool "${c.tool}", input ${JSON.stringify(c.input)}.`, `Request ${c.requestId} asks: ${c.question.title.trim()}.`];
    if (c.question.options.length) parts.push(`Options: ${codeList(c.question.options)}.`);
    const grouped = groupedQuestions(c.question);
    if (grouped) parts.push(`${grouped}.`);
    parts.push(`Outputs: ${pairs(c.outputs)}.`);
    const where = messageWhere(c.messageArtifact, artifactsDir);
    if (where) parts.push(`Message: ${where}.`);
    return parts.join(' ');
  });
  return [
    '# Open calls',
    'Calls of this run whose tool holds and waits for an answer. Any step may answer one.',
    items.join('\n'),
    [
      'To answer, end your message with this line among the reporting lines:',
      'ANSWER: {"call": "<call id>", "request": "<request id>", "option": "<one of the options>", "text": "<optional text>"}',
      'The request id names the question you answer. Without options, give the text. You continue when the tool ends or asks again.',
    ].join('\n'),
  ].join('\n\n');
}

function renderResult(s: Extract<PromptSection, { kind: 'result' }>, artifactsDir: string): string {
  const { call, result, how, askedAt } = s;
  const did = how === 'called' ? `which called tool "${call.tool}" (call ${call.id})` : `which answered call ${call.id} of tool "${call.tool}"`;
  const lines = ['# Call result', '', `You continue step ${askedAt.stepIndex} "${askedAt.stepName}", ${did}.`, '', `State: ${result.state}`];
  lines.push(`Outputs: ${pairs(result.outputs)}`);
  const where = messageWhere(result.messageArtifact, artifactsDir);
  if (result.state === 'failed') lines.push(`Reason: ${result.error}`);
  if (where) lines.push(`Message: ${where} (the tool's ${result.state === 'ready' ? 'message with its question' : 'final message'})`);
  if (result.state === 'ready') {
    lines.push(`Request: ${result.requestId}`);
    lines.push(`Question: ${result.question.title.trim()}`);
    if (result.question.options.length) lines.push(`Options: ${codeList(result.question.options)}`);
    const grouped = groupedQuestions(result.question);
    if (grouped) lines.push(grouped);
    lines.push(`The call stays open: answer it with ANSWER, naming call ${call.id} and request ${result.requestId} (see Open calls).`);
  }
  lines.push('', 'Continue your task from there and finish as usual.');
  return lines.join('\n');
}

function renderAskCaller(): string {
  return [
    '# Your caller',
    'A step of another run called this run as a tool. To ask that step instead of the person, add ' +
      '"to": "caller" to the ASK object, for example ASK: {"title": "Stop the app?", "options": ["stop"], "to": "caller"}. ' +
      'The caller gets your question, your message and the outputs set so far, and answers when it is ready. ' +
      "A plain ASK goes to the person's inbox.",
  ].join('\n\n');
}

function renderVariables(s: Extract<PromptSection, { kind: 'variables' }>): string {
  const lines = Object.entries(s.vars).map(([k, v]) => `${k}: ${varValue(v)}`);
  return `# Variables\n\nRun variables and values set by earlier steps:\n\n${lines.join('\n')}`;
}

function renderArtifacts(s: Extract<PromptSection, { kind: 'artifacts' }>): string {
  const intro = s.dir
    ? `Files earlier steps saved in the artifacts directory ${s.dir}. Read the ones that matter for your task.`
    : 'Files earlier steps saved in the artifacts directory. Read the ones that matter for your task.';
  const items = s.items.length
    ? s.items.map((a) => `- ${inDir(s.dir, a.name)} (from ${producer(a)}, ${a.bytes} bytes)`).join('\n')
    : '(none)';
  return `# Artifacts\n\n${intro}\n\n${items}`;
}

/**
 * How the message above an ASK line must read. The person who answers has ADHD, so the message
 * follows the i-have-adhd output rules: action first, numbered bounded steps, one thing to report,
 * a concrete time estimate, no preamble and no tangents. Rendered under the ASK bullet.
 */
const ASK_MESSAGE_SHAPE: readonly string[] = [
  '  The person who answers has ADHD and reads your message in the inbox. Shape the message above the lines so it can be acted on:',
  '  - First line: the one thing to do, as a command, a path or a concrete action. No preamble.',
  '  - Steps: a numbered list, one bounded action per step, at most five.',
  '  - Say exactly what to report back: the options you offered, or the one fact you need.',
  '  - A time estimate in concrete units, such as "about 10 minutes".',
  '  - One line on what already works, one on what is unverified. Nothing unrelated to the question: no recap, no closer.',
];

/**
 * How a step hands a process over, so that it is no longer work of the step (see server/workload/attemptProtocol.mjs).
 * Through bash, because an agent's shell can be zsh, which refuses `set -m` in a script.
 */
export const HAND_OVER = "env -u WF_ATTEMPT -u WF_STEP_DIR /bin/bash -c 'set -m; <command> < /dev/null > service.log 2>&1 &' 3>&-";

function renderProtocol(s: Extract<PromptSection, { kind: 'protocol' }>): string {
  const { outcomes, outcomeRequired, artifactsDir } = s.protocol;
  const files = [
    `Artifacts directory: ${artifactsDir}`,
    'Save any file that later steps should have (a plan, notes, a report) in this directory: every file in it is passed on to the steps after you. Your final message is saved there automatically.',
  ].join('\n');
  const processes =
    'You are responsible for every process you start. Before you finish, wait for it or stop it: Rails keeps the step open while one still runs. ' +
    'Only if a service has to keep running after this step, hand it over: start it in a process group of its own, without file descriptor 3, WF_ATTEMPT and WF_STEP_DIR, ' +
    `and say in your final message how to stop it. For example: \`${HAND_OVER}\``;

  const intro =
    'When you are done, end your final message with the reporting lines below. ' +
    'They go at the very end of the message, each on its own line, as plain text: not inside a code block. ' +
    'Leave out an optional line when you have nothing for it.';

  const lines: string[] = [];
  if (outcomes.length) {
    if (outcomeRequired) {
      lines.push(`- OUTCOME (required): how the step ended. Use exactly one of: ${codeList(outcomes)}. Example: OUTCOME: ${outcomes[0]}`);
    } else if (outcomes.length === 1) {
      lines.push(`- OUTCOME (optional): \`${outcomes[0]}\`, when that describes how the step ended. Example: OUTCOME: ${outcomes[0]}`);
    } else {
      lines.push(`- OUTCOME (optional): how the step ended, one of: ${codeList(outcomes)}. Example: OUTCOME: ${outcomes[0]}`);
    }
  }
  lines.push(
    '- VARS (optional): variables for later steps, written as a JSON object on one line whose values are all strings. ' +
      'Put every variable in a single VARS line; if you write several, only the last one counts. ' +
      'A key replaces an earlier variable of the same name. Example: VARS: {"key": "value"}',
    `- The reserved VARS key \`${CWD}\` sets the directory every later step runs in instead of your working directory, ` +
      'for example a git worktree you created. Use an absolute path, or one relative to your working directory. ' +
      `Example: VARS: {"${CWD}": "/absolute/path/to/worktree", "key": "value"}`,
  );
  // A step that may not ask is told nothing about asking.
  if (s.protocol.ask !== false) {
    lines.push(
      '- ASK (optional): when you cannot finish without something from the user, such as a test on a ' +
        'device, a decision or a review, end with ASK instead of OUTCOME. The run waits until the user ' +
        'answers in the inbox; then you continue in this same session with the answer and finish as usual, ' +
        'or ask again. Describe what to check in your message above these lines. Write `ASK: <one-line question>` ' +
        'for a free-text answer, or `ASK: {"title": "<question>", "options": ["works", "broken"]}` to offer choices. ' +
        "Never ask through your harness's own question tool: nobody is watching the terminal.",
      '  For a document decision, set "document" to its Markdown artifact filename in the ASK object. Rails delivers it for review. Do not open a review window or wait in the terminal.',
      '  For several independent decisions, omit top-level options and add "questions": [{"title":"…","options":["…","…"]}, …] to that same ASK. Explain the choices in the brief.',
      ...ASK_MESSAGE_SHAPE,
    );
  }

  return `# How to finish\n\n${files}\n\n${processes}\n\n${intro}\n\n${lines.join('\n')}`;
}

function renderPrompt(prompt: Prompt): string {
  // The previous step's message lives in the artifacts directory; name its full path when known.
  let artifactsDir = '';
  for (const s of prompt.sections) {
    if (s.kind === 'protocol') artifactsDir = s.protocol.artifactsDir;
    else if (s.kind === 'artifacts' && !artifactsDir) artifactsDir = s.dir;
  }

  const parts = prompt.sections.map((s): string => {
    switch (s.kind) {
      case 'project':
        return renderProject(s);
      case 'request':
        return renderRequest(s);
      case 'task':
        return renderTask(s);
      case 'previous':
        return renderPrevious(s, artifactsDir);
      case 'answer':
        return renderAnswer(s, artifactsDir);
      case 'result':
        return renderResult(s, artifactsDir);
      case 'tools':
        return renderTools(s);
      case 'calls':
        return renderCalls(s, artifactsDir);
      case 'askCaller':
        return renderAskCaller();
      case 'variables':
        return renderVariables(s);
      case 'artifacts':
        return renderArtifacts(s);
      case 'protocol':
        return renderProtocol(s);
    }
  });
  return parts.join('\n\n') + '\n';
}

// ---------------------------------------------------------------------------
// Report parsing
// ---------------------------------------------------------------------------

/** Strips surrounding whitespace, emphasis markers and backticks. */
function stripDecoration(value: string): string {
  let v = value.trim();
  for (;;) {
    const next = v
      .replace(/^(\*+|`+|~~)/, '')
      .replace(/(\*+|`+|~~)$/, '')
      .trim();
    // Underscore emphasis only when it wraps the value, so labels like needs_work survive.
    const m = /^(_+)(.*?)(_+)$/.exec(next);
    const unwrapped = m && m[1] === m[3] && m[2] ? m[2].trim() : next;
    if (unwrapped === v) return v;
    v = unwrapped;
  }
}

function tryParseObject(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
    return value as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/** The VARS object starting at `lineIndex`; a pretty-printed object may span lines. */
function parseVarsObject(lines: string[], lineIndex: number, firstValue: string): Record<string, unknown> {
  const single = stripDecoration(firstValue);
  const parsed = tryParseObject(single);
  if (parsed) return parsed;
  if (!single.startsWith('{')) return {};
  let acc = single;
  for (let i = lineIndex + 1; i < lines.length; i++) {
    if (/^\s*`{3,}/.test(lines[i])) break;
    acc += '\n' + lines[i];
    const multi = tryParseObject(stripDecoration(acc));
    if (multi) return multi;
  }
  return {};
}

function coerce(value: unknown): string {
  return value !== null && typeof value === 'object' ? JSON.stringify(value) : String(value);
}

/** Trimmed, non-empty strings, de-duplicated ignoring case; the first spelling is kept. */
function askOptions(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const options: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const option = item.trim();
    const key = norm(option);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    options.push(option);
  }
  return options;
}

/** The JSON form when it has a non-blank title, else the whole value as a plain title. Blank is no ask. */
function parseAsk(raw: string): Ask | undefined {
  const value = stripDecoration(raw);
  if (!value) return undefined;
  const obj = value.startsWith('{') ? tryParseObject(value) : undefined;
  if (obj && typeof obj.title === 'string' && obj.title.trim()) {
    const to = typeof obj.to === 'string' && obj.to.trim() ? obj.to.trim() : 'user';
    const ask: Ask = { title: obj.title.trim(), options: askOptions(obj.options), to };
    if (typeof obj.document === 'string' && obj.document.trim()) ask.document = obj.document.trim();
    if (!ask.options.length && Array.isArray(obj.questions) && obj.questions.length &&
        obj.questions.every((q) => q && typeof q.title === 'string' && q.title.trim())) {
      ask.questions = obj.questions.map((q) => ({ title: q.title.trim(), options: askOptions(q.options) }));
    }
    return ask;
  }
  return { title: value, options: [], to: 'user' };
}

function parseCall(raw: string): CallLine {
  const value = stripDecoration(raw);
  const obj = value.startsWith('{') ? tryParseObject(value) : undefined;
  if (!obj) return { ok: false, tool: '', problem: 'the CALL line is not a one-line JSON object such as {"tool": "<name>", "input": {}}' };
  const tool = typeof obj.tool === 'string' ? obj.tool.trim() : '';
  if (!tool) return { ok: false, tool: '', problem: 'the CALL line names no tool: "tool" must be a non-blank string' };
  const given = obj.input;
  if (given !== undefined && (given === null || typeof given !== 'object' || Array.isArray(given))) {
    return { ok: false, tool, problem: 'the CALL line\'s "input" must be a JSON object' };
  }
  const input: Vars = Object.fromEntries(Object.entries((given ?? {}) as Record<string, unknown>).map(([k, v]) => [k, coerce(v)]));
  return { ok: true, tool, input };
}

function parseAnswer(raw: string): AnswerLine {
  const value = stripDecoration(raw);
  const obj = value.startsWith('{') ? tryParseObject(value) : undefined;
  if (!obj) {
    return { ok: false, call: '', problem: 'the ANSWER line is not a one-line JSON object such as {"call": "<id>", "request": "<request id>", "option": "<option>"}' };
  }
  const call = typeof obj.call === 'string' ? obj.call.trim() : '';
  if (!call) return { ok: false, call: '', problem: 'the ANSWER line names no call: "call" must be a non-blank string' };
  const request = typeof obj.request === 'string' ? obj.request.trim() : '';
  if (!request) {
    return { ok: false, call, problem: 'the ANSWER line names no request: "request" must be the request id of the question you answer (see Open calls)' };
  }
  if (obj.option !== undefined && typeof obj.option !== 'string') return { ok: false, call, problem: 'the ANSWER line\'s "option" must be a string' };
  if (obj.text !== undefined && typeof obj.text !== 'string') return { ok: false, call, problem: 'the ANSWER line\'s "text" must be a string' };
  const option = typeof obj.option === 'string' && obj.option.trim() ? obj.option : undefined;
  return { ok: true, call, request, ...(option !== undefined ? { option } : {}), text: (obj.text as string | undefined) ?? '' };
}

const FENCE = /^\s*(`{3,}|~{3,})\s*\w*\s*$/;

/**
 * Index of the first line of the message's closing block: the reporting lines at its very end, with
 * the blank lines, code fences and pretty-printed VARS objects between them. Any other line ends the
 * block before it, so the block starts after the last line of prose.
 */
function closingBlockStart(lines: string[]): number {
  let start = 0;
  for (let i = 0; i < lines.length; i++) {
    const m = REPORT_LINE.exec(lines[i]);
    if (m) {
      // A pretty-printed VARS object continues on the next lines; they belong to the block.
      if (m[1] === 'VARS' && !tryParseObject(stripDecoration(m[2])) && stripDecoration(m[2]).startsWith('{')) {
        let acc = stripDecoration(m[2]);
        for (let j = i + 1; j < lines.length && !/^\s*`{3,}/.test(lines[j]); j++) {
          acc += '\n' + lines[j];
          if (tryParseObject(stripDecoration(acc))) {
            i = j;
            break;
          }
        }
      }
      continue;
    }
    if (lines[i].trim() === '' || FENCE.test(lines[i])) continue;
    start = i + 1;
  }
  return start;
}

const FENCE_MARK = /^\s*(`{3,}|~{3,})(.*)$/;

function fenceAfter(open: string | undefined, line: string): string | undefined {
  const mark = FENCE_MARK.exec(line);
  if (!mark) return open;
  if (open === undefined) return mark[1];
  return mark[1].startsWith(open) && mark[2].trim() === '' ? undefined : open;
}

function blankAndFenceLinesUntilClosed(lines: string[], open: string | undefined): string[] {
  const kept: string[] = [];
  for (let i = 0; open !== undefined && i < lines.length; i++) {
    if (lines[i].trim() === '' || FENCE_MARK.test(lines[i])) kept.push(lines[i]);
    open = fenceAfter(open, lines[i]);
  }
  return kept;
}

export function messageBody(message: string): string {
  const lines = message.split(/\r?\n/);
  const start = closingBlockStart(lines);
  const body = lines.slice(0, start);
  const open = body.reduce(fenceAfter, undefined);
  return [...body, ...blankAndFenceLinesUntilClosed(lines.slice(start), open)].join('\n').trimEnd();
}

function parseReport(output: string | undefined, protocol: Protocol): Report {
  const report: Report = { vars: {} };
  if (!output) return report;

  const lines = output.split(/\r?\n/);
  // ASK, CALL and ANSWER suspend the step, so they count only in the closing block: a line of prose
  // that happens to start with "ASK:" (a bullet about the protocol, a quoted example) is text. A step
  // that may not ask cannot park the run: its ASK line is ignored.
  const closing = closingBlockStart(lines);
  let outcomeLine: string | undefined;
  let varsLine: { index: number; value: string } | undefined;
  const suspendLines: SuspendLines = {};
  lines.forEach((line, index) => {
    const m = REPORT_LINE.exec(line);
    if (!m) return;
    if (m[1] === 'OUTCOME') outcomeLine = m[2];
    else if (m[1] === 'VARS') varsLine = { index, value: m[2] };
    else if (index < closing) return;
    else if (m[1] !== 'ASK' || protocol.ask !== false) suspendLines[m[1] as keyof SuspendLines] = { index, value: m[2] };
  });

  if (outcomeLine !== undefined) {
    const outcome = stripDecoration(outcomeLine).replace(/\.+$/, '').trim();
    if (outcome) report.outcome = outcome;
  }
  if (varsLine) {
    report.vars = Object.fromEntries(Object.entries(parseVarsObject(lines, varsLine.index, varsLine.value)).map(([k, v]) => [k, coerce(v)]));
  }
  return { ...report, ...lastNonBlankSuspend(suspendLines) };
}

type SuspendLines = Partial<Record<'ASK' | 'CALL' | 'ANSWER', { index: number; value: string }>>;

function lastNonBlankSuspend(found: SuspendLines): Pick<Report, 'ask' | 'call' | 'answer'> {
  const [key, line] = (Object.entries(found) as [keyof SuspendLines, { index: number; value: string }][])
    .filter(([, l]) => stripDecoration(l.value))
    .sort(([, a], [, b]) => a.index - b.index)
    .at(-1) ?? [];
  if (!line) return {};
  if (key === 'CALL') return { call: parseCall(line.value) };
  if (key === 'ANSWER') return { answer: parseAnswer(line.value) };
  const ask = parseAsk(line.value);
  return ask ? { ask } : {};
}

// ---------------------------------------------------------------------------
// Applying a report
// ---------------------------------------------------------------------------

/**
 * Absolute form of a directory: `~` is expanded and a relative path resolves against `base`. A cwd a
 * step reported resolves against the step's own cwd; a step's own directory (Step.cwd) against the
 * run's cwd at dispatch.
 */
export function resolveCwd(target: string, base: string): string {
  let p = target;
  if (p === '~') p = homedir();
  else if (p.startsWith('~/')) p = path.join(homedir(), p.slice(2));
  // join + normalize rather than resolve, so process.cwd() never leaks in.
  const resolved = path.isAbsolute(p) ? path.normalize(p) : path.join(base, p);
  return resolved.length > 1 ? resolved.replace(/\/+$/, '') : resolved;
}

function applyReport(context: RunContext, report: Report, stepCwd: string): RunContext {
  const vars = { ...context.vars, ...report.vars };
  if (Object.hasOwn(report.vars, CWD)) {
    const target = report.vars[CWD].trim();
    if (target) vars[CWD] = resolveCwd(target, stepCwd);
    else if (Object.hasOwn(context.vars, CWD)) vars[CWD] = context.vars[CWD];
    else delete vars[CWD];
  }
  return { ...context, vars, artifacts: [...context.artifacts] };
}

// ---------------------------------------------------------------------------
// Transitions
// ---------------------------------------------------------------------------

function next(...edges: Edge[]): Transition {
  return { kind: 'next', targets: edges.map((e) => ({ stepId: e.to, edgeId: e.id })) };
}

function transition(workflow: Workflow, stepId: string, result: { exitCode: number; report: Report }): Transition {
  const edges = outgoing(workflow, stepId);

  // A split takes every edge at once (validation makes them all `always`).
  if (result.exitCode === 0 && edges.length > 0 && workflow.steps.find((s) => s.id === stepId)?.kind === 'split') {
    return next(...edges);
  }

  // 1. non-zero exit
  if (result.exitCode !== 0) {
    const errorEdge = edges.find((e) => e.rule.kind === 'error');
    return errorEdge ? next(errorEdge) : { kind: 'fail', reason: `step exited ${result.exitCode}` };
  }

  // The 'error' edge is only for failures; rules 2 to 6 look at the remaining edges.
  const candidates = edges.filter((e) => e.rule.kind !== 'error');

  // 2. no outgoing edges (an error-only step that succeeded is done)
  if (candidates.length === 0) return { kind: 'done' };

  // 3. exactly one edge: taken whatever its rule
  if (candidates.length === 1) return next(candidates[0]);

  // 4. outcome match
  const outcome = norm(result.report.outcome);
  if (outcome) {
    const match = candidates.find((e) => e.rule.kind === 'outcome' && norm(e.rule.label) === outcome);
    if (match) return next(match);
  }

  // 5. fallback
  const fallback = candidates.find((e) => e.rule.kind === 'fallback');
  if (fallback) return next(fallback);

  // 6. nothing fits
  return { kind: 'fail', reason: `no edge for outcome ${result.report.outcome?.trim() || '(none)'}` };
}

export function createFsm(): Fsm {
  return { protocolFor, composePrompt, renderPrompt, parseReport, applyReport, transition };
}
