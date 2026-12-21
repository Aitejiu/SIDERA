import * as React from 'react';
import type { LedgerTurnCompleted } from '../../shared/types';
import { Modal, Pick, Spinner } from '../../shared/ui';
import { useChatPanelContext } from './ChatPanelContext';
import { ConversationShareModal } from './ConversationShare';
import { TurnTraceModal } from './TurnTraceModal';

export function ChatPanelModals(): React.ReactElement {
  const c = useChatPanelContext();
  return (
    <>
      <Modal
        open={c.switchOpen}
        title="切换运行时（保留历史与轮次）"
        onClose={() => c.setSwitchOpen(false)}
        footer={
          <>
            <button type="button" className="btn ghost" onClick={() => c.setSwitchOpen(false)}>
              取消
            </button>
            <button
              type="button"
              className="btn primary"
              disabled={c.switchBusy}
              onClick={() =>
                void c.performSwitchRuntime(c.switchRuntimeId, c.switchModel, undefined, true)
              }
            >
              {c.switchBusy ? '切换中…' : '确认切换'}
            </button>
          </>
        }
      >
        <div className="form-grid single">
          <div className="field">
            <label>目标运行时</label>
            <Pick
              ariaLabel="目标运行时"
              value={c.switchRuntimeId}
              options={c.runtimeOptions}
              onChange={(value) => {
                c.setSwitchRuntimeId(value);
                if (value === 'antigravity' && c.switchModel.trim().length === 0) {
                  c.setSwitchModel('gemini-4-neon');
                }
              }}
            />
          </div>
          <div className="field">
            <label htmlFor="switch-model">模型 model</label>
            <input
              id="switch-model"
              className="input mono"
              value={c.switchModel}
              placeholder="留空使用运行时默认模型"
              onChange={(event) => c.setSwitchModel(event.target.value)}
            />
          </div>
          <span className="field-hint">
            切换后 sessionId、turnCount 与账本消息保持原位连续，只追加一条 runtime_switched 分隔记录；非阻塞交接提示会显示在顶部。
          </span>
        </div>
      </Modal>

      <Modal
        open={c.blobOpen}
        title={`工具输出原文 · ${c.blobTitle}`}
        onClose={() => c.setBlobOpen(false)}
        width={720}
        footer={
          <button type="button" className="btn ghost" onClick={() => c.setBlobOpen(false)}>
            关闭
          </button>
        }
      >
        {c.blobLoading ? (
          <Spinner label="读取 blob…" />
        ) : c.blobError ? (
          <div className="error-text">{c.blobError}</div>
        ) : (
          <pre className="diff-view" style={{ maxHeight: '52vh' }}>
            {c.blobContent}
          </pre>
        )}
      </Modal>

      <TurnTraceModal
        open={c.traceOpen}
        entries={c.detail?.ledger ?? []}
        focusTurnNumber={c.traceFocusTurn}
        onClose={() => c.setTraceOpen(false)}
      />

      {c.selectedId ? (
        <ConversationShareModal
          open={c.shareModalOpen}
          chatId={c.selectedId}
          chatTitle={c.detail?.chat.title ?? c.selectedSummary?.title ?? '对话'}
          turns={(c.detail?.ledger ?? []).filter(
            (entry): entry is LedgerTurnCompleted => entry.kind === 'turn_completed'
          )}
          onClose={() => c.setShareModalOpen(false)}
          onCreated={() => {
            if (c.selectedId) void c.loadDetail(c.selectedId);
          }}
        />
      ) : null}
    </>
  );
}
