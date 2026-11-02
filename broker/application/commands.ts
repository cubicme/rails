// The model and effort flags each harness kind wants in {model_args}. Pure; the only place that
// knows a CLI's flag names. Values are single-quoted for bash, so a model id can never add a flag.

import type { Effort, HarnessKind } from '../../shared/broker';

/** Single-quoted bash word: nothing inside is expanded. */
export function singleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

type Flags = (harnessModel: string, effort: Effort | undefined) => string[];

const FLAGS: Record<HarnessKind, Flags> = {
  claude: (model, effort) => [
    '--model',
    singleQuote(model),
    ...(effort ? ['--effort', effort] : []),
  ],
  codex: (model, effort) => [
    '-m',
    singleQuote(model),
    ...(effort ? ['-c', singleQuote(`model_reasoning_effort="${effort}"`)] : []),
  ],
  pi: (model, effort) => [
    '--model',
    singleQuote(model),
    ...(effort ? ['--thinking', effort] : []),
  ],
};

/**
 * The text for {model_args}: the harness's model flag with `harnessModel`, then its effort flag when
 * `effort` is given. The model is always passed, so a runner never falls back to the CLI's own default.
 */
export function modelArgs(kind: HarnessKind, harnessModel: string, effort: Effort | undefined): string {
  return FLAGS[kind](harnessModel, effort).join(' ');
}
