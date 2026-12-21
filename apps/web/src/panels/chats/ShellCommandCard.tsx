import * as React from 'react';
import { Terminal } from 'lucide-react';
import type { ShellRecordDto } from '../../shared/types';

export function ShellCommandCard(props: {
  readonly record: ShellRecordDto;
}): React.ReactElement {
  const { record } = props;
  const failed = record.timedOut || (record.exitCode !== null && record.exitCode !== 0);
  return (
    <div
      className={`shell-command-card ${failed ? 'failed' : ''}`}
      data-testid="shell-command-card"
    >
      <div className="row between wrap">
        <div className="row wrap">
          <Terminal size={14} aria-hidden="true" />
          <span className="chip">! Shell</span>
          <code className="mono shell-command-text">{record.command}</code>
        </div>
        <div className="row wrap">
          <span className={`chip ${failed ? 'warn' : 'ok'}`}>
            {record.timedOut ? '超时' : `退出码 ${record.exitCode ?? '未知'}`}
          </span>
          <span className="chip">{record.durationMs}ms</span>
          <span className="small muted">零 Token 直跑</span>
        </div>
      </div>
      <details className="shell-command-output" open={failed}>
        <summary>展开输出（stdout {record.stdout.length} 字符 / stderr {record.stderr.length} 字符）</summary>
        {record.stdout ? <pre className="diff-view">{record.stdout}</pre> : null}
        {record.stderr ? (
          <pre className="diff-view shell-stderr">{record.stderr}</pre>
        ) : null}
        {!record.stdout && !record.stderr ? (
          <span className="small muted">无输出</span>
        ) : null}
      </details>
    </div>
  );
}
