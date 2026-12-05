import { useMemo } from 'react';

import {
  buildSplitDiffRows,
  parseUnifiedDiffLines,
  type DiffRenderedLine
} from './diffUtils.js';

export type DiffViewLayout = 'unified' | 'split';

export interface UnifiedDiffViewProps {
  readonly patch: string;
  readonly layout?: DiffViewLayout;
  readonly filePath?: string;
}

function lineSign(kind: DiffRenderedLine['kind']): string {
  if (kind === 'add') return '+';
  if (kind === 'del') return '-';
  if (kind === 'context') return ' ';
  return '';
}

export function UnifiedDiffView({
  patch,
  layout = 'unified',
  filePath
}: UnifiedDiffViewProps) {
  const lines = useMemo(() => parseUnifiedDiffLines(patch), [patch]);
  const splitRows = useMemo(
    () => (layout === 'split' ? buildSplitDiffRows(lines) : []),
    [layout, lines]
  );

  if (lines.length === 0) {
    return <p className="diff-view__empty">暂无可显示的文本差异。</p>;
  }

  if (layout === 'split') {
    return (
      <div
        className="diff-view diff-view--split"
        role="region"
        aria-label={filePath ? `${filePath} 双栏对比` : '双栏代码对比'}
      >
        <table className="diff-table diff-table--split">
          <colgroup>
            <col className="diff-col-gutter" />
            <col className="diff-col-code" />
            <col className="diff-col-gutter" />
            <col className="diff-col-code" />
          </colgroup>
          <tbody>
            {splitRows.map((row, index) => {
              if (row.kind === 'hunk' || row.kind === 'meta') {
                return (
                  <tr key={index} className={`diff-row diff-row--${row.kind}`}>
                    <td className="diff-cell__hunk" colSpan={4}>
                      <code>{row.hunkText}</code>
                    </td>
                  </tr>
                );
              }
              return (
                <tr key={index} className="diff-row">
                  <td className={`diff-gutter diff-gutter--${row.leftKind} tabular-nums`}>
                    {row.leftLine ?? ''}
                  </td>
                  <td className={`diff-code diff-code--${row.leftKind}`}>
                    <code>{row.leftText}</code>
                  </td>
                  <td className={`diff-gutter diff-gutter--${row.rightKind} tabular-nums`}>
                    {row.rightLine ?? ''}
                  </td>
                  <td className={`diff-code diff-code--${row.rightKind}`}>
                    <code>{row.rightText}</code>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    );
  }

  return (
    <div
      className="diff-view diff-view--unified"
      role="region"
      aria-label={filePath ? `${filePath} 差异补丁` : '代码差异补丁'}
    >
      <table className="diff-table">
        <tbody>
          {lines.map((line, index) => {
            if (line.kind === 'hunk' || line.kind === 'meta') {
              return (
                <tr key={index} className={`diff-row diff-row--${line.kind}`}>
                  <td className="diff-cell__hunk" colSpan={3}>
                    <code>{line.content}</code>
                  </td>
                </tr>
              );
            }
            return (
              <tr key={index} className={`diff-row diff-row--${line.kind}`}>
                <td className="diff-gutter tabular-nums">{line.oldLine ?? ''}</td>
                <td className="diff-gutter tabular-nums">{line.newLine ?? ''}</td>
                <td className={`diff-code diff-code--${line.kind}`}>
                  <span className="diff-sign" aria-hidden="true">
                    {lineSign(line.kind)}
                  </span>
                  <code>{line.content}</code>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
