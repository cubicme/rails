import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { environment } from '../review-loop/build.mjs';
import { build as master, graph } from '../master-loop/build.mjs';
import { architect, adjudication, settlement } from './prompts.mjs';

const source = path => readFileSync(new URL(path, import.meta.url), 'utf8');
const body = [environment,source('../master-loop/branches.mjs'),source('architecture.mjs')].join('\n');
function shell(action) {
  return "set -euo pipefail\nnode --input-type=module - " + action + " <<'ARCHITECT_ACTION'\n" +
    body + '\nARCHITECT_ACTION\n';
}

export function build() {
  const wf = master();
  wf.name = 'Master Loop II';
  const { step, position, add, script, link, chain, unlink } = graph(wf);
  wf.variables.find(v => v.name === 'architect').description += ' Also provides fresh, advisory model reviews.';
  wf.variables.push({name:'work_architecture',type:'string',default:'',description:'Set by the workflow for the architect. Leave empty.'});
  function consultant(id,name,x,y) {
    add(id,name,x,y,{kind:'agent',effort:'high',ask:false,dispatch:architect,
      bindings:{model:'architect',cwd:'work_architecture'}});
  }
  function collector(id,name,x,y) {
    script(id,name,x,y,shell(id));
    const repair = 'correct-' + id;
    consultant(repair,'Correct architect report',x-1,y);
    link(id,repair,'CORRECT');
    link(repair,id);
  }

  // Both new and restored contested drafts use the same parallel challenge.
  for (const id of ['prepare','draft']) {
    unlink(id,'challenge');
    link(id,'planSetup','CHALLENGE');
  }
  unlink('challenge','challenged');
  script('planSetup','Pin architect checkout',3,-1,shell('planSetup'));
  add('planSplit','Review the proposed plan',3,-2,{kind:'split'});
  consultant('planArchitect','Test the proposed domain model',4,-3);
  add('planJoin','Join plan reviews',5,-2,{kind:'join'});
  collector('planCollect','Record model advice for settlement',6,-3);
  chain('planSetup','planSplit','challenge','planJoin','planCollect');
  chain('planSplit','planArchitect','planJoin');
  link('planCollect','challenged','PLAN');
  step('settle').dispatch += '\n\n' + settlement;

  // Always contribute exactly one arrival to the join, even on a clean first pass.
  script('architectureGate','Check for rework or concerns',4,1,shell('architectureGate'));
  consultant('architecture','Diagnose repeated failures in the model',3,1);
  script('architectureReady','Return architecture branch',2,1,
    'printf "Architecture review: %s\\n" "${WF_VAR_ARCHITECTURE_REASON:-skipped}"\n');
  link('roundSplit','architectureGate');
  link('architectureGate','architecture','CONSULT');
  link('architectureGate','architectureReady','SKIP');
  chain('architecture','architectureReady','roundJoin');
  unlink('gather','review');
  collector('collectArchitecture','Publish current model advice',0,3);
  link('gather','collectArchitecture','COLLECTED');
  link('collectArchitecture','review','REVIEW');
  link('collectArchitecture','final','BINDING');

  // An adjustment first proposed during adjudication needs no second split.
  // Let the existing controller run only when there is a completed decision.
  consultant('revisionArchitect','Examine the proposed plan revision',0,5);
  step('route').script = `set -euo pipefail
consider_architecture() {
${shell('consider')}
}
consultation=$(consider_architecture)
if [ -n "$consultation" ]; then
  printf "%s\\n" "$consultation"
  exit 0
fi
${step('route').script}`;
  link('route','revisionArchitect','CONSULT');
  link('revisionArchitect','collectArchitecture');
  link('route','review','REVIEW');
  link('route','final','BINDING');
  for (const id of ['review','final']) step(id).dispatch += '\n\n' + adjudication;
  step('implement').dispatch += '\nFollow the reviewer’s decisions and owner replies. Recheck the relevant invariant at the real callers. Architect reports are advice. Build only accepted changes and raise contrary evidence through concerns.';

  for (const [id,x,y] of [
    ['challenge',4,-2],['challenged',6,-2],['settle',6,-1],['settled',5,0],
    ['correct-inspect',1,2],['correct-focused',-1,4],
    ['review',0,4],['route',1,5],
  ]) step(id).position = position(x,y);
  return wf;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) console.log(JSON.stringify(build(),null,2));
