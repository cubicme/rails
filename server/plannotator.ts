import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { mkdir, mkdtemp, open, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { decisionBrief } from '../shared/decisionBrief';
import type { AnswerInput } from '../shared/api';
import type { Request, Run } from '../shared/types';
import type { Store } from './interfaces';

interface InboxQuestion {
  state: string;
  kind: string;
  key: string;
  choices: { label: string }[];
  sent_reply_id: string | null;
  answer: { selected: string[]; text?: string; other?: string; note?: string; skipped?: boolean } | null;
  attachment?: unknown;
}
interface InboxMessage {
  id: string;
  reply_to: string | null;
  author: { kind: string };
  body: string;
  questions?: InboxQuestion[];
  attachments?: { id: string; name: string; kind: string }[];
}
export interface ReviewInbox {
  publish(run: Run, request: Request, files: string[]): Promise<{ threadId: string; messageId: string }>;
  read(request: Request): Promise<InboxMessage[]>;
  withdraw(request: Request, keys: string[]): Promise<void>;
  url(request: Request): Promise<string>;
}

function oneLine(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').trim();
}

/** Open the document belonging to this request beside its decisions, even on a thread with later reviews. */
export function reviewUrl(base: string, request: Request, messages: InboxMessage[]): string {
  const url = new URL(base);
  if (url.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new Error('Plannotator did not return a local Inbox address');
  }
  const hash = new URLSearchParams({ thread: request.review!.threadId! });
  const asked = messages.find((m) => m.id === request.review?.messageId);
  if (asked) {
    hash.set('msg', asked.id);
    const documents = asked.attachments?.filter((file) => file.kind === 'markdown');
    const file = documents?.find((f) => f.name.startsWith(`Step-${request.stepIndex}-`))
      ?? documents?.find((f) => f.name === 'Decision.md');
    if (file) {
      hash.set('file', file.id);
      hash.set('view', 'side');
    }
  }
  url.hash = hash.toString();
  return url.href;
}

export function createReviewInbox(project: string): ReviewInbox {
  // Rails owns these sessions. A CLI launched by a dev terminal must not inherit that agent's identity.
  const env: NodeJS.ProcessEnv = { PLANNOTATOR_BROWSER: 'none', PATH: `${process.env.PATH}:${homedir()}/.local/bin` };
  for (const key of ['HOME', 'USER', 'TMPDIR', 'LANG', 'XDG_DATA_HOME', 'XDG_CONFIG_HOME', 'PLANNOTATOR_DATA_DIR']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  function cli(args: string[], payload?: object): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = execFile('plannotator', ['inbox', ...args], {
        cwd: project, env, timeout: 15_000, maxBuffer: 16 * 1024 * 1024,
      }, (err, stdout, stderr) => {
        if (err) reject(new Error(stderr.trim().slice(0, 400) || err.message));
        else resolve(stdout.trim());
      });
      child.stdin?.on('error', (err: NodeJS.ErrnoException) => { if (err.code !== 'EPIPE') reject(err); });
      child.stdin?.end(payload && JSON.stringify(payload));
    });
  }
  async function call(request: Request, action: string, payload: object) {
    const output = await cli(['call', '--session', `rails-${request.id}`, action, '-'], payload);
    return JSON.parse(output);
  }
  async function readThread(request: Request): Promise<{ url?: string; messages: InboxMessage[] }> {
    const result = await call(request, 'read_thread', { thread_id: request.review!.threadId, format: 'full' });
    if (!Array.isArray(result.thread?.messages)) throw new Error('Inbox did not return thread messages');
    return { url: result.url, messages: result.thread.messages };
  }
  return {
    async publish(run, request, files) {
      const blocks = (request.questions ?? [request]).map((q) => [
        q.options.length ? ':::question' : ':::question-text', oneLine(q.title), '',
        ...q.options.map((label) => `- [ ] ${oneLine(label)}`), ':::',
      ].join('\n'));
      const thread = request.review?.replyTo;
      const result = await call(request, 'send_message', {
        subject: oneLine(`${run.context.name} · ${request.title}`),
        body: [`**${oneLine(request.stepName)}** · ${oneLine(run.workflow.name)}`,
          ...files.map((file) => `[${path.basename(file)}](<${file}>)`), ...blocks].join('\n\n'),
        attachments: files, project_path: project, idempotency_key: request.id,
        ...(thread ? { reply_to: thread } : { thread: `Rails ${run.id}` }),
      });
      if (!result.thread_id || !result.message_id) throw new Error('Inbox did not return a thread and message ID');
      return { threadId: result.thread_id, messageId: result.message_id };
    },
    async read(request) {
      return (await readThread(request)).messages;
    },
    async withdraw(request, keys) {
      await call(request, 'send_message', {
        reply_to: request.review!.messageId, supersedes: keys,
        body: `This request was ${request.status} in Rails.`, idempotency_key: `${request.id}-closed`,
      });
    },
    async url(request) {
      const thread = await readThread(request);
      return reviewUrl(thread.url ?? await cli(['--background']), request, thread.messages);
    },
  };
}

// Review files live outside the shared artifacts folder, which later steps can rewrite.
// Publish the complete directory at once. Every retry, including after a crash, sees the same bytes.
export async function snapshotReview(run: Run, request: Request, store: Store): Promise<string[]> {
  const stepDir = store.stepDir(run.id, request.stepIndex);
  const dest = path.join(stepDir, 'review');
  const files = async () => (await readdir(dest)).sort().map((name) => path.join(dest, name));
  try { return await files(); } catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err; }
  await mkdir(stepDir, { recursive: true });
  const temp = await mkdtemp(path.join(stepDir, '.review-'));
  try {
    const record = run.history[request.stepIndex];
    const dir = store.artifactsDir(run.id);
    const message = record.messageArtifact ? await readFile(path.join(dir, record.messageArtifact), 'utf8') : '';
    await writeFile(path.join(temp, 'Decision.md'), decisionBrief(message) || request.title);
    const plan = request.document ?? record.report?.vars.plan ?? record.context.vars.plan;
    if (plan) {
      const name = path.basename(plan);
      const registered = run.current.artifacts.some((a) => a.name === name);
      if (!registered || path.resolve(dir, plan) !== path.join(dir, name) || !/\.(md|markdown)$/i.test(name)) {
        if (request.document) throw new Error('The review document must be a registered Markdown artifact of this run');
      } else {
        const src = await open(path.join(dir, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          if (!(await src.stat()).isFile()) throw new Error('The review document must be a regular file');
          await writeFile(path.join(temp, `Step-${request.stepIndex}-${name}`), await src.readFile());
        } finally { await src.close(); }
      }
    }
    await rename(temp, dest);
    return await files();
  } finally { await rm(temp, { recursive: true, force: true }); }
}

/** One read may contain earlier revisions and replies to other branches in the same thread. */
export function reviewResponse(request: Request, messages: InboxMessage[]): AnswerInput | undefined {
  const asked = messages.find((m) => m.id === request.review?.messageId);
  const questions = asked?.questions?.filter((q) => !q.attachment && q.kind !== 'action') ?? [];
  const expected = request.questions ?? [request];
  if (questions.length !== expected.length || questions.some((q) =>
    !['sent', 'closed'].includes(q.state) || !q.sent_reply_id || !q.answer)) return;
  if (questions.some((q) => q.answer?.skipped)) {
    throw new Error('A decision was skipped. Answer the request in Rails to continue.');
  }

  const ids = new Set(questions.map((q) => q.sent_reply_id));
  const replies = messages.filter((m) => m.author.kind === 'person' && (ids.has(m.id) || m.reply_to === asked!.id));
  if (!questions.every((q) => replies.some((m) => m.id === q.sent_reply_id))) return;
  const text = replies.map((m) => m.body).join('\n\n').trim();
  if (request.questions) return { text };
  const q = questions[0];
  const answer = q.answer!;
  // Preserve the existing answer contract for scripts. Only unwrap the stock, answer-only
  // reply. Keep the full reply whenever it has additional words or file annotations.
  const parts = text.split('\n\n');
  const onlyAnswer = parts.length === 4 && parts[0] === 'Answered 1 question.' &&
    parts[1] === '## Answers to your questions' && parts[2] === '1 of 1 question answered.' &&
    parts[3].startsWith('### Q1.') && !answer.note && !answer.other;
  if (!request.options.length) {
    const bare = answer.text?.trim();
    const expectedBody = bare?.split('\n').map((line) => `> ${line}`).join('\n');
    return { text: onlyAnswer && bare && parts[3].endsWith('\n' + expectedBody) ? bare : text };
  }
  if (request.purpose === 'quota') return quotaResponse(request, q, text, parts, onlyAnswer);
  const selected = answer.selected[0];
  const unique = q.choices.filter((c) => c.label === selected).length === 1;
  let index = unique && q.choices.length === request.options.length ? q.choices.findIndex((c) => c.label === selected) : -1;
  if (index < 0 && answer.other) index = request.options.findIndex((o) => /^other\b/i.test(o));
  // "Other" with no matching option is the user's own answer: the full reply, with no option.
  if (index < 0 && answer.other?.trim()) return { text };
  if (index < 0 || !request.options[index]) {
    throw new Error('This question requires one of the offered choices. Answer it in Rails to continue.');
  }
  return { option: request.options[index], text: isStockReply(parts, onlyAnswer, selected) ? '' : text };
}

function isStockReply(parts: string[], onlyAnswer: boolean, label: string): boolean {
  return onlyAnswer && parts[3].split('\n').length === 2 && parts[3].endsWith(`\nAnswer: ${label}`);
}

function quotaResponse(request: Request, q: InboxQuestion, text: string, parts: string[], onlyAnswer: boolean): AnswerInput {
  const { selected, other } = q.answer!;
  const labels = q.choices.map((c) => c.label);
  const offered = labels.length === request.options.length && labels.every((label, i) => label === request.options[i]);
  if (!offered || selected.length !== 1 || !labels.includes(selected[0]) || other?.trim()) {
    throw new Error(`Choose exactly one of ${request.options.join(', ')}. Answer it in Rails to continue.`);
  }
  return { option: selected[0], text: isStockReply(parts, onlyAnswer, selected[0]) ? '' : text };
}

export async function syncReview(run: Run, request: Request, store: Store, inbox: ReviewInbox): Promise<AnswerInput | undefined> {
  const review = request.review ??= {};
  if (!review.messageId) {
    if (request.status !== 'open') { review.settled = true; return; }
    const files = request.purpose === 'quota' ? [] : await snapshotReview(run, request, store);
    Object.assign(review, await inbox.publish(run, request, files));
    return;
  }
  const messages = await inbox.read(request);
  if (request.status === 'open') return reviewResponse(request, messages);
  const questions = messages.find((m) => m.id === review.messageId)?.questions ?? [];
  const open = questions.filter((q) => q.state === 'open' || q.state === 'picked');
  if (open.length) await inbox.withdraw(request, open.map((q) => `${review.messageId}/${q.key}`));
  review.settled = true;
}
