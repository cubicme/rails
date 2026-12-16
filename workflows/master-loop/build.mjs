import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { build as reviewLoop, environment } from '../review-loop/build.mjs';
import { dispatch } from './prompts.mjs';

const source = path => readFileSync(new URL(path, import.meta.url), 'utf8');
const branches = source('branches.mjs');
const checks = [source('../review-loop/coverage.mjs'), source('evidence.mjs')].join('\n');
function shell(action) {
  const body = action === 'openPanel' || action === 'publishPanel'
    ? 'panelFiles(' + (action === 'openPanel') + ');' : checks;
  return "set -euo pipefail\nnode --input-type=module - " + action + " <<'MASTER_ACTION'\n" +
    [environment,branches,body,'MASTER_ACTION',''].join('\n');
}

// Both versions extend a fresh graph. No step definition is shared across builds.
export function graph(wf) {
  const step = id => wf.steps.find(s => s.id === id);
  const position = (x,y) => ({x:300*x,y:165*y});
  const add = (id,name,x,y,spec) => wf.steps.push({id,name,position:position(x,y),model:'',dispatch:'',script:'', ...spec});
  const script = (id,name,x,y,body = shell(id)) => add(id,name,x,y,{kind:'script',script:body});
  function agent(id,name,x,y,model,worker = false) {
    add(id,name,x,y,{kind:'agent',effort:['analyst','tester'].includes(model) ? 'medium' : 'high',
      ask:false,dispatch:dispatch(id),bindings:{model,...(worker && {cwd:'work_' + id})}});
    if (worker) wf.variables.push({name:'work_' + id,type:'string',default:'',description:'Set by the workflow for ' + id + '. Leave empty.'});
  }
  function link(from,to,label) {
    wf.edges.push({id:[from,to,label].filter(Boolean).join('-'),from,to,
      rule:label ? {kind:'outcome',label} : {kind:'always'}});
  }
  function chain(...ids) {
    for (let i = 1; i < ids.length; i++) link(ids[i - 1],ids[i]);
  }
  function unlink(from,to) {
    const edge = wf.edges.find(e => e.from === from && e.to === to);
    if (!edge) throw Error('Missing review loop edge ' + from + ' → ' + to);
    wf.edges.splice(wf.edges.indexOf(edge),1);
  }
  // Corrections go directly back to the collector. Returning to Join would
  // leave it waiting for a second arrival from each already-complete sibling.
  function correction(collector, role, x, y) {
    const id = 'correct-' + role;
    const {bindings,dispatch,effort} = step(role);
    add(id,'Correct ' + role + ' report',x,y,{kind:'agent',ask:false,bindings,dispatch,effort});
    link(collector,id,'CORRECT_' + role.toUpperCase());
    link(id,collector);
  }

  return { step, position, add, script, agent, link, chain, unlink, correction };
}

// Keep the original dispute controller, owner decisions, panel, standalone
// review, coverage gate and delivery policy in the snapshot.
export function build() {
  const wf = structuredClone(reviewLoop());
  wf.name = 'Master Loop I';
  const { step, position, add, script, agent, link, chain, unlink, correction } = graph(wf);
  wf.variables.splice(wf.variables.findIndex(v => v.name === 'wt_1'),0,
    {name:'analyst',type:'model',default:'gpt-6.2-sol',description:'Maps actual changes, dependencies and evidence to checks.'},
    {name:'tester',type:'model',default:'sonnet',description:'Runs focused tests and required project checks.'});
  for (const s of wf.steps) if (s.kind === 'agent') s.dispatch = dispatch(s.id);
  step('route').script = shell('guardRound') + step('route').script;
  step('checked').script = shell('guardFinal') + step('checked').script;
  step('review').name = 'Decide the round and update the plan';
  step('verify').name = 'Decide final verification';

  // Leave the panel's external report contract unchanged while isolating its inputs.
  unlink('panel','split');
  script('openPanel','Prepare private review folders',8,0);
  link('panel','openPanel','RUN');
  link('openPanel','split');
  step('collect').script = shell('publishPanel') + step('collect').script;

  unlink('implement','review');
  script('scope','Pin round changes and obligations',7,3);
  agent('impact','Map changed behavior to checks',6,3,'analyst');
  script('assign','Validate map and assign checks',5,3);
  add('roundSplit','Start parallel checks',4,3,{kind:'split'});
  agent('inspect','Inspect code and challenge assumptions',3,2,'reviewer',true);
  agent('focused','Check affected behavior',3,4,'tester',true);
  add('roundJoin','Join review and test results',2,3,{kind:'join'});
  script('gather','Record round evidence',1,3);
  chain('implement','scope','impact','assign');
  link('assign','impact','CORRECT_MAP');
  link('assign','roundSplit','READY');
  chain('roundSplit','inspect','roundJoin');
  chain('roundSplit','focused','roundJoin');
  link('roundJoin','gather');
  link('gather','review','COLLECTED');
  correction('gather','inspect',0,2);
  correction('gather','focused',0,4);

  unlink('pin','verify');
  unlink('inconclusive','verify');
  script('finalScope','Pin outstanding checks',10,6);
  agent('finalImpact','Plan final coverage and test gaps',10,7,'analyst');
  script('finalAssign','Assign final checks',10,8);
  add('finalSplit','Start final checks',9,8,{kind:'split'});
  agent('integration','Exercise the integrated change',8,7,'independent',true);
  agent('suite','Run required project checks',8,8,'tester',true);
  script('mutationGate','Check for unresolved test gaps',8,9,
    'if [ "$WF_VAR_MUTATION_COUNT" -gt 0 ]; then echo "OUTCOME: TEST"; else echo "OUTCOME: SKIP"; fi\n');
  agent('mutation','Challenge selected assertions',7,10,'independent',true);
  script('mutationReady','Return mutation summary',6,9,
    `set -eu
if [ "$WF_VAR_MUTATION_COUNT" -gt 0 ]; then
  echo "Mutation targets assigned: $WF_VAR_MUTATION_COUNT. The collector validates the worker report."
else
  echo 'No unresolved mutation targets.'
fi\n`);
  add('finalJoin','Join final results',5,8,{kind:'join'});
  script('finalGather','Record final evidence',4,8);
  chain('pin','finalScope','finalImpact','finalAssign');
  link('finalAssign','finalImpact','CORRECT_MAP');
  link('finalAssign','finalSplit','READY');
  link('inconclusive','finalScope','RETRY');
  chain('finalSplit','integration','finalJoin');
  chain('finalSplit','suite','finalJoin');
  link('finalSplit','mutationGate');
  link('mutationGate','mutation','TEST');
  link('mutationGate','mutationReady','SKIP');
  chain('mutation','mutationReady','finalJoin','finalGather');
  link('finalGather','verify','COLLECTED');
  correction('finalGather','integration',4,7);
  correction('finalGather','suite',5,7);
  correction('finalGather','mutation',4,9);

  for (const [id,x,y] of [
    ['lap',7,1],['implement',7,2],['review',1,4],['route',1,5],['opinion',2,5],
    ['opinionReady',3,5],['final',4,5],['rework',7,5],['split',9,0],
    ['designSeat',10,-1],['behaviorSeat',10,1],['join',11,0],['collect',12,0],
    ['engineering',12,-1],['verdict',12,-2],['guide',11,-2],['done',10,-2],
    ['reconcile',12,2],['clean',10,3],['pin',10,5],['verify',3,8],
    ['checked',2,8],['report',1,8],['deliver',0,8],['inconclusive',3,10],
  ]) step(id).position = position(x,y);
  return wf;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) console.log(JSON.stringify(build(),null,2));
