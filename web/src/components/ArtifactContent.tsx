import type { ReactNode } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

/** How an artifact's text is shown: rendered markdown, or verbatim text. */
export type ArtifactFormat = 'markdown' | 'text';

/** The format of an artifact, from its file name. */
export function artifactFormat(name: string): ArtifactFormat {
  return /\.(md|markdown)$/i.test(name) ? 'markdown' : 'text';
}

const RENDERERS: Record<ArtifactFormat, (text: string) => ReactNode> = {
  // react-markdown builds React elements and leaves raw HTML as text, so nothing in an artifact runs.
  markdown: (text) => (
    <div className="markdown">
      {text ? <ReactMarkdown remarkPlugins={[remarkGfm]}>{text}</ReactMarkdown> : <p className="muted">(empty)</p>}
    </div>
  ),
  text: (text) => <pre className="message">{text || '(empty)'}</pre>,
};

/** An artifact's loaded text, shown in `format`. */
export function ArtifactContent({ text, format }: { text: string; format: ArtifactFormat }) {
  return <>{RENDERERS[format](text)}</>;
}
