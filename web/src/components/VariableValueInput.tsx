import type { Catalog } from '../../../shared/broker';
import type { Step, VariableDef } from '../../../shared/types';
import { variableOptions } from '../../../shared/variables';
import { EMPTY_CATALOG } from '../hooks/useCatalog';

interface Props {
  variable: VariableDef;
  value: string;
  /** The broker's catalog; undefined while loading or when it failed. */
  catalog: Catalog | undefined;
  /** The workflow's steps; choices are narrowed to what the steps binding the variable accept. */
  steps: Step[];
  onChange: (value: string) => void;
  id?: string;
}

/**
 * A textarea for string variables (they may hold a script or a dispatch), a select of valid values for the others.
 * An enum's choices are its own options, so its select does not wait for the catalog.
 * A boolean is a checkbox; its value is the text 'true' or 'false'.
 */
export function VariableValueInput({ variable, value, catalog, steps, onChange, id }: Props) {
  if (variable.type === 'string') {
    const script = steps.some((s) => s.kind === 'script' && s.bindings?.script === variable.name);
    return (
      <textarea
        id={id}
        className={script ? 'mono' : undefined}
        rows={Math.min(12, Math.max(2, value.split('\n').length))}
        spellCheck={!script}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    );
  }
  if (variable.type === 'boolean') {
    return <input id={id} type="checkbox" checked={value === 'true'} onChange={(e) => onChange(String(e.target.checked))} />;
  }
  const options = variableOptions(variable, { steps }, catalog ?? EMPTY_CATALOG);
  const groups = [...new Set(options.map((o) => o.group))];
  const known = options.some((o) => o.value === value);
  return (
    <select id={id} value={value} disabled={!catalog && variable.type !== 'enum'} onChange={(e) => onChange(e.target.value)}>
      {!known && <option value={value}>{value || '(none)'} (not available)</option>}
      {groups.map((group) =>
        group === undefined ? (
          options
            .filter((o) => o.group === undefined)
            .map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))
        ) : (
          <optgroup key={group} label={group}>
            {options
              .filter((o) => o.group === group)
              .map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
          </optgroup>
        ),
      )}
    </select>
  );
}
