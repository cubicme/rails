import { useEffect, useRef, type MouseEvent } from 'react';
import type { Artifact } from '../../../shared/types';
import { formatBytes } from '../format';
import { artifactFormat } from './ArtifactContent';
import { ArtifactText } from './ArtifactText';

interface Props {
  runId: string;
  artifact: Artifact;
  onClose: () => void;
}

/**
 * One run artifact in a large modal dialog; markdown is rendered. The native dialog brings the
 * backdrop, focus trap and Escape; Close and a click on the backdrop close it too.
 */
export function ArtifactModal({ runId, artifact, onClose }: Props) {
  const ref = useRef<HTMLDialogElement>(null);

  // Unmounting removes the dialog from the top layer; closing it there would fire onClose again.
  useEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, []);

  // The dialog's own box is all backdrop around its content, which fills it.
  const closeOnBackdrop = (event: MouseEvent<HTMLDialogElement>) => {
    if (event.target === event.currentTarget) onClose();
  };

  const { name, producedBy, bytes } = artifact;
  return (
    <dialog className="artifact-modal" ref={ref} onClose={onClose} onClick={closeOnBackdrop} aria-label={name}>
      <ArtifactText
        runId={runId}
        name={name}
        bytes={bytes}
        format={artifactFormat(name)}
        detail={
          <span className="muted">
            #{producedBy.stepIndex} {producedBy.stepName} · {formatBytes(bytes)}
          </span>
        }
        actions={
          <button type="button" className="small" onClick={onClose}>
            Close
          </button>
        }
      />
    </dialog>
  );
}
