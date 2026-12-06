import type { Call, Run, Tool, ToolView, Workflow } from './types';

export const MAX_CALL_DEPTH = 3;

export function toolKey(name: string): string {
  return name.trim().toLowerCase();
}

export function findTool(tools: readonly Tool[] | undefined, name: string): Tool | undefined {
  const key = toolKey(name);
  return key ? tools?.find((t) => toolKey(t.name) === key) : undefined;
}

export function lineage(run: Pick<Run, 'parent' | 'workflowId'>): string[] {
  return [...(run.parent?.chain ?? []), run.workflowId];
}

export function callableTools(run: Pick<Run, 'parent' | 'workflowId' | 'context'>): Tool[] {
  const chain = lineage(run);
  if (chain.length >= MAX_CALL_DEPTH) return [];
  return (run.context.tools ?? []).filter((t) => !chain.includes(t.workflowId));
}

export function toolView(tool: Tool, workflow: Pick<Workflow, 'description' | 'variables' | 'outputs'>): ToolView {
  return {
    name: tool.name,
    description: workflow.description?.trim() ?? '',
    inputs: workflow.variables.filter((v) => !Object.hasOwn(tool.fixed, v.name)).map((v) => structuredClone(v)),
    outputs: (workflow.outputs ?? []).map((o) => ({ ...o })),
  };
}

export function openCalls(run: Pick<Run, 'calls'>): Call[] {
  return (run.calls ?? []).filter((c) => c.status === 'ready');
}

export function workingCalls(run: Pick<Run, 'calls'>): Call[] {
  return (run.calls ?? []).filter((c) => c.status === 'working');
}
