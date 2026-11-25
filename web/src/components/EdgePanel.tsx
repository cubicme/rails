import { Fragment, useState } from 'react';
import type { EdgeRule } from '../../../shared/types';
import { makeRule, RULE_KINDS, ruleOutcome, type RuleKind, type TransitionEdge } from '../flow/convert';

interface Props {
  edge: TransitionEdge;
  fromName: string;
  toName: string;
  onChange: (rule: EdgeRule) => void;
  onDelete: () => void;
}

/** When each rule kind is taken, following the Fsm rules documented on EdgeRule. */
const RULE_HELP: Record<RuleKind, string> = {
  always: "Taken whatever the outcome. The step's only edge apart from error. Every edge of a split is always.",
  outcome: 'Taken when the step reports OUTCOME: <label> (trimmed, case-insensitive).',
  fallback: 'Taken when the reported outcome matches no outcome edge of the step.',
  error: 'Taken when the agent or script exits non-zero. Checked before every other rule.',
};

export function EdgePanel({ edge, fromName, toName, onChange, onDelete }: Props) {
  const rule = edge.data?.rule ?? makeRule('always');
  // Remembers the label while another kind is selected, so switching back restores it.
  const [label, setLabel] = useState(ruleOutcome(rule));

  const changeKind = (kind: RuleKind) => onChange(makeRule(kind, label));
  const changeLabel = (value: string) => {
    setLabel(value);
    onChange(makeRule('outcome', value));
  };

  return (
    <aside className="side-panel">
      <h3>Transition</h3>
      <p className="muted">
        {fromName} &rarr; {toName}
      </p>
      <label className="field">
        <span>Taken when</span>
        <select value={rule.kind} onChange={(e) => changeKind(e.target.value as RuleKind)}>
          {RULE_KINDS.map((kind) => (
            <option key={kind} value={kind}>
              {kind}
            </option>
          ))}
        </select>
      </label>
      {rule.kind === 'outcome' && (
        <label className="field">
          <span>Outcome label</span>
          <input
            value={ruleOutcome(rule)}
            onChange={(e) => changeLabel(e.target.value)}
            placeholder="e.g. approved"
            spellCheck={false}
            autoFocus
          />
          <small className="help">
            The step must end with <code>OUTCOME: {ruleOutcome(rule).trim() || '<label>'}</code>. Labels are unique per
            step, ignoring case.
          </small>
        </label>
      )}
      <dl className="help-list">
        {RULE_KINDS.map((kind) => (
          <Fragment key={kind}>
            <dt className={kind === rule.kind ? 'current' : undefined}>{kind}</dt>
            <dd className={kind === rule.kind ? 'current' : undefined}>{RULE_HELP[kind]}</dd>
          </Fragment>
        ))}
      </dl>
      <div className="panel-actions">
        <button type="button" className="danger" onClick={onDelete}>
          Delete transition
        </button>
      </div>
    </aside>
  );
}
