import { createContext, useContext } from 'react';
import type { StepRunState } from './convert';

/**
 * Display state shared by all step nodes of one canvas. Kept out of node data so the
 * node array stays stable while the initial step or run progress changes.
 */
export interface FlowDisplay {
  initialStepId: string | null;
  /** Present on the run page only. */
  runStates?: Record<string, StepRunState>;
}

export const FlowDisplayContext = createContext<FlowDisplay>({ initialStepId: null });

export function useFlowDisplay(): FlowDisplay {
  return useContext(FlowDisplayContext);
}
