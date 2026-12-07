import { ClipboardCheck, X } from 'lucide-react';

import type { ExecutionPermissionMode } from './types.js';
import { permissionModeLabel } from './PermissionModeMenu.js';

export interface PlanApprovalBannerProps {
  readonly targetMode: ExecutionPermissionMode;
  readonly busy?: boolean;
  readonly error?: string | null;
  readonly onApprove: () => Promise<void> | void;
  readonly onDismiss: () => void;
}

export function planApprovalActionLabel(targetMode: ExecutionPermissionMode): string {
  if (targetMode === 'auto') return '批准方案并切回智能批准开始实现';
  return `批准方案并切回${permissionModeLabel(targetMode)}开始实现`;
}

export function PlanApprovalBanner({
  targetMode,
  busy = false,
  error = null,
  onApprove,
  onDismiss
}: PlanApprovalBannerProps) {
  const actionLabel = planApprovalActionLabel(targetMode);
  return (
    <div className="plan-approval-banner" role="status" aria-busy={busy}>
      <div className="plan-approval-banner__main">
        <ClipboardCheck size={18} aria-hidden="true" />
        <span className="plan-approval-banner__text">
          <strong>只读规划方案已生成</strong>
          <span>批准后切回 {permissionModeLabel(targetMode)}，开始按方案实施。</span>
        </span>
      </div>
      <div className="plan-approval-banner__actions">
        <button
          type="button"
          className="primary-button plan-approval-banner__approve"
          aria-label={actionLabel}
          disabled={busy}
          onClick={() => void onApprove()}
        >
          {busy ? '正在切换…' : `✓ ${actionLabel}`}
        </button>
        <button
          type="button"
          className="icon-button plan-approval-banner__dismiss"
          aria-label="关闭规划批准提示"
          title="关闭规划批准提示"
          disabled={busy}
          onClick={onDismiss}
        >
          <X size={15} aria-hidden="true" />
        </button>
      </div>
      {error !== null ? (
        <p className="plan-approval-banner__error" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
