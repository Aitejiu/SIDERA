import * as React from 'react';

export function parseDiffCounts(diff: string): { readonly additions: number; readonly deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const line of diff.split('\n')) {
    if (line.startsWith('+') && !line.startsWith('+++')) additions += 1;
    else if (line.startsWith('-') && !line.startsWith('---')) deletions += 1;
  }
  return { additions, deletions };
}

export function DiffBlock(props: { readonly diff: string }): React.ReactElement {
  return (
    <pre className="diff-view" aria-label="Unified Diff">
      {props.diff.split('\n').map((line, index) => {
        const className =
          line.startsWith('+++') || line.startsWith('---')
            ? 'meta'
            : line.startsWith('@@')
              ? 'hunk'
              : line.startsWith('+')
                ? 'add'
                : line.startsWith('-')
                  ? 'del'
                  : line.startsWith('diff ') || line.startsWith('index ')
                    ? 'meta'
                    : 'ctx';
        return (
          <span className={`diff-line ${className}`} key={index}>
            {line}
            {'\n'}
          </span>
        );
      })}
    </pre>
  );
}

export function SplitDiffBlock(props: { readonly diff: string }): React.ReactElement {
  const rows = React.useMemo(() => {
    const lines = props.diff.split('\n').filter((line) => line.length > 0);
    const result: Array<{
      readonly left: number | null;
      readonly right: number | null;
      readonly leftText: string;
      readonly rightText: string;
    }> = [];
    let oldLine: number | null = null;
    let newLine: number | null = null;
    let index = 0;
    while (index < lines.length) {
      const line = lines[index]!;
      const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (hunk) {
        oldLine = Number(hunk[1]);
        newLine = Number(hunk[2]);
        result.push({ left: null, right: null, leftText: line, rightText: '' });
        index += 1;
        continue;
      }
      if (line.startsWith('+') && !line.startsWith('+++')) {
        result.push({
          left: null,
          right: newLine,
          leftText: '',
          rightText: line
        });
        if (newLine !== null) newLine += 1;
        index += 1;
        continue;
      }
      if (line.startsWith('-') && !line.startsWith('---')) {
        const removed: string[] = [line];
        index += 1;
        while (
          index < lines.length &&
          lines[index]!.startsWith('+') &&
          !lines[index]!.startsWith('+++')
        ) {
          const added = lines[index]!;
          result.push({
            left: oldLine,
            right: newLine,
            leftText: removed.shift() ?? '',
            rightText: added
          });
          if (oldLine !== null) oldLine += 1;
          if (newLine !== null) newLine += 1;
          index += 1;
          if (removed.length === 0) break;
        }
        for (const leftover of removed) {
          result.push({ left: oldLine, right: null, leftText: leftover, rightText: '' });
          if (oldLine !== null) oldLine += 1;
        }
        continue;
      }
      if (
        line.startsWith('diff ') ||
        line.startsWith('index ') ||
        line.startsWith('---') ||
        line.startsWith('+++')
      ) {
        result.push({ left: null, right: null, leftText: line, rightText: '' });
        index += 1;
        continue;
      }
      result.push({
        left: oldLine,
        right: newLine,
        leftText: line,
        rightText: line
      });
      if (oldLine !== null) oldLine += 1;
      if (newLine !== null) newLine += 1;
      index += 1;
    }
    return result;
  }, [props.diff]);

  return (
    <div className="diff-split" aria-label="Split Diff" role="table">
      <div className="diff-split-head" role="row">
        <span>旧版本</span>
        <span>新版本</span>
      </div>
      {rows.map((row, index) => (
        <div className="diff-split-row" role="row" key={index}>
          <div className={`diff-split-cell ${row.leftText.startsWith('-') ? 'del' : ''}`}>
            <span className="diff-line-no">{row.left ?? ''}</span>
            <code>{row.leftText}</code>
          </div>
          <div className={`diff-split-cell ${row.rightText.startsWith('+') ? 'add' : ''}`}>
            <span className="diff-line-no">{row.right ?? ''}</span>
            <code>{row.rightText}</code>
          </div>
        </div>
      ))}
    </div>
  );
}
