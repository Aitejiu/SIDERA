import { useEffect, useRef, useState, type DragEvent } from 'react';
import { Upload } from 'lucide-react';

export function FileDropOverlay() {
  return (
    <div className="file-drop-overlay" role="status" aria-live="polite">
      <div className="file-drop-overlay__card">
        <Upload size={28} aria-hidden="true" />
        <strong>释放文件以添加附件</strong>
        <span>文本或 PNG 会加入当前待发送草稿</span>
      </div>
    </div>
  );
}

function hasFilePayload(event: DragEvent<HTMLElement>): boolean {
  return Array.from(event.dataTransfer?.types ?? []).includes('Files');
}

export interface FileDropZone {
  readonly active: boolean;
  readonly handlers: {
    readonly onDragEnter: (event: DragEvent<HTMLElement>) => void;
    readonly onDragOver: (event: DragEvent<HTMLElement>) => void;
    readonly onDragLeave: (event: DragEvent<HTMLElement>) => void;
    readonly onDrop: (event: DragEvent<HTMLElement>) => void;
  };
}

/** Depth-counted Files-only drop zone that resets on drop, blur and dragend. */
export function useFileDropZone(
  enabled: boolean,
  onFiles: (files: readonly File[]) => void | Promise<void>
): FileDropZone {
  const [active, setActive] = useState(false);
  const depthRef = useRef(0);
  const onFilesRef = useRef(onFiles);
  onFilesRef.current = onFiles;

  const reset = () => {
    depthRef.current = 0;
    setActive(false);
  };

  useEffect(() => {
    if (!enabled) {
      reset();
      return;
    }
    window.addEventListener('blur', reset);
    window.addEventListener('dragend', reset);
    return () => {
      window.removeEventListener('blur', reset);
      window.removeEventListener('dragend', reset);
    };
  }, [enabled]);

  return {
    active: enabled && active,
    handlers: {
      onDragEnter: (event) => {
        if (!enabled || !hasFilePayload(event)) return;
        event.preventDefault();
        depthRef.current += 1;
        setActive(true);
      },
      onDragOver: (event) => {
        if (!enabled || !hasFilePayload(event)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'copy';
      },
      onDragLeave: (event) => {
        if (!enabled || !hasFilePayload(event)) return;
        depthRef.current = Math.max(0, depthRef.current - 1);
        if (depthRef.current === 0) setActive(false);
      },
      onDrop: (event) => {
        if (!hasFilePayload(event)) return;
        const handledByInner = event.defaultPrevented;
        if (!handledByInner) event.preventDefault();
        const files = [...(event.dataTransfer?.files ?? [])];
        reset();
        if (!enabled || handledByInner) return;
        if (files.length > 0) void onFilesRef.current(files);
      }
    }
  };
}
