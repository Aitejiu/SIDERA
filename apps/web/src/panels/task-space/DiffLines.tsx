import * as React from 'react';

export function DiffLines(props: { readonly patch: string }): React.ReactElement {
  return (
    <pre className="diff-view tsv2-diff-preview" aria-label="子话题分支 Diff 预览">
      {props.patch.split('\n').map((line, index) => {
        const cls =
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
          <span className={`diff-line ${cls}`} key={index}>
            {line}
            {'\n'}
          </span>
        );
      })}
    </pre>
  );
}

export default DiffLines;
