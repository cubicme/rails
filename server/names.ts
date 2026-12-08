// Names derived from a step: its label `<index>-<slug(name)>` names both the step's tmux
// window and its message artifact, so a window and the report it produced read alike.

/** Lower-cased, every run of characters outside [a-z0-9] becomes one `-`, leading/trailing `-` trimmed. */
export function slug(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'step';
}

/** A step's label, `<index>-<slug(stepName)>`, for example `1-planning`. */
export function stepLabel(index: number, stepName: string): string {
  return `${index}-${slug(stepName)}`;
}

/** File name of the artifact holding a step's final message. */
export function messageArtifactName(index: number, stepName: string): string {
  return `${stepLabel(index, stepName)}.md`;
}

const MAX_TOOL_SLUG = 60;

export function callResultName(index: number, tool: string, attempt = 1): string {
  const base = `${index}-${slug(tool).slice(0, MAX_TOOL_SLUG).replace(/-+$/, '')}.result`;
  return attempt > 1 ? `${base}-${attempt}.md` : `${base}.md`;
}
