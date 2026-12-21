import * as React from 'react';
import { apiFetch, apiRequest, errorMessage } from '../../shared/api';
import type { LedgerTurnCompleted } from '../../shared/types';
import { MarkdownView, Modal, notice } from '../../shared/ui';
import { ConversationShareCard, parseShareEnvelope } from './ConversationShareCard';
import type { ParsedShareEnvelope } from './ConversationShareCard';
import { ShareReaderDrawer } from './ShareReaderDrawer';

export { ConversationShareCard, parseShareEnvelope } from './ConversationShareCard';
export type { ParsedShareEnvelope } from './ConversationShareCard';
export { ShareReaderDrawer } from './ShareReaderDrawer';

export function ConversationShareModal(props: {
  readonly open: boolean;
  readonly chatId: string;
  readonly chatTitle: string;
  readonly turns: readonly LedgerTurnCompleted[];
  readonly onClose: () => void;
  readonly onCreated?: (result: Record<string, unknown>) => void;
}): React.ReactElement | null {
  const [mode, setMode] = React.useState<'selected_turns' | 'summary_and_index'>('selected_turns');
  const [selectedTurns, setSelectedTurns] = React.useState<number[]>([]);
  const [targetKind, setTargetKind] = React.useState<'chat' | 'demand_brief'>('chat');
  const [deliveryMode, setDeliveryMode] = React.useState<'stage_draft' | 'send_now'>('stage_draft');
  const [targetChatId, setTargetChatId] = React.useState('');
  const [demandId, setDemandId] = React.useState('');
  const [title, setTitle] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const [previewBusy, setPreviewBusy] = React.useState(false);
  const [preview, setPreview] = React.useState<Record<string, unknown> | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (!props.open) return;
    setSelectedTurns(props.turns.map((turn) => turn.turnNumber));
    setTitle(`${props.chatTitle || '对话'} · 分享`);
    setError(null);
    setPreview(null);
  }, [props.open, props.turns, props.chatTitle]);

  const submit = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      const payload: Record<string, unknown> = {
        chatId: props.chatId,
        mode,
        ...(mode === 'selected_turns' ? { turnNumbers: selectedTurns } : { generateSummary: true }),
        targetKind,
        deliveryMode,
        ...(title.trim().length > 0 ? { title: title.trim() } : {})
      };
      if (targetKind === 'chat') payload.targetChatId = targetChatId.trim();
      else {
        payload.demandId = demandId.trim();
        if (demandId.includes('/')) {
          const [spacePart, demandPart] = demandId.trim().split('/');
          payload.spaceId = spacePart;
          payload.demandId = demandPart;
        }
      }
      const response = await apiRequest<Record<string, unknown>>('POST', '/api/shares', payload);
      notice('对话分享已创建并投递', 'ok');
      props.onCreated?.(response);
      props.onClose();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const loadPreview = async (): Promise<void> => {
    setPreviewBusy(true);
    try {
      const response = await apiFetch<Record<string, unknown>>('/api/shares/preview', {
        method: 'POST',
        body: JSON.stringify({ chatId: props.chatId, generateSummary: true })
      });
      setPreview(response);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setPreviewBusy(false);
    }
  };

  return (
    <Modal
      open={props.open}
      title="分享对话"
      width={680}
      onClose={props.onClose}
      footer={
        <>
          <button type="button" className="btn ghost" onClick={props.onClose}>
            取消
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={busy}
            onClick={() => void submit()}
          >
            {busy ? '分享中…' : '创建分享'}
          </button>
        </>
      }
    >
      <div className="col share-modal-body">
        <div className="field">
          <label htmlFor="share-title-input">分享标题</label>
          <input
            id="share-title-input"
            className="input"
            value={title}
            onChange={(event) => setTitle(event.target.value)}
          />
        </div>
        <div className="row wrap">
          <div className="segmented" role="group" aria-label="分享模式">
            <button
              type="button"
              className={`segment ${mode === 'selected_turns' ? 'active' : ''}`}
              aria-pressed={mode === 'selected_turns'}
              onClick={() => setMode('selected_turns')}
            >
              精选轮次
            </button>
            <button
              type="button"
              className={`segment ${mode === 'summary_and_index' ? 'active' : ''}`}
              aria-pressed={mode === 'summary_and_index'}
              onClick={() => setMode('summary_and_index')}
            >
              总结与索引
            </button>
          </div>
          <button
            type="button"
            className="btn ghost sm"
            disabled={previewBusy}
            onClick={() => void loadPreview()}
          >
            {previewBusy ? '预览中…' : '生成预览'}
          </button>
        </div>
        {mode === 'selected_turns' ? (
          <div className="col" aria-label="选择要分享的轮次">
            {props.turns.length === 0 ? (
              <span className="small muted">当前对话还没有已完成轮次。</span>
            ) : (
              props.turns.map((turn) => {
                const checked = selectedTurns.includes(turn.turnNumber);
                return (
                  <label className="checkbox-row" key={turn.turnNumber}>
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() =>
                        setSelectedTurns((previous) =>
                          checked
                            ? previous.filter((entry) => entry !== turn.turnNumber)
                            : [...previous, turn.turnNumber]
                        )
                      }
                    />
                    <span>第 {turn.turnNumber} 轮 · {turn.userText.slice(0, 40)}</span>
                  </label>
                );
              })
            )}
          </div>
        ) : null}
        <div className="row wrap">
          <div className="segmented" role="group" aria-label="分享去向">
            <button
              type="button"
              className={`segment ${targetKind === 'chat' ? 'active' : ''}`}
              aria-pressed={targetKind === 'chat'}
              onClick={() => setTargetKind('chat')}
            >
              到已有对话 / 新建角色对话
            </button>
            <button
              type="button"
              className={`segment ${targetKind === 'demand_brief' ? 'active' : ''}`}
              aria-pressed={targetKind === 'demand_brief'}
              onClick={() => setTargetKind('demand_brief')}
            >
              需求简报
            </button>
          </div>
          <div className="segmented" role="group" aria-label="投递方式">
            <button
              type="button"
              className={`segment ${deliveryMode === 'stage_draft' ? 'active' : ''}`}
              aria-pressed={deliveryMode === 'stage_draft'}
              onClick={() => setDeliveryMode('stage_draft')}
            >
              暂存输入框草稿
            </button>
            <button
              type="button"
              className={`segment ${deliveryMode === 'send_now' ? 'active' : ''}`}
              aria-pressed={deliveryMode === 'send_now'}
              onClick={() => setDeliveryMode('send_now')}
            >
              立即发送
            </button>
          </div>
        </div>
        {targetKind === 'chat' ? (
          <div className="field">
            <label htmlFor="share-target-chat">目标对话 ID</label>
            <input
              id="share-target-chat"
              className="input mono"
              aria-label="目标对话 ID"
              placeholder="输入接收分享的已有对话 sessionId"
              value={targetChatId}
              onChange={(event) => setTargetChatId(event.target.value)}
            />
          </div>
        ) : (
          <div className="field">
            <label htmlFor="share-target-demand">目标需求 ID</label>
            <input
              id="share-target-demand"
              className="input mono"
              aria-label="目标需求 ID"
              placeholder="demandId 或 spaceId/demandId"
              value={demandId}
              onChange={(event) => setDemandId(event.target.value)}
            />
          </div>
        )}
        {error ? <div className="error-text">{error}</div> : null}
        {preview ? (
          <div className="card soft">
            <div className="row wrap">
              <span className="chip">预览</span>
              <span className="small muted">
                约 {Array.isArray(preview.turns) ? preview.turns.length : 0} 轮 · 已脱敏
              </span>
            </div>
            {typeof preview.summaryDraft === 'string' ? (
              <MarkdownView content={preview.summaryDraft} />
            ) : null}
          </div>
        ) : null}
      </div>
    </Modal>
  );
}

