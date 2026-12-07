import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { HarnessKind, Runner } from '../../shared/broker';
import type { AgentInvocation } from '../interfaces';
import { withClaudeStepEnvironment } from './claude';
import { withCodexStepEnvironment } from './codex';
import { createHarnessAdapters, renderCommand } from './index';

let tmp: string;
let inv: AgentInvocation;

beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'rails-harness-'));
  const stepDir = path.join(tmp, 'runs', 'r1', 'steps', '0');
  await mkdir(stepDir, { recursive: true });
  inv = {
    promptFile: path.join(stepDir, 'prompt.md'),
    logFile: path.join(stepDir, 'log.txt'),
    lastMessageFile: path.join(stepDir, 'last.md'),
    cwd: path.join(tmp, 'repo'),
  };
});

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

const harnesses = createHarnessAdapters();

/** A claude runner as the broker hands it out: batch driver, opus at high effort, the work login (no env). */
function claudeRunner(extra: Partial<Runner> = {}): Runner {
  return {
    assignmentId: 'asg-1',
    key: 'run-1/0',
    harness: 'claude',
    kind: 'claude',
    account: 'claude-work',
    model: 'opus',
    harnessModel: 'opus',
    effort: 'high',
    driver: 'batch',
    env: {},
    command: {
      run: 'claude -p {model_args} < "{prompt_file}"',
      resume: 'claude -p {model_args} --resume "{session}" < "{prompt_file}"',
    },
    modelArgs: "--model 'opus' --effort high",
    reason: 'preferred',
    assignedAt: '2026-11-02T10:00:00.000Z',
    ...extra,
  };
}

/** A codex runner: batch driver, gpt-6-astra at high effort, the ChatGPT login. */
function codexRunner(extra: Partial<Runner> = {}): Runner {
  return claudeRunner({
    harness: 'codex',
    kind: 'codex',
    account: 'chatgpt',
    model: 'gpt-6-astra',
    harnessModel: 'gpt-6-astra',
    command: {
      run: 'codex exec {model_args} - < "{prompt_file}"',
      resume: 'codex exec resume {model_args} "{session}" - < "{prompt_file}"',
    },
    modelArgs: `-m 'gpt-6-astra' -c 'model_reasoning_effort="high"'`,
    ...extra,
  });
}

/** Runs a rendered command the way run.sh does: lines of a bash script, followed by `after`. */
function runBash(command: string, after = '', env: NodeJS.ProcessEnv = process.env) {
  return spawnSync('bash', ['-c', `${command}\n${after}`], { encoding: 'utf8', env });
}

describe('renderCommand', () => {
  it('replaces every occurrence of every placeholder', () => {
    const out = renderCommand(
      `run < "{prompt_file}" | tee "{log_file}" -o "{last_message_file}" --cd "{cwd}" {model_args} && cat '{log_file}' '{cwd}'`,
      inv,
      "--model 'opus'",
      {},
    );
    assert.equal(
      out,
      `run < "${inv.promptFile}" | tee "${inv.logFile}" -o "${inv.lastMessageFile}" --cd "${inv.cwd}" --model 'opus' && cat '${inv.logFile}' '${inv.cwd}'`,
    );
  });

  it('inserts values verbatim, without $-pattern or recursive expansion', () => {
    const plain: AgentInvocation = { promptFile: '/p/my prompt', logFile: '/l/log', lastMessageFile: '/m/last', cwd: '/c' };
    assert.equal(
      renderCommand('"{prompt_file}" "{log_file}" "{last_message_file}" "{cwd}" {model_args}', plain, "'$&$1$$' {session} {cwd}", {}, 's'),
      `"/p/my prompt" "/l/log" "/m/last" "/c" '$&$1$$' {session} {cwd}`,
    );
  });

  it("refuses a path that could end the template's quotes or run a command, and keeps spaces", () => {
    const template = 'run < "{prompt_file}" | tee "{log_file}" -o "{last_message_file}" --cd "{cwd}"';
    const bad: [string, string][] = [
      ['/repo/$(touch pwned)', 'contains $'],
      ['/repo/$HOME', 'contains $'],
      ['/repo/`id`', 'contains a backtick'],
      ['/repo/a"b', 'contains a quote'],
      ["/repo/it's", 'contains a quote'],
      ['/repo/a\\b', 'contains a backslash'],
      ['/repo/a\nb', 'contains a newline'],
      ['/repo/a\rb', 'contains a newline'],
      ...[';', '&', '|', '<', '>', '(', ')', '{', '}', '*', '?', '[', ']', '~', '!', '#'].map(
        (c): [string, string] => [`/repo/a${c}b`, 'contains a shell character'],
      ),
      ['/tmp; printf INJECTED;#', 'contains a shell character'],
      ['~/repo', 'contains a shell character'],
    ];
    for (const field of ['promptFile', 'logFile', 'lastMessageFile', 'cwd'] as const) {
      const name = { promptFile: 'prompt_file', logFile: 'log_file', lastMessageFile: 'last_message_file', cwd: 'cwd' }[field];
      for (const [value, reason] of bad) {
        assert.throws(
          () => renderCommand(template, { ...inv, [field]: value }, '', {}),
          (err: Error) => err.message === `unsafe path for {${name}}: ${reason}`,
          `${field} ${JSON.stringify(value)}`,
        );
      }
    }
    // The adapters refuse it too, before any command exists.
    assert.throws(() => harnesses.get('claude').command({ ...inv, cwd: '/repo/$(id)' }, claudeRunner({ command: { run: 'cd "{cwd}" {model_args}' } })), /^Error: unsafe path for \{cwd\}: contains \$$/);
    assert.throws(() => harnesses.get('codex').command({ ...inv, promptFile: '/p/`id`' }, codexRunner()), /^Error: unsafe path for \{prompt_file\}: contains a backtick$/);

    // A single-quoted template: a quote in the path would end it, so it is refused there too.
    assert.throws(
      () => renderCommand(`cd '{cwd}' && run < '{prompt_file}'`, { ...inv, cwd: "/repo/x'; touch pwned; echo '" }, '', {}),
      /^Error: unsafe path for \{cwd\}: contains a quote$/,
    );
    assert.throws(
      () => harnesses.get('codex').command({ ...inv, logFile: "/l/it's.txt" }, codexRunner({ command: { run: `codex exec {model_args} | tee '{log_file}'` } })),
      /^Error: unsafe path for \{log_file\}: contains a quote$/,
    );

    const spaced: AgentInvocation = { promptFile: '/My Files/prompt.md', logFile: '/its logs/log.txt', lastMessageFile: '/a b/last.md', cwd: '/c d' };
    assert.equal(renderCommand(template, spaced, '', {}), `run < "/My Files/prompt.md" | tee "/its logs/log.txt" -o "/a b/last.md" --cd "/c d"`);
    assert.equal(renderCommand(`cd '{cwd}'`, spaced, '', {}), `cd '/c d'`);
  });

  it('refuses an unquoted path placeholder before any rendering', () => {
    for (const [template, name] of [
      ['cd {cwd}', '{cwd}'],
      ['run < {prompt_file}', '{prompt_file}'],
      ['run | tee "{log_file} x"', '{log_file}'],
      ['run -o "x{last_message_file}"', '{last_message_file}'],
      [`run "{prompt_file}' | tee '{log_file}"`, '{prompt_file}'],
      ['cd \\"{cwd}\\"', '{cwd}'],
      ['cat "$(cat {cwd})"', '{cwd}'],
      ['cd "{cwd}" && ls {cwd}', '{cwd}'],
    ]) {
      // Every value is unsafe too: the template is refused first, before any value is looked at.
      const unsafe: AgentInvocation = { promptFile: '/p/$(id)', logFile: '/l/$(id)', lastMessageFile: '/m/$(id)', cwd: '/c/$(id)' };
      assert.throws(
        () => renderCommand(template, unsafe, '', { 'not a name': 'x' }),
        (err: Error) => err.message === `template must quote ${name} ("${name}" or '${name}')`,
        template,
      );
    }
    assert.throws(
      () => harnesses.get('codex').command(inv, codexRunner({ command: { run: 'codex exec {model_args} --cd {cwd}' } })),
      /^Error: template must quote \{cwd\} \("\{cwd\}" or '\{cwd\}'\)$/,
    );
    assert.throws(
      () => harnesses.get('claude').resumeCommand(inv, claudeRunner({ command: { run: '', resume: 'claude {model_args} --resume "{session}" < {prompt_file}' } }), 'sess-1'),
      /^Error: template must quote \{prompt_file\}/,
    );
  });

  it('renders a path with spaces inside the quotes', async () => {
    const spaced = path.join(tmp, 'my  repo', 'run 1');
    await mkdir(spaced, { recursive: true });
    for (const run of [`cd "{cwd}" && pwd # {model_args}`, `cd '{cwd}' && pwd # {model_args}`]) {
      for (const kind of ['claude', 'codex'] as const) {
        const runner = (kind === 'claude' ? claudeRunner : codexRunner)({ command: { run } });
        const res = spawnSync('bash', ['-c', harnesses.get(kind).command({ ...inv, cwd: spaced }, runner)], { encoding: 'utf8', cwd: tmp });
        assert.equal(res.status, 0, res.stderr);
        assert.equal(res.stdout, `${spaced}\n`, `${kind}: ${run}`);
      }
    }
  });

  it('a quote in a comment cannot make an unquoted path look quoted: the path itself is refused', () => {
    // `# "` opens nothing (it is a comment), so ""{cwd}"" is really unquoted. The template passes the
    // "{x}" rule; the value is what is refused.
    const template = `# "\ncd ""{cwd}"" && run < "{prompt_file}" {model_args}`;
    const cwd = '/tmp; printf INJECTED;#';
    assert.throws(() => renderCommand(template, { ...inv, cwd }, '', {}), /^Error: unsafe path for \{cwd\}: contains a shell character$/);
    for (const kind of ['claude', 'codex'] as const) {
      const runner = (kind === 'claude' ? claudeRunner : codexRunner)({ command: { run: template } });
      assert.throws(() => harnesses.get(kind).command({ ...inv, cwd }, runner), /^Error: unsafe path for \{cwd\}: contains a shell character$/, kind);
    }
  });

  it('leaves unknown braces alone', () => {
    assert.equal(renderCommand('echo {other} ${HOME} "{cwd}"', inv, '', {}), `echo {other} \${HOME} "${inv.cwd}"`);
  });

  it('fills {session} only when a session is given', () => {
    assert.equal(renderCommand('x --resume "{session}" "{cwd}"', inv, '', {}), `x --resume "{session}" "${inv.cwd}"`);
    assert.equal(renderCommand('x --resume "{session}" "{cwd}"', inv, '', {}, 'sess-1'), `x --resume "sess-1" "${inv.cwd}"`);
  });

  it('exports the env on a line of its own before the command, every value single-quoted', () => {
    assert.equal(
      renderCommand('x "{cwd}"', inv, '', { CLAUDE_CONFIG_DIR: '/Users/me/.claude-personal', CODEX_HOME: "/it's here" }),
      `export CLAUDE_CONFIG_DIR='/Users/me/.claude-personal' CODEX_HOME='/it'\\''s here'\nx "${inv.cwd}"`,
    );
  });
});

describe('harness adapters', () => {
  it("`get('pi')` says there is no adapter yet; an unknown kind throws", () => {
    assert.equal(harnesses.get('claude').kind, 'claude');
    assert.equal(harnesses.get('codex').kind, 'codex');
    assert.throws(() => harnesses.get('pi'), /^Error: harness kind pi has no adapter yet$/);
    assert.throws(() => harnesses.get('gemini' as HarnessKind), /^Error: Unknown harness kind: gemini$/);
    assert.throws(() => harnesses.get('toString' as HarnessKind), /^Error: Unknown harness kind: toString$/);
  });

  it("a runner's command gets its model flags and runs under its account's env (CLAUDE_CONFIG_DIR inside the claude subshell)", () => {
    const personal = claudeRunner({ account: 'claude-personal', env: { CLAUDE_CONFIG_DIR: '/Users/me/.claude-personal' } });
    const claude = harnesses.get('claude').command(inv, personal);
    assert.equal(
      claude,
      withClaudeStepEnvironment(`export CLAUDE_CONFIG_DIR='/Users/me/.claude-personal'\nclaude -p --model 'opus' --effort high < "${inv.promptFile}"`, 'batch'),
    );
    const lines = claude.split('\n');
    assert.equal(lines[0], '(');
    assert.match(lines[1], /^unset /);
    assert.ok(lines.indexOf("export CLAUDE_CONFIG_DIR='/Users/me/.claude-personal'") > 1, 'the export comes after the unset');
    assert.equal(lines.at(-1), ')');

    const codex = harnesses.get('codex').command(inv, codexRunner({ env: { CODEX_HOME: '/Users/me/.codex-work', LANG: 'C' } }));
    assert.equal(
      codex,
      withCodexStepEnvironment(`export CODEX_HOME='/Users/me/.codex-work' LANG='C'\ncodex exec -m 'gpt-6-astra' -c 'model_reasoning_effort="high"' - < "${inv.promptFile}"`),
    );

    // Run it: the template sees the flags and the account's login; the rest of run.sh does not.
    const shown = claudeRunner({ env: personal.env, command: { run: `printf '%s\\n' "$CLAUDE_CONFIG_DIR" {model_args}` } });
    const res = runBash(harnesses.get('claude').command(inv, shown), 'echo "after=[$CLAUDE_CONFIG_DIR]"', { ...process.env, CLAUDE_CONFIG_DIR: '' });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout, '/Users/me/.claude-personal\n--model\nopus\n--effort\nhigh\nafter=[]\n');
  });

  it("a batch step cannot reach the tmux server its pane lives in; an interactive claude step keeps its pane", () => {
    // tmux sets both in every pane, and a client that finds TMUX ignores TMUX_TMPDIR: a step that stops
    // "its own" tmux server would stop the one that holds the run.
    const inPane = { ...process.env, TMUX: '/tmp/tmux-501/default,1,0', TMUX_PANE: '%3' };
    const show = { run: `printf '%s\\n' "tmux=[$TMUX] pane=[$TMUX_PANE]" {model_args} >/dev/null; echo "tmux=[$TMUX] pane=[$TMUX_PANE]"` };
    const batch = [
      harnesses.get('claude').command(inv, claudeRunner({ command: show })),
      harnesses.get('codex').command(inv, codexRunner({ command: show })),
    ];
    for (const command of batch) {
      const res = runBash(command, '', inPane);
      assert.equal(res.status, 0, res.stderr);
      assert.equal(res.stdout, 'tmux=[] pane=[]\n');
    }
    const interactive = runBash(harnesses.get('claude').command(inv, claudeRunner({ driver: 'interactive', command: show })), '', inPane);
    assert.equal(interactive.stdout, 'tmux=[/tmp/tmux-501/default,1,0] pane=[%3]\n');
  });

  it('a runner without env gets no export line', () => {
    assert.equal(harnesses.get('claude').command(inv, claudeRunner()), withClaudeStepEnvironment(`claude -p --model 'opus' --effort high < "${inv.promptFile}"`, 'batch'));
    const codex = harnesses.get('codex').command(inv, codexRunner());
    assert.equal(codex, withCodexStepEnvironment(`codex exec -m 'gpt-6-astra' -c 'model_reasoning_effort="high"' - < "${inv.promptFile}"`));
    assert.doesNotMatch(codex, /^export /m);
    assert.equal(
      harnesses.get('codex').resumeCommand(inv, codexRunner(), 'thread-1'),
      withCodexStepEnvironment(`codex exec resume -m 'gpt-6-astra' -c 'model_reasoning_effort="high"' "thread-1" - < "${inv.promptFile}"`),
    );
  });

  it('a resume command continues the session only when the runner has a resume template and the session is a safe token', () => {
    const claude = harnesses.get('claude');
    const codex = harnesses.get('codex');
    const env = { CLAUDE_CONFIG_DIR: '/Users/me/.claude-personal' };
    assert.equal(
      claude.resumeCommand(inv, claudeRunner({ env }), 'sess-1_A'),
      withClaudeStepEnvironment(
        `export CLAUDE_CONFIG_DIR='/Users/me/.claude-personal'\nclaude -p --model 'opus' --effort high --resume "sess-1_A" < "${inv.promptFile}"`,
        'batch',
      ),
    );
    assert.equal(
      codex.resumeCommand(inv, codexRunner(), '0f1e2d3c-aaaa-bbbb'),
      withCodexStepEnvironment(`codex exec resume -m 'gpt-6-astra' -c 'model_reasoning_effort="high"' "0f1e2d3c-aaaa-bbbb" - < "${inv.promptFile}"`),
    );

    // No resume template: the harness cannot continue a session with this driver.
    const runOnly = { run: 'claude -p {model_args} < "{prompt_file}"' };
    assert.equal(claude.resumeCommand(inv, claudeRunner({ command: runOnly }), 'sess-1'), undefined);
    assert.equal(codex.resumeCommand(inv, codexRunner({ command: { run: 'codex exec {model_args}' } }), 'thread-1'), undefined);

    for (const bad of ['abc;rm', '', 'a b', '$(id)', 'a"b', '../x', 'x\ny']) {
      assert.equal(claude.resumeCommand(inv, claudeRunner(), bad), undefined, bad);
      assert.equal(codex.resumeCommand(inv, codexRunner(), bad), undefined, bad);
    }
  });

  it("a template without {model_args} is refused because the runner's model would be lost", () => {
    const claude = harnesses.get('claude');
    const codex = harnesses.get('codex');
    const noArgs = { run: 'claude -p < "{prompt_file}"', resume: 'claude -p --resume "{session}" < "{prompt_file}"' };
    assert.throws(
      () => claude.command(inv, claudeRunner({ command: noArgs })),
      /^Error: claude batch command has no \{model_args\} placeholder, so the runner's model cannot be applied$/,
    );
    assert.throws(
      () => claude.resumeCommand(inv, claudeRunner({ command: noArgs }), 'sess-1'),
      /^Error: claude batch resume command has no \{model_args\} placeholder, so the runner's model cannot be applied$/,
    );
    assert.throws(
      () => claude.command(inv, claudeRunner({ driver: 'interactive', command: { run: 'claude-step "{prompt_file}"' } })),
      /^Error: claude interactive command has no \{model_args\} placeholder/,
    );
    assert.throws(
      () => codex.command(inv, codexRunner({ command: { run: 'codex exec - < "{prompt_file}"' } })),
      /^Error: codex batch command has no \{model_args\} placeholder/,
    );
    // Nothing to lose: a runner without model args renders a template without the placeholder.
    assert.equal(codex.command(inv, codexRunner({ modelArgs: '', command: { run: 'codex exec' } })), withCodexStepEnvironment('codex exec'));
  });

  it('an env value with a quote cannot break out of the export', () => {
    const marker = path.join(tmp, 'pwned');
    const value = `it's'; touch "${marker}"; echo '$(touch "${marker}")\`touch "${marker}"\`\nnext line`;
    for (const kind of ['claude', 'codex'] as const) {
      const runner = (kind === 'claude' ? claudeRunner : codexRunner)({ env: { NOTE: value }, command: { run: `printf '%s' "$NOTE" # {model_args}` } });
      const res = runBash(harnesses.get(kind).command(inv, runner));
      assert.equal(res.status, 0, res.stderr);
      assert.equal(res.stdout, value, kind);
      assert.equal(existsSync(marker), false, `${kind}: the value ran no command`);
    }
  });

  it('an env name that is not a plain variable name is refused', () => {
    for (const name of ['A;touch x', 'lower', '1ABC', 'A B', 'A=B', '']) {
      assert.throws(() => harnesses.get('codex').command(inv, codexRunner({ env: { [name]: 'v' } })), /runner env has an invalid variable name/, name);
      assert.throws(() => harnesses.get('claude').command(inv, claudeRunner({ env: { [name]: 'v' } })), /runner env has an invalid variable name/, name);
    }
  });
});

/** The command templates of the shipped broker.json, read as plain JSON (rails never loads the broker's config). */
interface ShippedHarness {
  kind: HarnessKind;
  drivers: Record<string, { command: string; resume?: string }>;
}
const shipped = (JSON.parse(readFileSync(new URL('../../broker.json', import.meta.url), 'utf8')) as { harnesses: Record<string, ShippedHarness> })
  .harnesses;

describe('the shipped broker.json templates', () => {
  const session = '0f1e2d3c-aaaa-bbbb';
  const MODEL_ARGS: Record<string, string> = {
    claude: "--model 'opus' --effort high",
    codex: `-m 'gpt-6-astra' -c 'model_reasoning_effort="high"'`,
  };

  /** A runner for every driver of every shipped claude or codex harness. */
  function shippedRunners(): Runner[] {
    const runners: Runner[] = [];
    for (const [id, harness] of Object.entries(shipped)) {
      if (harness.kind !== 'claude' && harness.kind !== 'codex') continue;
      for (const [driver, templates] of Object.entries(harness.drivers)) {
        runners.push(claudeRunner({ harness: id, kind: harness.kind, driver: driver as Runner['driver'], command: { run: templates.command, resume: templates.resume }, modelArgs: MODEL_ARGS[harness.kind] }));
      }
    }
    return runners;
  }

  it('all quote their path placeholders', () => {
    const templates = Object.values(shipped).flatMap((h) => Object.values(h.drivers).flatMap((d) => [d.command, d.resume ?? '']));
    assert.ok(templates.length >= 6);
    for (const template of templates) assert.doesNotThrow(() => renderCommand(template, inv, '', {}, 'sess-1'), template);
  });

  it('render a normal path with spaces under every template', () => {
    const spaced: AgentInvocation = {
      promptFile: '/Users/me/My Projects/data/runs/r 1/steps/0/prompt.md',
      logFile: '/Users/me/My Projects/data/runs/r 1/steps/0/log.txt',
      lastMessageFile: '/Users/me/My Projects/data/runs/r 1/steps/0/last.md',
      cwd: '/Users/me/My Projects/repo',
    };
    const runners = shippedRunners();
    assert.ok(runners.length >= 3);
    for (const runner of runners) {
      const adapter = harnesses.get(runner.kind);
      for (const cmd of [adapter.command(spaced, runner), adapter.resumeCommand(spaced, runner, session)]) {
        assert.ok(cmd !== undefined, `${runner.harness} ${runner.driver}`);
        assert.ok(cmd.includes(`"${spaced.promptFile}"`), cmd);
        assert.ok(cmd.includes(`"${spaced.logFile}"`), cmd);
        assert.doesNotMatch(cmd, /\{(prompt_file|log_file|last_message_file|cwd|model_args|session)\}/);
      }
    }
  });

  it('render with the runner model, the session and no placeholders left over', () => {
    const runners = shippedRunners();
    assert.ok(runners.some((r) => r.kind === 'claude' && r.driver === 'interactive'));
    assert.ok(runners.some((r) => r.kind === 'codex'));
    for (const runner of runners) {
      const adapter = harnesses.get(runner.kind);
      const run = adapter.command(inv, runner);
      const resume = adapter.resumeCommand(inv, runner, session);
      assert.ok(resume !== undefined, `${runner.harness} ${runner.driver} continues a session`);
      assert.ok(resume.includes(`"${session}"`));
      for (const cmd of [run, resume]) {
        assert.ok(cmd.includes(runner.modelArgs), cmd);
        assert.ok(cmd.includes(`"${inv.promptFile}"`), cmd);
        assert.doesNotMatch(cmd, /\{(prompt_file|log_file|last_message_file|cwd|model_args|session)\}/);
        assert.doesNotMatch(cmd, /(^|[;&|]\s*)cd\s/m);
      }
    }
  });

  it('keep the shapes the claude and codex adapters read back', () => {
    const runners = shippedRunners();
    const [claudeBatch, claudeInteractive, codexBatch] = [
      runners.find((r) => r.harness === 'claude' && r.driver === 'batch')!,
      runners.find((r) => r.harness === 'claude' && r.driver === 'interactive')!,
      runners.find((r) => r.harness === 'codex' && r.driver === 'batch')!,
    ];
    const claude = harnesses.get('claude');
    const codex = harnesses.get('codex');
    assert.match(
      claude.command(inv, claudeBatch),
      /^claude -p --output-format stream-json --verbose --model 'opus' --effort high < "[^"]+" \| tee "[^"]+"\n\)$/m,
    );
    assert.match(
      claude.resumeCommand(inv, claudeBatch, session) ?? '',
      /^claude -p --output-format stream-json --verbose --model 'opus' --effort high --resume "0f1e2d3c-aaaa-bbbb" < "[^"]+" \| tee "[^"]+"\n\)$/m,
    );
    assert.equal(
      claude.command(inv, claudeInteractive),
      withClaudeStepEnvironment(`claude-step "${inv.promptFile}" "${inv.lastMessageFile}" "${inv.logFile}" --model 'opus' --effort high`, 'interactive'),
    );
    assert.match(
      claude.resumeCommand(inv, claudeInteractive, session) ?? '',
      /^claude-step "[^"]+" "[^"]+" "[^"]+" --model 'opus' --effort high --resume "0f1e2d3c-aaaa-bbbb"\n\)$/m,
    );
    const codexRun = codex.command(inv, codexBatch);
    assert.ok(codexRun.includes(`exec --skip-git-repo-check --json -m 'gpt-6-astra' -c 'model_reasoning_effort="high"' -o "${inv.lastMessageFile}"`));
    assert.ok(codexRun.includes(`< "${inv.promptFile}"`));
    assert.ok(codexRun.includes(`tee "${inv.logFile}"`));
    assert.match(
      codex.resumeCommand(inv, codexBatch, session) ?? '',
      /^codex --no-daemon exec resume --skip-git-repo-check --json -m 'gpt-6-astra' -c 'model_reasoning_effort="high"' -o "[^"]+" "0f1e2d3c-aaaa-bbbb" - < "[^"]+" 2>&1 \| tee "[^"]+"\n\)$/m,
    );
  });
});
