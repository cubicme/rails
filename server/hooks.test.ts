import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { runDetached } from './hooks';

const roots: string[] = [];
after(async () => {
  await Promise.all(roots.map((r) => rm(r, { recursive: true, force: true })));
});

async function waitForFile(file: string, timeoutMs = 5000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const text = await readFile(file, 'utf8');
      if (text.endsWith('\n')) return text;
    } catch {
      // not written yet
    }
    if (Date.now() > deadline) throw new Error(`${file} was not written within ${timeoutMs}ms`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

test('runDetached runs the command with bash and the given environment, without waiting for it', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'hooks-test-'));
  roots.push(root);
  const out = path.join(root, 'env.txt');
  const returned = runDetached(`sleep 0.1; printf '%s|%s\\n' "$WF_REQUEST_ID" "$WF_REQUEST_TITLE" > "${out}"`, {
    WF_REQUEST_ID: 'q1',
    WF_REQUEST_TITLE: "Does it work? It's on 'main'",
  });
  assert.equal(returned, undefined);
  assert.equal(await waitForFile(out), "q1|Does it work? It's on 'main'\n");
});

test('a failing command is logged and never throws', async () => {
  const errors: unknown[][] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => void errors.push(args);
  try {
    runDetached('exit 3', {});
    const deadline = Date.now() + 5000;
    while (errors.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
  } finally {
    console.error = original;
  }
  assert.equal(errors.length, 1);
  assert.match(String(errors[0][0]), /hook exited 3: exit 3/);
});
