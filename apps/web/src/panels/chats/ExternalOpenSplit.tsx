import * as React from 'react';
import { ChevronDown } from 'lucide-react';
import type { LocalAppDescriptor } from '../../shared/types';

export interface ExternalOpenSplitProps {
  readonly preferredApp: LocalAppDescriptor | null;
  readonly apps: readonly LocalAppDescriptor[];
  readonly menuOpen: boolean;
  readonly onMenuOpenChange: (open: boolean) => void;
  readonly onOpen: (app: LocalAppDescriptor) => void;
  readonly disabled?: boolean;
  readonly prefix?: string;
  readonly menuAriaLabel: string;
  readonly menuLabel: string;
}

export function ExternalOpenSplit(props: ExternalOpenSplitProps): React.ReactElement | null {
  if (!props.preferredApp || props.apps.length === 0) return null;
  const preferred = props.preferredApp;
  return (
    <div className="external-open-split">
      <button
        type="button"
        className="btn ghost sm"
        aria-label={`在 ${preferred.name} 打开`}
        disabled={props.disabled}
        onClick={() => props.onOpen(preferred)}
      >
        {props.prefix ?? ''}在 {preferred.name} 打开
      </button>
      <button
        type="button"
        className="btn ghost sm external-open-caret"
        aria-label={props.menuAriaLabel}
        aria-expanded={props.menuOpen}
        disabled={props.disabled}
        onClick={() => props.onMenuOpenChange(!props.menuOpen)}
      >
        <ChevronDown size={12} aria-hidden="true" />
      </button>
      {props.menuOpen ? (
        <div className="external-open-menu" role="menu" aria-label={props.menuLabel}>
          {props.apps.map((app) => (
            <button
              key={app.id}
              type="button"
              role="menuitem"
              className="context-menu-item"
              onClick={() => {
                props.onMenuOpenChange(false);
                props.onOpen(app);
              }}
            >
              {app.name}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
