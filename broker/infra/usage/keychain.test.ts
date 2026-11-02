import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createKeychain, keychainServiceFor, type RunFile } from './keychain';

const SECRET = '{"claudeAiOauth":{"accessToken":"sk-test-secret-token","expiresAt":1893456000000}}';

/** A `security` that fails like a promisified execFile: exit code and stderr on the error. */
function failing(code: number | string, stderr: string, stdout = SECRET): RunFile {
  return async () => {
    throw Object.assign(new Error(`Command failed: security find-generic-password\n${stderr}\n${stdout}`), {
      code,
      stdout,
      stderr,
    });
  };
}

test('the default login uses the plain service, a CLAUDE_CONFIG_DIR login the hashed one', () => {
  assert.equal(keychainServiceFor(undefined), 'Claude Code-credentials');
  assert.equal(keychainServiceFor('/Users/cubicme/.claude-personal'), 'Claude Code-credentials-09dfd4c9');
  assert.match(keychainServiceFor('/Users/test/.claude-other'), /^Claude Code-credentials-[0-9a-f]{8}$/);
  assert.notEqual(keychainServiceFor('/Users/test/.claude-other'), keychainServiceFor('/Users/test/.claude-other/'));
});

test('the keychain asks security for the password of the service and trims it', async () => {
  const calls: { file: string; args: string[]; signal: AbortSignal }[] = [];
  const signal = new AbortController().signal;
  const keychain = createKeychain({
    run: async (file, args, s) => {
      calls.push({ file, args, signal: s });
      return `${SECRET}\n`;
    },
  });

  assert.equal(await keychain.read('Claude Code-credentials-09dfd4c9', signal), SECRET);
  assert.deepEqual(calls, [
    { file: 'security', args: ['find-generic-password', '-s', 'Claude Code-credentials-09dfd4c9', '-w'], signal },
  ]);
});

test("a failing command gives the first line of stderr, never the service's contents", async () => {
  const keychain = createKeychain({
    run: failing(44, '\nsecurity: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.\nmore'),
  });

  await assert.rejects(keychain.read('Claude Code-credentials', new AbortController().signal), (err: Error) => {
    assert.equal(
      err.message,
      'read keychain: security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.',
    );
    assert.ok(!err.message.includes('sk-test-secret-token'));
    return true;
  });
});

test('a failing command without stderr gives its exit code', async () => {
  const keychain = createKeychain({ run: failing(51, '') });

  await assert.rejects(keychain.read('Claude Code-credentials', new AbortController().signal), {
    message: 'read keychain: exit code 51',
  });
});

test('a missing security command gives the spawn error code', async () => {
  const keychain = createKeychain({ run: failing('ENOENT', '', '') });

  await assert.rejects(keychain.read('Claude Code-credentials', new AbortController().signal), {
    message: 'read keychain: ENOENT',
  });
});

test('an aborted read says so', async () => {
  const controller = new AbortController();
  const keychain = createKeychain({
    run: (_file, _args, signal) =>
      new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('The operation was aborted')))),
  });

  const read = keychain.read('Claude Code-credentials', controller.signal);
  controller.abort();

  await assert.rejects(read, { message: 'read keychain: aborted' });
});
