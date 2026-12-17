import { readFileSync } from 'node:fs';
import { environment } from '../review-loop/build.mjs';

export const source = file => readFileSync(new URL(file, import.meta.url), 'utf8');
export const coverage = source('../review-loop/coverage.mjs');
export const integrity = [environment,source('integrity.mjs')].join('\n');

export function script(action,...sources) {
  return ['set -euo pipefail',"node --input-type=module - " + action + " <<'WORKFLOW_JS'",
    ...sources,'WORKFLOW_JS',''].join('\n');
}

export const checked = script('checked',integrity,coverage,source('checked.mjs'));

// Select shared helpers at build time. Preserve the earlier installed definitions,
// including their original routing and retry behaviour, byte for byte.
export function section(code, start, end) {
  const from = start ? code.indexOf(start) : 0;
  const to = end ? code.indexOf(end,from) : code.length;
  if (from < 0 || to <= from) throw Error('Missing workflow source section ' + start + ' / ' + end);
  return code.slice(from,to);
}

const branches = source('../master-loop/branches.mjs');
const workers = section(branches,null,'// Keep the original panel contract');
const checks = source('../master-loop/evidence.mjs');
const arch = source('../master-loop-ii/architecture.mjs');
const controls = source('control.mjs');
const runtime = source('../review-loop/runtime.mjs');
const legacyRetry = section(runtime,"    case 'inconclusive':","    case 'verdict':");

export function compose(step) {
  const {id} = step;
  if (id === 'checked') return checked;
  if (id === 'deliver') {
    // Render the verifier's handoff directly from the checked step in both
    // PRs and review dispositions, even when the reporter omits it.
    const body = "artifact('pr-body.md').trim()";
    const dispositions = "lines.join('\\n')";
    if (!step.script.includes(body) || !step.script.includes(dispositions)) throw Error('Missing delivery template');
    const note = " + (result.report.vars?.verification_note ? '\\n\\n' + result.report.vars.verification_note : '')";
    return step.script.replace(body, body + note).replace(dispositions, dispositions + note);
  }
  if (id === 'route') return script('guardRound',integrity,source('round.mjs')) + script(id,coverage,controls);
  if (id === 'next' || id === 'rework') return script(id,controls);
  if (['scope','finalScope','assign','finalAssign','gather','finalGather'].includes(id)) {
    const base = section(checks,null,'function assignments(');
    if (id === 'scope' || id === 'finalScope') return script(id,environment,workers,coverage,base,'scope(' + (id === 'finalScope') + ');');
    if (id === 'gather' || id === 'finalGather') return script(id,environment,workers,coverage,base,
      section(checks,'function correct(', 'function assign('),
      section(checks,'function collectResults()', 'function guard()'), 'collectResults();');
    let assign = section(checks,'function assignments(', 'function collectResults()');
    if (id === 'assign') {
      const jobs = "{inspect:['review'],focused:[]}";
      if (!assign.includes(jobs)) throw Error('Missing round jobs');
      assign = assign.replace(jobs,"{inspect:['review'],focused:[],comments:['audit']}");
    }
    return script(id,environment,workers,coverage,base,assign,'assign();');
  }
  const calls = {
    planSetup:"start('plan',v('source_sha'),'plan')", planCollect:'collect(true)',
    architectureGate:'roundGate()', collectArchitecture:'collect(false)',
  };
  if (Object.hasOwn(calls,id)) return script(id,environment,workers,
    section(arch,null,'// Runs before the existing controller'),calls[id] + ';');
  return step.script.replace(legacyRetry,'');
}
