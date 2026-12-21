import * as React from 'react';
import { ShieldAlert } from 'lucide-react';

export interface ComposerBannersProps {
  readonly isManager: boolean;
  readonly inboxCount: number;
  readonly onFlushInbox: () => Promise<void>;
  readonly permissionMode: 'full-access' | 'read-only' | 'inherit';
  readonly onPermissionModeChange: (mode: 'full-access' | 'read-only' | 'inherit') => void;
  readonly chatId: string | null;
  readonly stalled: boolean;
  readonly onInterrupt: () => void;
}

export function ComposerBanners(props: ComposerBannersProps): React.ReactElement {
  return (
    <>
      {props.inboxCount > 0 && props.isManager ? (
        <div
          className="manager-inbox-protection"
          data-testid="manager-inbox-protection-bar"
          role="status"
        >
          <ShieldAlert size={14} aria-hidden="true" />
          <span className="grow">
            后台信箱有 {props.inboxCount} 条子任务回执待处理 · 对话保护中
          </span>
          <button
            type="button"
            className="btn subtle sm"
            onClick={() => void props.onFlushInbox()}
          >
            立即让总管处理
          </button>
        </div>
      ) : null}
      {props.permissionMode === 'read-only' ? (
        <div className="plan-execute-banner" role="status">
          <span className="grow">只读规划模式：规划完成后可一键切回执行。</span>
          <button
            type="button"
            className="btn subtle sm"
            onClick={() => props.onPermissionModeChange('full-access')}
          >
            一键切回执行
          </button>
        </div>
      ) : null}
      {props.stalled ? (
        <div className="stall-banner" role="status">
          <span className="grow">当前回合已 20 秒没有新响应，可能卡顿。</span>
          <button type="button" className="btn subtle sm" onClick={props.onInterrupt}>
            中断并恢复
          </button>
        </div>
      ) : null}
    </>
  );
}

export type ComposerPermissionMode = ComposerBannersProps['permissionMode'];
