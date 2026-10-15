import { useRef, useState } from 'react';

/** Inline code with a copy button. Falls back to selecting the text when the clipboard API is unavailable. */
export function CopyText({ text }: { text: string }) {
  const [label, setLabel] = useState('Copy');
  const codeRef = useRef<HTMLElement>(null);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setLabel('Copied');
    } catch {
      if (codeRef.current) window.getSelection()?.selectAllChildren(codeRef.current);
      setLabel('Selected, press Ctrl/Cmd+C');
    }
    window.setTimeout(() => setLabel('Copy'), 2000);
  };

  return (
    <span className="copy-text">
      <code ref={codeRef}>{text}</code>
      <button type="button" className="small" onClick={copy}>
        {label}
      </button>
    </span>
  );
}
