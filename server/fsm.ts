// Fsm: pure functions over a workflow and an agent's final output. No I/O.

import type { Edge, Vars, Workflow } from '../shared/types';
import type { Fsm, ParsedResult, PromptInput, Transition } from './interfaces';

const ERROR_LABEL = 'error';
const WILDCARD_LABEL = '*';

/** Edge labels compare trimmed and case-insensitively. */
function norm(label: string | undefined): string {
  return (label ?? '').trim().toLowerCase();
}

function outgoing(workflow: Workflow, stepId: string): Edge[] {
  return workflow.edges.filter((e) => e.from === stepId);
}

function isReserved(label: string): boolean {
  const l = norm(label);
  return l === '' || l === WILDCARD_LABEL || l === ERROR_LABEL;
}

// ---------------------------------------------------------------------------
// Prompt
// ---------------------------------------------------------------------------

/** Script steps report their whole log; keep the previous message prompt-sized. */
export const PREVIOUS_MESSAGE_LIMIT = 20_000;

function clipTail(text: string): string {
  if (text.length <= PREVIOUS_MESSAGE_LIMIT) return text;
  return `(truncated, last ${PREVIOUS_MESSAGE_LIMIT} characters)\n${text.slice(-PREVIOUS_MESSAGE_LIMIT)}`;
}

function composePrompt(input: PromptInput): string {
  const sections: string[] = [];

  const contextLines: string[] = [];
  if (input.context.text.trim()) contextLines.push(input.context.text.trim(), '');
  contextLines.push(`Working directory: ${input.cwd}`);
  sections.push(`# Project context\n\n${contextLines.join('\n')}`);

  const task = [input.step.dispatch.trim(), input.runDispatch?.trim() ?? ''].filter(Boolean);
  sections.push(`# Task\n\n${task.length ? task.join('\n\n') : '(no instructions given)'}`);

  if (input.previous) {
    const p = input.previous;
    const lines = [`Step: ${p.stepName}`, `Outcome: ${p.outcome?.trim() || '(none)'}`, '', 'Last message:', ''];
    lines.push(clipTail(p.lastMessage?.trim() || '(none)'));
    sections.push(`# Previous step\n\n${lines.join('\n')}`);
  }

  const varEntries = Object.entries(input.vars);
  if (varEntries.length) {
    sections.push(`# Variables\n\n${varEntries.map(([k, v]) => `${k}: ${v}`).join('\n')}`);
  }

  const finish: string[] = [
    'When you are done, end your final message with the lines below, each on its own line and not inside a code block.',
    '',
  ];
  const outcomes = input.allowedOutcomes;
  if (outcomes.length >= 2) {
    finish.push(
      `Required: report how the step ended with a line \`OUTCOME: <label>\` where <label> is exactly one of: ${outcomes.join(', ')}.`,
      `Example: OUTCOME: ${outcomes[0]}`,
      '',
    );
  } else if (outcomes.length === 1) {
    finish.push(`Optional: \`OUTCOME: ${outcomes[0]}\` if that describes how the step ended.`, '');
  }
  finish.push(
    'Optional: pass variables to later steps with a single line `VARS: {"key": "value"}` holding a one-line JSON object of string values.',
    'The reserved key `cwd` makes all later steps run in that directory instead of the current one (for example a git worktree you created); use an absolute path.',
  );
  sections.push(`# How to finish\n\n${finish.join('\n')}`);

  return sections.join('\n\n') + '\n';
}

// ---------------------------------------------------------------------------
// Result parsing
// ---------------------------------------------------------------------------

// Optional leading markdown (quotes, headings, list bullets, emphasis, backticks), the
// keyword, optional closing emphasis, the colon, then the value. A single character class
// (no nested quantifiers) keeps matching linear on long lines such as `-----`.
const KEYWORD_LINE = /^[\s>#*_`~-]*(OUTCOME|VARS)\s*[*_`~]*\s*:(.*)$/;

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

function coerceVars(value: unknown): Vars | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const out: Vars = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = v !== null && typeof v === 'object' ? JSON.stringify(v) : String(v);
  }
  return out;
}

function tryParseObject(text: string): Vars | undefined {
  try {
    return coerceVars(JSON.parse(text));
  } catch {
    return undefined;
  }
}

function parseVars(lines: string[], lineIndex: number, firstValue: string): Vars {
  const single = stripDecoration(firstValue);
  const parsed = tryParseObject(single);
  if (parsed) return parsed;
  // Tolerate a pretty-printed object that starts on the VARS line.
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

function parseResult(lastMessage: string | undefined): ParsedResult {
  if (!lastMessage) return { vars: {} };
  const lines = lastMessage.split(/\r?\n/);
  let outcomeLine: { value: string } | undefined;
  let varsLine: { index: number; value: string } | undefined;
  lines.forEach((line, index) => {
    const m = KEYWORD_LINE.exec(line);
    if (!m) return;
    if (m[1] === 'OUTCOME') outcomeLine = { value: m[2] };
    else varsLine = { index, value: m[2] };
  });

  const result: ParsedResult = { vars: varsLine ? parseVars(lines, varsLine.index, varsLine.value) : {} };
  if (outcomeLine) {
    const outcome = stripDecoration(outcomeLine.value).replace(/\.+$/, '').trim();
    if (outcome) result.outcome = outcome;
  }
  return result;
}

// ---------------------------------------------------------------------------
// Transitions
// ---------------------------------------------------------------------------

function allowedOutcomes(workflow: Workflow, stepId: string): string[] {
  const seen = new Set<string>();
  const labels: string[] = [];
  for (const e of outgoing(workflow, stepId)) {
    if (isReserved(e.outcome)) continue;
    const key = norm(e.outcome);
    if (seen.has(key)) continue;
    seen.add(key);
    labels.push(e.outcome.trim());
  }
  return labels;
}

function next(edge: Edge): Transition {
  return { kind: 'next', stepId: edge.to, edgeId: edge.id };
}

function transition(
  workflow: Workflow,
  stepId: string,
  result: { exitCode: number; parsed: ParsedResult },
): Transition {
  const edges = outgoing(workflow, stepId);
  const errorEdge = edges.find((e) => norm(e.outcome) === ERROR_LABEL);

  // 1. non-zero exit
  if (result.exitCode !== 0) {
    return errorEdge ? next(errorEdge) : { kind: 'fail', reason: `agent exited ${result.exitCode}` };
  }

  // The 'error' edge is only for failures; rules 2 to 6 look at the remaining edges.
  const candidates = edges.filter((e) => norm(e.outcome) !== ERROR_LABEL);

  // 2. no outgoing edges
  if (candidates.length === 0) return { kind: 'done' };

  // 3. exactly one edge: always taken
  if (candidates.length === 1) return next(candidates[0]);

  // 4. labelled match
  const outcome = norm(result.parsed.outcome);
  if (outcome) {
    const match = candidates.find((e) => !isReserved(e.outcome) && norm(e.outcome) === outcome);
    if (match) return next(match);
  }

  // 5. wildcard
  const wildcard = candidates.find((e) => norm(e.outcome) === WILDCARD_LABEL);
  if (wildcard) return next(wildcard);

  // 6. nothing fits
  return { kind: 'fail', reason: `no edge for outcome ${result.parsed.outcome?.trim() || '(none)'}` };
}

export function createFsm(): Fsm {
  return { composePrompt, parseResult, allowedOutcomes, transition };
}
