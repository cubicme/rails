import type { Call, HoldQuestion, OpenCallView, Run, Tool, ToolView, Workflow } from './types';

export const MAX_CALL_DEPTH = 3;

/** A manually resumed child keeps its ancestry, but its original call has ended. */
export function activeCaller(run: Pick<Run, 'parent'>): Run['parent'] {
  return run.parent?.returned ? undefined : run.parent;
}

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

export function nestingProblem(run: Pick<Run, 'parent' | 'workflowId'>, tool: Pick<Tool, 'name' | 'workflowId'>): string | undefined {
  const chain = lineage(run);
  if (chain.length >= MAX_CALL_DEPTH) return `calls nest at most ${MAX_CALL_DEPTH} levels, and this run is level ${chain.length}`;
  if (chain.includes(tool.workflowId)) return `tool "${tool.name}" would call itself through the chain`;
  return undefined;
}

export function callableTools(run: Pick<Run, 'parent' | 'workflowId' | 'context'>): Tool[] {
  return (run.context.tools ?? []).filter((t) => nestingProblem(run, t) === undefined);
}

export function toolView(tool: Tool, workflow: Pick<Workflow, 'description' | 'variables' | 'outputs'>): ToolView {
  return {
    name: tool.name,
    description: workflow.description?.trim() ?? '',
    inputs: workflow.variables.filter((v) => !Object.hasOwn(tool.fixed, v.name)).map((v) => structuredClone(v)),
    outputs: (workflow.outputs ?? []).map((o) => ({ ...o })),
  };
}

export function holdQuestion(q: HoldQuestion): HoldQuestion {
  const questions = q.questions?.map((d) => ({ title: d.title, options: [...d.options] }));
  return { title: q.title, options: [...q.options], ...(questions ? { questions } : {}) };
}

export function openCalls(run: Pick<Run, 'calls'>): Call[] {
  return (run.calls ?? []).filter((c) => c.status === 'ready');
}

export function workingCalls(run: Pick<Run, 'calls'>): Call[] {
  return (run.calls ?? []).filter((c) => c.status === 'working');
}

export function openCallViews(run: Pick<Run, 'calls'>): OpenCallView[] {
  return openCalls(run).flatMap((c): OpenCallView[] =>
    c.result?.state === 'ready'
      ? [
          {
            id: c.id,
            tool: c.tool,
            input: { ...c.input },
            requestId: c.result.requestId,
            question: holdQuestion(c.result.question),
            outputs: { ...c.result.outputs },
            ...(c.result.messageArtifact !== undefined ? { messageArtifact: c.result.messageArtifact } : {}),
          },
        ]
      : [],
  );
}
