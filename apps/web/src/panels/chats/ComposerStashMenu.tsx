import * as React from 'react';
import { Archive, ChevronDown, RotateCcw } from 'lucide-react';

export interface ComposerStashMenuProps {
  readonly stash: readonly string[];
  readonly currentText: string;
  readonly onStash: () => void;
  readonly onRestore: (index: number) => void;
  readonly onClear?: () => void;
}

export function ComposerStashMenu(props: ComposerStashMenuProps): React.ReactElement {
  const [open, setOpen] = React.useState(false);
  const rootRef = React.useRef<HTMLDivElement | null>(null);

  React.useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  return (
    <div className="stash-menu" ref={rootRef}>
      <button
        type="button"
        className="btn ghost sm"
        aria-expanded={open}
        aria-haspopup="menu"
        onClick={() => setOpen((previous) => !previous)}
      >
        <Archive size={13} aria-hidden="true" />
        草稿暂存箱 (Stash){props.stash.length > 0 ? ` · ${props.stash.length}` : ''}
        <ChevronDown size={12} aria-hidden="true" />
      </button>
      {open ? (
        <div className="stash-popover" role="dialog" aria-label="草稿暂存箱">
          <button
            type="button"
            className="btn subtle sm block"
            disabled={props.currentText.trim().length === 0}
            onClick={() => {
              props.onStash();
              setOpen(false);
            }}
          >
            暂存当前草稿
          </button>
          {props.stash.length === 0 ? (
            <span className="small muted">暂存栈为空。暂存后可随时恢复。</span>
          ) : (
            <div className="col">
              {props.stash.map((entry, index) => (
                <div className="stash-entry" key={`${index}-${entry.slice(0, 12)}`}>
                  <span className="truncate small">{entry.slice(0, 80) || '（空草稿）'}</span>
                  <button
                    type="button"
                    className="btn ghost sm"
                    onClick={() => {
                      props.onRestore(index);
                      setOpen(false);
                    }}
                  >
                    <RotateCcw size={12} aria-hidden="true" />
                    恢复
                  </button>
                </div>
              ))}
            </div>
          )}
          {props.onClear && props.stash.length > 0 ? (
            <button
              type="button"
              className="btn ghost sm"
              onClick={() => props.onClear?.()}
            >
              清空暂存栈
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
