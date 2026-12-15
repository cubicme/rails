import {
  Background,
  Controls,
  MiniMap,
  ReactFlow,
  ReactFlowProvider,
  useEdgesState,
  useNodesState,
  useReactFlow,
  type Connection,
  type EdgeChange,
  type NodeChange,
} from '@xyflow/react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import type { BindableStepField, EdgeRule, VariableDef, Workflow } from '../../../shared/types';
import { validateWorkflow } from '../../../shared/validate';
import { api, errorMessage } from '../api';
import { EdgePanel } from '../components/EdgePanel';
import { ErrorBanner } from '../components/ErrorBanner';
import { StepPanel } from '../components/StepPanel';
import { ToolPanel, toolSideOf, type ToolSide } from '../components/ToolPanel';
import { VariablesPanel } from '../components/VariablesPanel';
import { extractVariable, renameVariable } from '../flow/bindings';
import {
  connectionToEdge,
  flowToWorkflowInput,
  newStepNode,
  nodeToStep,
  removeSteps,
  setEdgeRule,
  updateNodeData,
  workflowToFlow,
  type TransitionEdge,
  type StepNode,
  type StepNodeData,
} from '../flow/convert';
import { defaultEdgeOptions, edgeTypes, fitViewOptions, nodeTypes, viewportGestures } from '../flow/flowConfig';
import { FlowDisplayContext, type FlowDisplay } from '../flow/FlowDisplayContext';
import { useCatalog } from '../hooks/useCatalog';
import { useUnsavedChangesGuard } from '../hooks/useUnsavedChangesGuard';
import { newId } from '../ids';

/** Route id of a workflow that has not been created yet; the first save POSTs it. */
const NEW_ID = 'new';
const NODE_WIDTH = 180;
const NODE_HEIGHT = 64;

const EDITING_NODE_CHANGES = new Set(['position', 'remove', 'add', 'replace']);
const EDITING_EDGE_CHANGES = new Set(['remove', 'add', 'replace']);

export default function WorkflowEditorPage() {
  const { id = NEW_ID } = useParams();
  return (
    <ReactFlowProvider>
      <WorkflowEditor routeId={id} />
    </ReactFlowProvider>
  );
}

function WorkflowEditor({ routeId }: { routeId: string }) {
  const navigate = useNavigate();
  const { screenToFlowPosition } = useReactFlow<StepNode, TransitionEdge>();
  const canvasRef = useRef<HTMLDivElement>(null);
  /** Set right after the first save of a new workflow, so the route change does not reload it. */
  const createdIdRef = useRef<string | null>(null);

  const [workflowId, setWorkflowId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string>();
  const [name, setName] = useState('');
  const [version, setVersion] = useState<number | null>(null);
  const [initialStepId, setInitialStepId] = useState<string | null>(null);
  const [variables, setVariables] = useState<VariableDef[]>([]);
  const [toolSide, setToolSide] = useState<ToolSide>(() => toolSideOf(null));
  const [nodes, setNodes, applyNodeChanges] = useNodesState<StepNode>([]);
  const [edges, setEdges, applyEdgeChanges] = useEdgesState<TransitionEdge>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const { catalog, error: catalogError } = useCatalog();

  // Edit revisions: the editor is dirty while it holds edits the last successful save did not include.
  const revRef = useRef(0);
  const [rev, setRev] = useState(0);
  const [savedRev, setSavedRev] = useState(0);
  const dirty = rev !== savedRev;
  const { bypassNext } = useUnsavedChangesGuard(dirty);

  const markDirty = useCallback(() => {
    revRef.current += 1;
    setRev(revRef.current);
    setNotice(undefined);
  }, []);

  const applyWorkflow = useCallback(
    (wf: Workflow | null) => {
      const graph = wf ? workflowToFlow(wf) : { nodes: [], edges: [] };
      setWorkflowId(wf?.id ?? null);
      setName(wf?.name ?? 'Untitled workflow');
      setVersion(wf?.version ?? null);
      setInitialStepId(wf?.initialStepId ?? null);
      setVariables(wf?.variables ?? []);
      setToolSide(toolSideOf(wf));
      setNodes(graph.nodes);
      setEdges(graph.edges);
      setRev(revRef.current);
      setSavedRev(revRef.current);
    },
    [setNodes, setEdges],
  );

  useEffect(() => {
    if (createdIdRef.current === routeId) {
      createdIdRef.current = null;
      return;
    }
    let cancelled = false;
    setLoading(true);
    setLoadError(undefined);
    setError(undefined);
    setNotice(undefined);
    if (routeId === NEW_ID) {
      applyWorkflow(null);
      setLoading(false);
      return;
    }
    api
      .getWorkflow(routeId)
      .then((wf) => {
        if (cancelled) return;
        applyWorkflow(wf);
        setLoading(false);
      })
      .catch((err) => {
        if (cancelled) return;
        setLoadError(errorMessage(err));
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [routeId, applyWorkflow]);

  // --- Canvas events -------------------------------------------------------

  const onNodesChange = useCallback(
    (changes: NodeChange<StepNode>[]) => {
      applyNodeChanges(changes);
      const removed = changes.flatMap((c) => (c.type === 'remove' ? [c.id] : []));
      if (removed.length > 0) setInitialStepId((cur) => (cur && removed.includes(cur) ? null : cur));
      if (changes.some((c) => EDITING_NODE_CHANGES.has(c.type))) markDirty();
    },
    [applyNodeChanges, markDirty],
  );

  const onEdgesChange = useCallback(
    (changes: EdgeChange<TransitionEdge>[]) => {
      applyEdgeChanges(changes);
      if (changes.some((c) => EDITING_EDGE_CHANGES.has(c.type))) markDirty();
    },
    [applyEdgeChanges, markDirty],
  );

  const onConnect = useCallback(
    (connection: Connection) => {
      // Select the new transition so its rule can be set right away.
      const sourceKind = nodes.find((n) => n.id === connection.source)?.data.kind;
      setEdges((es) => {
        const edge = connectionToEdge(connection, newId(), es, sourceKind);
        if (!edge) return es;
        return [...es.map((e) => (e.selected ? { ...e, selected: false } : e)), { ...edge, selected: true }];
      });
      setNodes((ns) => ns.map((n) => (n.selected ? { ...n, selected: false } : n)));
      markDirty();
    },
    [nodes, setEdges, setNodes, markDirty],
  );

  // --- Toolbar and panel actions ------------------------------------------

  const addStep = () => {
    const rect = canvasRef.current?.getBoundingClientRect();
    const center = rect
      ? screenToFlowPosition({ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 })
      : { x: 0, y: 0 };
    const offset = (nodes.length % 5) * 24;
    const node = newStepNode(
      newId(),
      { x: center.x - NODE_WIDTH / 2 + offset, y: center.y - NODE_HEIGHT / 2 + offset },
      nodes.map((n) => n.data.name),
    );
    setNodes((ns) => [...ns.map((n) => (n.selected ? { ...n, selected: false } : n)), { ...node, selected: true }]);
    setEdges((es) => es.map((e) => (e.selected ? { ...e, selected: false } : e)));
    if (nodes.length === 0) setInitialStepId(node.id);
    markDirty();
  };

  const updateStep = (id: string, patch: Partial<StepNodeData>) => {
    setNodes((ns) => updateNodeData(ns, id, patch));
    markDirty();
  };

  const deleteStep = (id: string) => {
    const graph = removeSteps({ nodes, edges }, [id]);
    setNodes(graph.nodes);
    setEdges(graph.edges);
    setInitialStepId((cur) => (cur === id ? null : cur));
    markDirty();
  };

  const setInitial = (id: string) => {
    setInitialStepId(id);
    markDirty();
  };

  const updateRule = (id: string, rule: EdgeRule) => {
    setEdges((es) => es.map((e) => (e.id === id ? setEdgeRule(e, rule) : e)));
    markDirty();
  };

  const changeVariables = (next: VariableDef[]) => {
    setVariables(next);
    markDirty();
  };

  const changeToolSide = (next: ToolSide) => {
    setToolSide(next);
    markDirty();
  };

  const commitVariableName = (index: number, name: string) => {
    const renamed = renameVariable({ variables, nodes }, index, name);
    if ('problem' in renamed) return renamed.problem;
    if (renamed.variables !== variables) {
      setVariables(renamed.variables);
      setNodes(renamed.nodes);
      markDirty();
    }
    return undefined;
  };

  const extractStepVariable = (id: string, field: BindableStepField) => {
    const graph = extractVariable({ variables, nodes }, id, field);
    if (graph.variables === variables) return;
    setVariables(graph.variables);
    setNodes(graph.nodes);
    markDirty();
  };

  const showVariables = () => {
    setNodes((ns) => ns.map((n) => (n.selected ? { ...n, selected: false } : n)));
    setEdges((es) => es.map((e) => (e.selected ? { ...e, selected: false } : e)));
  };

  const deleteEdge = (id: string) => {
    setEdges((es) => es.filter((e) => e.id !== id));
    markDirty();
  };

  const save = async () => {
    const trimmed = name.trim();
    if (!trimmed) {
      setError('The workflow needs a name.');
      return;
    }
    const input = { ...flowToWorkflowInput({ name: trimmed, initialStepId, variables, nodes, edges }), ...toolSide };
    const savingRev = revRef.current;
    setSaving(true);
    setError(undefined);
    try {
      const wf = workflowId
        ? await api.updateWorkflow(workflowId, input)
        : await api.createWorkflow(input);
      setWorkflowId(wf.id);
      setVersion(wf.version);
      setSavedRev(savingRev);
      setNotice(`Saved version ${wf.version}`);
      if (routeId !== wf.id) {
        createdIdRef.current = wf.id;
        bypassNext();
        navigate(`/workflows/${wf.id}`, { replace: true });
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  // --- Derived view state --------------------------------------------------

  const display = useMemo<FlowDisplay>(() => ({ initialStepId }), [initialStepId]);
  // The same rules the server applies on save. Without the catalog every model would look unknown,
  // so there are no warnings until it has loaded.
  const warnings = useMemo(
    () =>
      catalog
        ? validateWorkflow({ ...flowToWorkflowInput({ name, initialStepId, variables, nodes, edges }), ...toolSide }, catalog)
        : [],
    [catalog, name, initialStepId, variables, nodes, edges, toolSide],
  );
  const steps = useMemo(() => nodes.map(nodeToStep), [nodes]);
  const selectedNode = nodes.find((n) => n.selected);
  const selectedEdge = selectedNode ? undefined : edges.find((e) => e.selected);
  const stepName = (id: string) => nodes.find((n) => n.id === id)?.data.name || '(unnamed)';

  if (loadError) {
    return (
      <div className="page">
        <ErrorBanner error={loadError} />
        <Link to="/">Back to workflows</Link>
      </div>
    );
  }

  return (
    <div className="editor">
      <div className="toolbar">
        <Link to="/">Workflows</Link>
        <span className="muted">/</span>
        <input
          className="name-input"
          aria-label="Workflow name"
          placeholder="Workflow name"
          value={name}
          onChange={(e) => {
            setName(e.target.value);
            markDirty();
          }}
        />
        <span className="badge">{version === null ? 'not saved yet' : `v${version}`}</span>
        {dirty && <span className="badge warn">unsaved changes</span>}
        {notice && <span className="notice">{notice}</span>}
        <span className="spacer" />
        <button type="button" onClick={showVariables} disabled={loading}>
          Variables ({variables.length})
        </button>
        <button type="button" onClick={addStep} disabled={loading}>
          Add step
        </button>
        <button type="button" className="primary" onClick={save} disabled={saving || loading}>
          {saving ? 'Saving...' : 'Save'}
        </button>
      </div>
      <ErrorBanner error={error} onDismiss={() => setError(undefined)} />
      <ErrorBanner
        error={catalogError && `Could not read the models from the broker, so steps cannot be checked: ${catalogError}`}
      />
      {!loading && warnings.length > 0 && (
        <details className="warnings">
          <summary>
            {warnings.length} warning{warnings.length === 1 ? '' : 's'}
          </summary>
          <ul>
            {warnings.map((w, i) => (
              <li key={i}>{w}</li>
            ))}
          </ul>
        </details>
      )}
      <div className="editor-body">
        <div className="canvas" ref={canvasRef}>
          {loading ? (
            <p className="muted pad">Loading...</p>
          ) : (
            <FlowDisplayContext.Provider value={display}>
              <ReactFlow
                nodes={nodes}
                edges={edges}
                nodeTypes={nodeTypes}
                edgeTypes={edgeTypes}
                defaultEdgeOptions={defaultEdgeOptions}
                onNodesChange={onNodesChange}
                onEdgesChange={onEdgesChange}
                onConnect={onConnect}
                deleteKeyCode={['Backspace', 'Delete']}
                fitView
                fitViewOptions={fitViewOptions}
                {...viewportGestures}
              >
                <Background />
                <Controls />
                <MiniMap pannable zoomable />
              </ReactFlow>
            </FlowDisplayContext.Provider>
          )}
        </div>
        {selectedNode ? (
          <StepPanel
            key={selectedNode.id}
            node={selectedNode}
            catalog={catalog}
            variables={variables}
            isInitial={selectedNode.id === initialStepId}
            onChange={(patch) => updateStep(selectedNode.id, patch)}
            onExtract={(field) => extractStepVariable(selectedNode.id, field)}
            onSetInitial={() => setInitial(selectedNode.id)}
            onDelete={() => deleteStep(selectedNode.id)}
          />
        ) : selectedEdge ? (
          <EdgePanel
            key={selectedEdge.id}
            edge={selectedEdge}
            fromName={stepName(selectedEdge.source)}
            toName={stepName(selectedEdge.target)}
            onChange={(rule) => updateRule(selectedEdge.id, rule)}
            onDelete={() => deleteEdge(selectedEdge.id)}
          />
        ) : (
          <div className="side-column">
            <VariablesPanel
              variables={variables}
              catalog={catalog}
              steps={steps}
              onChange={changeVariables}
              onRename={commitVariableName}
            />
            <ToolPanel value={toolSide} onChange={changeToolSide} />
          </div>
        )}
      </div>
    </div>
  );
}
