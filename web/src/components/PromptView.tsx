import { useMemo } from 'react';
import { api } from '../api';
import { splitPromptSections } from '../format';
import { useLoad } from '../hooks/useLoad';
import { ErrorBanner } from './ErrorBanner';

/** The prompt an agent step was sent, from the prompt route, shown section by section. */
export function PromptView({ runId, index }: { runId: string; index: number }) {
  const { data, error } = useLoad(() => api.stepPrompt(runId, index), [runId, index]);
  const sections = useMemo(() => (data ? splitPromptSections(data.text) : []), [data]);

  if (error) return <ErrorBanner error={error} />;
  if (!data) return <p className="muted">Loading prompt...</p>;
  if (sections.length === 0) return <p className="muted">(empty prompt)</p>;
  return (
    <div className="prompt-view">
      {sections.map((section, i) => (
        <section key={i} className="prompt-section">
          {section.heading && <h4>{section.heading}</h4>}
          <pre className="message">{section.body || '(empty)'}</pre>
        </section>
      ))}
    </div>
  );
}
