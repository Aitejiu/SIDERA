import { Fragment, type ReactNode } from 'react';
import { ArrowLeft, ChevronRight } from 'lucide-react';
import { Pop } from './core';

export interface LevelTrailBack {
  readonly label?: ReactNode;
  readonly ariaLabel?: string;
  readonly title?: string;
  readonly className?: string;
  readonly onClick: () => void;
}

export interface LevelTrailAncestor {
  readonly key?: string;
  readonly label: ReactNode;
  readonly ariaLabel?: string;
  readonly title?: string;
  readonly className?: string;
  readonly mid?: boolean;
  readonly onClick: () => void;
}

export interface LevelTrailProps {
  readonly ariaLabel: string;
  readonly className?: string;
  readonly as?: 'nav' | 'div';
  readonly back?: LevelTrailBack;
  readonly ancestors?: readonly LevelTrailAncestor[];
  readonly current: ReactNode;
  readonly currentClassName?: string;
  readonly currentTitle?: string;
  readonly endSlot?: ReactNode;
  readonly olClassName?: string;
  readonly foldable?: boolean;
}

export function LevelTrail({
  ariaLabel,
  className = '',
  as = 'nav',
  back,
  ancestors = [],
  current,
  currentClassName = '',
  currentTitle,
  endSlot,
  olClassName = '',
  foldable = true
}: LevelTrailProps) {
  const lastAncestor = ancestors.length - 1;
  const isMid = (item: LevelTrailAncestor, index: number) =>
    item.mid === true || (foldable && ancestors.length > 1 && index < lastAncestor);
  const midCount = ancestors.filter(isMid).length;
  const firstVisibleIndex = ancestors.findIndex((item, index) => !isMid(item, index));
  const list: ReactNode[] = [];
  if (back) {
    list.push(
      <li key="level-back" className="levelItem levelBackItem">
        <button
          type="button"
          className={'levelBack' + (back.className ? ' ' + back.className : '')}
          aria-label={back.ariaLabel || (typeof back.label === 'string' ? back.label : '返回')}
          title={back.title || back.ariaLabel}
          onClick={back.onClick}
        >
          <ArrowLeft aria-hidden="true" />
          {back.label !== undefined && <span className="levelBackLabel">{back.label}</span>}
        </button>
      </li>
    );
  }
  if (foldable && midCount > 0) {
    const firstKept = firstVisibleIndex === -1 ? ancestors.length : firstVisibleIndex;
    if (firstKept > 0) {
      list.push(
        <li key="level-more" className="levelItem levelMoreItem">
          <ChevronRight className="levelSep" aria-hidden="true" />
          <Pop
            width={240}
            button={
              <button type="button" className="levelMore" aria-label="完整路径" title="完整路径">
                …
              </button>
            }
          >
            {(close: () => void) => (
              <div className="levelMoreList">
                {ancestors.map((item, index) => (
                  <button
                    key={item.key ?? index}
                    type="button"
                    aria-label={item.ariaLabel}
                    onClick={() => {
                      close();
                      item.onClick();
                    }}
                  >
                    <span className="cut">{item.label}</span>
                  </button>
                ))}
              </div>
            )}
          </Pop>
        </li>
      );
    }
  }
  ancestors.forEach((item, index) => {
    const mid = foldable && isMid(item, index);
    list.push(
      <li
        key={item.key ?? `level-ancestor-${index}`}
        className={'levelItem levelAncestorItem' + (mid ? ' levelMid' : '')}
      >
        <ChevronRight className="levelSep" aria-hidden="true" />
        <button
          type="button"
          className={'levelAncestor' + (item.className ? ' ' + item.className : '')}
          aria-label={item.ariaLabel}
          title={item.title || (typeof item.label === 'string' ? item.label : undefined)}
          onClick={item.onClick}
        >
          {item.label}
        </button>
      </li>
    );
  });
  list.push(
    <li key="level-current" className="levelItem levelCurrentItem">
      <ChevronRight className="levelSep" aria-hidden="true" />
      <span
        className={'levelCurrent' + (currentClassName ? ' ' + currentClassName : '')}
        aria-current="page"
        title={currentTitle || (typeof current === 'string' ? current : undefined)}
      >
        {current}
      </span>
    </li>
  );
  if (endSlot !== undefined && endSlot !== null) {
    list.push(
      <li key="level-end" className="levelItem levelEndItem">
        {endSlot}
      </li>
    );
  }
  const inner = (
    <ol className={'levelList' + (olClassName ? ' ' + olClassName : '')}>
      {list.map((node, index) => (
        <Fragment key={index}>{node}</Fragment>
      ))}
    </ol>
  );
  if (as === 'div') {
    return (
      <div className={'levelTrail ' + className} role="navigation" aria-label={ariaLabel}>
        {inner}
      </div>
    );
  }
  return (
    <nav className={'levelTrail ' + className} aria-label={ariaLabel}>
      {inner}
    </nav>
  );
}
