import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode
} from 'react';
import { createPortal } from 'react-dom';
import {
  Bot,
  ChevronRight,
  ExternalLink,
  Eye,
  MessageSquareShare,
  Search,
  ShieldOff,
  Sparkles,
  X
} from 'lucide-react';

import { ChatMarkdown } from '../chat/ChatMarkdown.js';
import { isComposingKey } from '../../shared/ui/imeGuard.js';
import { isTopOverlay, pushOverlay, removeOverlay } from '../../shared/ui/overlayStack.js';
import {
  TaskSpaceApiError,
  dispatchTaskSpaceNavigate,
  taskSpaceApi
} from './api.js';
import {
  clearStagedShareDraft,
  parseConversationShareMessage,
  useStagedShareDraft,
  type ParsedConversationShareBlock,
  type StagedShareDraft
} from './shareEnvelope.js';
import type {
  TaskConversationTurn,
  TaskShare,
  TaskSharedTurnHit
} from './types.js';
import './task-space.css';

function formatTimestamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat('zh-CN', {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  }).format(date);
}

function formatSnippet(raw: string): string {
  return raw.replace(/^User:\s*/i, '用户：').replace(/^Assistant:\s*/i, '助手：');
}

function getDrawerFocusableElements(root: HTMLElement): HTMLElement[] {
  return Array.from(
    root.querySelectorAll<HTMLElement>(
      'button:not([disabled]), [href], input:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])'
    )
  );
}

export interface ShareBlockReaderDrawerProps {
  readonly shareId: string;
  readonly fallbackTitle: string;
  readonly fallbackSourceChatId?: string;
  readonly fallbackSourceTitle?: string;
  readonly fallbackMode?: 'selected_turns' | 'summary_and_index';
  readonly fallbackTurnCount?: number;
  readonly fallbackSearchable?: boolean;
  readonly fallbackBodyMarkdown?: string;
  readonly returnFocusTo?: HTMLElement | null;
  readonly onClose: () => void;
  readonly onOpenChat?: (chatId: string) => void;
}

export function ShareBlockReaderDrawer({
  shareId,
  fallbackTitle,
  fallbackSourceChatId,
  fallbackSourceTitle,
  fallbackMode = 'summary_and_index',
  fallbackTurnCount = 0,
  fallbackSearchable = false,
  fallbackBodyMarkdown = '',
  returnFocusTo,
  onClose,
  onOpenChat
}: ShareBlockReaderDrawerProps) {
  const drawerRef = useRef<HTMLDivElement>(null);
  const closeBtnRef = useRef<HTMLButtonElement>(null);
  const tokenRef = useRef<symbol>(Symbol('share-block-reader-drawer'));
  const mountedRef = useRef(true);
  const loadReqIdRef = useRef(0);
  const searchReqIdRef = useRef(0);
  const windowReqIdRef = useRef(0);

  const [share, setShare] = useState<TaskShare | null>(null);
  const [loading, setLoading] = useState(true);
  const [revoked, setRevoked] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  // On-demand FTS5 search state
  const [query, setQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [hits, setHits] = useState<readonly TaskSharedTurnHit[] | null>(null);
  const [expandedTurn, setExpandedTurn] = useState<number | null>(null);
  const [windowTurns, setWindowTurns] = useState<readonly TaskConversationTurn[]>([]);
  const [windowLoading, setWindowLoading] = useState(false);
  const [windowError, setWindowError] = useState<string | null>(null);

  const handleClose = useCallback(() => {
    onClose();
    if (returnFocusTo !== null && returnFocusTo !== undefined && returnFocusTo.isConnected) {
      window.requestAnimationFrame(() => returnFocusTo.focus({ preventScroll: true }));
    }
  }, [onClose, returnFocusTo]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const reqId = ++loadReqIdRef.current;
    setLoading(true);
    setRevoked(false);
    setLoadError(null);
    setShare(null);
    setHits(null);
    setSearchError(null);
    setExpandedTurn(null);
    setWindowTurns([]);
    void taskSpaceApi
      .getShare(shareId)
      .then((loaded) => {
        if (!mountedRef.current || reqId !== loadReqIdRef.current) return;
        setShare(loaded);
        setRevoked(loaded.revokedAt !== null);
      })
      .catch((err) => {
        if (!mountedRef.current || reqId !== loadReqIdRef.current) return;
        if (err instanceof TaskSpaceApiError && (err.status === 410 || err.code === 'share_revoked')) {
          setRevoked(true);
          setLoadError('该对话分享已被吊销，原文内容不可查看。');
        } else {
          setLoadError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (mountedRef.current && reqId === loadReqIdRef.current) {
          setLoading(false);
        }
      });
  }, [shareId]);

  useEffect(() => {
    const token = tokenRef.current;
    pushOverlay(token);
    window.requestAnimationFrame(() => closeBtnRef.current?.focus());

    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (!isTopOverlay(token)) return;
      if (event.key === 'Escape') {
        if (isComposingKey(event)) return;
        event.preventDefault();
        event.stopPropagation();
        handleClose();
        return;
      }
      if (event.key === 'Tab' && drawerRef.current !== null) {
        const focusable = getDrawerFocusableElements(drawerRef.current);
        if (focusable.length === 0) return;
        const first = focusable[0]!;
        const last = focusable[focusable.length - 1]!;
        const activeEl = document.activeElement as HTMLElement | null;
        if (event.shiftKey) {
          if (activeEl === null || !drawerRef.current.contains(activeEl) || activeEl === first) {
            event.preventDefault();
            last.focus();
          }
        } else if (activeEl === null || !drawerRef.current.contains(activeEl) || activeEl === last) {
          event.preventDefault();
          first.focus();
        }
      }
    };

    document.addEventListener('keydown', handleKeyDown, true);
    return () => {
      removeOverlay(token);
      document.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [handleClose]);

  const effectiveTitle = share?.title || share?.sourceTitle || fallbackTitle;
  const effectiveSourceTitle = share?.sourceTitle || fallbackSourceTitle || fallbackTitle;
  const effectiveSourceChatId = share?.sourceChatId || fallbackSourceChatId || '';
  const effectiveMode = share?.mode ?? fallbackMode;
  const effectiveTurnCount =
    share !== null
      ? share.mode === 'selected_turns'
        ? share.selectedTurns.length
        : share.snapshotTurnCount
      : fallbackTurnCount;
  const canSearch = !revoked && (share ? share.searchable : fallbackSearchable);

  const runSearch = async () => {
    const trimmed = query.trim();
    if (trimmed === '' || !canSearch) return;
    const reqId = ++searchReqIdRef.current;
    windowReqIdRef.current += 1;
    setSearching(true);
    setSearchError(null);
    setExpandedTurn(null);
    setWindowTurns([]);
    setWindowError(null);
    try {
      const res = await taskSpaceApi.searchShare(shareId, trimmed, 10);
      if (!mountedRef.current || reqId !== searchReqIdRef.current) return;
      setHits(res.hits);
    } catch (err) {
      if (!mountedRef.current || reqId !== searchReqIdRef.current) return;
      setSearchError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current && reqId === searchReqIdRef.current) {
        setSearching(false);
      }
    }
  };

  const toggleTurnWindow = async (turnIndex: number) => {
    if (expandedTurn === turnIndex) {
      windowReqIdRef.current += 1;
      setExpandedTurn(null);
      setWindowTurns([]);
      setWindowError(null);
      return;
    }
    const reqId = ++windowReqIdRef.current;
    setExpandedTurn(turnIndex);
    setWindowLoading(true);
    setWindowError(null);
    try {
      const res = await taskSpaceApi.readShareTurns(shareId, turnIndex, 1);
      if (!mountedRef.current || reqId !== windowReqIdRef.current) return;
      setWindowTurns(res.turns);
    } catch (err) {
      if (!mountedRef.current || reqId !== windowReqIdRef.current) return;
      setWindowError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current && reqId === windowReqIdRef.current) {
        setWindowLoading(false);
      }
    }
  };

  const jumpToSourceChat = () => {
    if (effectiveSourceChatId === '') return;
    onClose();
    if (onOpenChat !== undefined) {
      onOpenChat(effectiveSourceChatId);
    } else {
      dispatchTaskSpaceNavigate({ kind: 'chat', chatId: effectiveSourceChatId });
    }
  };

  const drawer = (
    <div
      className="ts-drawer-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) handleClose();
      }}
    >
      <div
        ref={drawerRef}
        className="ts-drawer ts-share-reader"
        role="dialog"
        aria-modal="true"
        aria-label={`对话分享详情：${effectiveTitle}`}
      >
        <header className="ts-drawer__head">
          <div className="ts-drawer__head-info">
            <div className="ts-share-reader__eyebrow">
              <MessageSquareShare size={13} aria-hidden="true" />
              <span>分享自《{effectiveSourceTitle}》</span>
              <span className="ts-badge">
                {effectiveMode === 'selected_turns'
                  ? `精选 ${effectiveTurnCount} 轮`
                  : canSearch
                    ? '智能总结 · 可检索'
                    : '智能总结'}
              </span>
            </div>
            <h2 className="ts-drawer__title">{effectiveTitle}</h2>
            {share !== null ? (
              <p className="ts-share-card__sub">
                快照共 {share.snapshotTurnCount} 轮 · {formatTimestamp(share.createdAt)}
              </p>
            ) : null}
          </div>
          <div className="ts-drawer__head-actions">
            {effectiveSourceChatId !== '' ? (
              <button
                type="button"
                className="ts-btn-xs ts-btn-xs--primary"
                onClick={jumpToSourceChat}
              >
                <ExternalLink size={12} aria-hidden="true" />
                <span>跳转到原对话</span>
              </button>
            ) : null}
            <button
              ref={closeBtnRef}
              type="button"
              className="ts-btn-xs"
              aria-label="关闭分享阅读器"
              onClick={handleClose}
            >
              <X size={14} aria-hidden="true" />
            </button>
          </div>
        </header>

        <div className="ts-drawer__body">
          {revoked ? (
            <div className="ts-inline-notice ts-inline-notice--error" role="alert">
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <ShieldOff size={14} aria-hidden="true" />
                {loadError ?? '该对话分享已被吊销，无法查看原文内容。'}
              </span>
            </div>
          ) : (
            <>
              {loading ? (
                <p className="ts-blackboard-empty" role="status">
                  正在读取完整分享快照…
                </p>
              ) : null}

              {loadError !== null && !revoked ? (
                <div className="ts-inline-notice ts-inline-notice--info" role="status">
                  <span>未能实时拉取远端快照（{loadError}），以下展示已嵌入的脱敏摘要。</span>
                </div>
              ) : null}

              {share !== null && share.summaryMarkdown.trim() !== '' ? (
                <section className="ts-share-reader__section" aria-label="分享摘要">
                  <h3 className="ts-side-section__title">分享摘要</h3>
                  <div className="ts-share-card__summary">
                    <ChatMarkdown source={share.summaryMarkdown} />
                  </div>
                </section>
              ) : share === null && fallbackBodyMarkdown.trim() !== '' ? (
                <section className="ts-share-reader__section" aria-label="分享摘要">
                  <h3 className="ts-side-section__title">分享内容</h3>
                  <div className="ts-share-card__summary">
                    <ChatMarkdown source={fallbackBodyMarkdown} />
                  </div>
                </section>
              ) : null}

              {share !== null && share.selectedTurns.length > 0 ? (
                <section className="ts-share-reader__section" aria-label="精选对话原文">
                  <h3 className="ts-side-section__title">
                    精选原话（{share.selectedTurns.length} 轮）
                  </h3>
                  <div className="ts-turn-window">
                    {share.selectedTurns.map((turn) => (
                      <div key={turn.turnIndex} className="ts-turn-bubble">
                        <div className="ts-share-card__sub">第 {turn.turnIndex} 轮</div>
                        {turn.userText.trim() !== '' ? (
                          <p className="ts-turn-bubble__line">
                            <strong>用户：</strong>
                            {turn.userText}
                          </p>
                        ) : null}
                        {turn.assistantText.trim() !== '' ? (
                          <p className="ts-turn-bubble__line">
                            <strong>助手：</strong>
                            {turn.assistantText}
                          </p>
                        ) : null}
                      </div>
                    ))}
                  </div>
                </section>
              ) : null}

              {canSearch ? (
                <section className="ts-share-reader__section" aria-label="检索原对话历史">
                  <h3 className="ts-side-section__title">检索原对话快照</h3>
                  <div className="ts-share-search">
                    <input
                      type="search"
                      name={`readerSearch-${shareId}`}
                      autoComplete="off"
                      className="ts-input"
                      aria-label="检索分享对话原文"
                      placeholder="输入关键词检索该分享的历史轮次…"
                      value={query}
                      onChange={(event) => setQuery(event.target.value)}
                      onKeyDown={(event) => {
                        if (isComposingKey(event)) return;
                        if (event.key === 'Enter') {
                          event.preventDefault();
                          void runSearch();
                        }
                      }}
                    />
                    <button
                      type="button"
                      className="ts-btn-xs ts-btn-xs--primary"
                      disabled={searching || query.trim() === ''}
                      onClick={() => void runSearch()}
                    >
                      <Search size={12} aria-hidden="true" />
                      <span>{searching ? '检索中…' : '搜索'}</span>
                    </button>
                  </div>

                  {searchError !== null ? (
                    <p className="form-error" role="alert">
                      检索失败：{searchError}
                    </p>
                  ) : null}

                  {hits !== null ? (
                    hits.length === 0 ? (
                      <p className="ts-blackboard-empty">未在原对话快照中找到匹配内容。</p>
                    ) : (
                      <div className="ts-share-hits">
                        {hits.map((hit) => {
                          const isOpen = expandedTurn === hit.turnIndex;
                          return (
                            <div key={`${hit.shareId}:${hit.turnIndex}`} className="ts-share-hit">
                              <div className="ts-share-hit__head">
                                <strong>第 {hit.turnIndex} 轮</strong>
                                <button
                                  type="button"
                                  className="ts-btn-xs"
                                  aria-expanded={isOpen}
                                  onClick={() => void toggleTurnWindow(hit.turnIndex)}
                                >
                                  {isOpen ? '收起前后文' : '展开前后文'}
                                </button>
                              </div>
                              <p className="ts-share-hit__snippet">{formatSnippet(hit.snippet)}</p>
                              {isOpen ? (
                                <div className="ts-turn-window">
                                  {windowLoading ? (
                                    <p className="ts-blackboard-empty">正在读取前后文…</p>
                                  ) : windowError !== null ? (
                                    <p className="form-error">{windowError}</p>
                                  ) : (
                                    windowTurns.map((turn) => (
                                      <div key={turn.turnIndex} className="ts-turn-bubble">
                                        <div className="ts-share-card__sub">
                                          第 {turn.turnIndex} 轮
                                        </div>
                                        <p className="ts-turn-bubble__line">
                                          <strong>用户：</strong>
                                          {turn.userText}
                                        </p>
                                        <p className="ts-turn-bubble__line">
                                          <strong>助手：</strong>
                                          {turn.assistantText}
                                        </p>
                                      </div>
                                    ))
                                  )}
                                </div>
                              ) : null}
                            </div>
                          );
                        })}
                      </div>
                    )
                  ) : null}
                </section>
              ) : null}
            </>
          )}
        </div>
      </div>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(drawer, document.body) : drawer;
}

export interface StagedShareDraftSlotProps {
  readonly chatId: string | undefined;
  readonly disabled?: boolean;
  readonly onOpenChat?: (chatId: string) => void;
}

export function StagedShareDraftSlot({
  chatId,
  disabled = false,
  onOpenChat
}: StagedShareDraftSlotProps) {
  const staged: StagedShareDraft | null = useStagedShareDraft(chatId);
  const [previewOpen, setPreviewOpen] = useState(false);
  const previewBtnRef = useRef<HTMLButtonElement>(null);

  if (staged === null) return null;

  const modeBadge =
    staged.mode === 'selected_turns'
      ? `精选 ${staged.turnCount} 轮`
      : staged.searchable
        ? '智能总结 · 支持检索'
        : '智能总结';

  return (
    <>
      <div
        className="ts-staged-share"
        role="group"
        aria-label={`待发送对话分享：${staged.sourceTitle}`}
        data-staged-share-id={staged.shareId}
      >
        <div className="ts-staged-share__icon" aria-hidden="true">
          <MessageSquareShare size={15} />
        </div>
        <div className="ts-staged-share__body">
          <div className="ts-staged-share__head">
            <span className="ts-staged-share__title">分享自《{staged.sourceTitle}》</span>
            <span className="ts-badge ts-badge--complete">{modeBadge}</span>
          </div>
          {staged.summaryPreview !== '' ? (
            <p className="ts-staged-share__preview">{staged.summaryPreview}</p>
          ) : null}
        </div>
        <div className="ts-staged-share__actions">
          <button
            ref={previewBtnRef}
            type="button"
            className="ts-btn-xs"
            disabled={disabled}
            onClick={() => setPreviewOpen(true)}
          >
            <Eye size={12} aria-hidden="true" />
            <span>预览</span>
          </button>
          <button
            type="button"
            className="ts-staged-share__remove"
            aria-label="移除待发送分享卡片"
            title="移除待发送分享卡片"
            disabled={disabled}
            onClick={() => clearStagedShareDraft(chatId)}
          >
            <X size={13} aria-hidden="true" />
          </button>
        </div>
      </div>

      {previewOpen ? (
        <ShareBlockReaderDrawer
          shareId={staged.shareId}
          fallbackTitle={staged.title}
          fallbackSourceChatId={staged.sourceChatId}
          fallbackSourceTitle={staged.sourceTitle}
          fallbackMode={staged.mode}
          fallbackTurnCount={staged.turnCount}
          fallbackSearchable={staged.searchable}
          fallbackBodyMarkdown={staged.summaryPreview}
          returnFocusTo={previewBtnRef.current}
          onClose={() => setPreviewOpen(false)}
          onOpenChat={onOpenChat}
        />
      ) : null}
    </>
  );
}

export interface ConversationShareMessageBlockProps {
  readonly rawText: string;
  readonly onOpenChat?: (chatId: string) => void;
  readonly renderTrailingNote?: (note: string) => ReactNode;
}

export function ConversationShareMessageBlock({
  rawText,
  onOpenChat,
  renderTrailingNote
}: ConversationShareMessageBlockProps) {
  const parsed: ParsedConversationShareBlock | null = useMemo(
    () => parseConversationShareMessage(rawText),
    [rawText]
  );
  const [readerOpen, setReaderOpen] = useState(false);
  const cardRef = useRef<HTMLButtonElement>(null);

  if (parsed === null) return null;

  const modeBadge =
    parsed.mode === 'selected_turns'
      ? `精选 ${parsed.turnCount} 轮`
      : parsed.searchable
        ? '智能总结 · 可检索'
        : '智能总结';

  return (
    <div className="ts-msg-share-wrap" data-share-block-id={parsed.shareId}>
      <button
        ref={cardRef}
        type="button"
        className="ts-msg-share-card"
        aria-haspopup="dialog"
        aria-label={`查看对话分享：${parsed.sourceTitle}`}
        onClick={() => setReaderOpen(true)}
      >
        <div className="ts-msg-share-card__head">
          <span className="ts-msg-share-card__brand">
            {parsed.sender === 'agent' ? (
              <Bot size={13} aria-hidden="true" />
            ) : (
              <MessageSquareShare size={13} aria-hidden="true" />
            )}
            <span>{parsed.sender === 'agent' ? '由智能体分享' : '对话分享'}</span>
          </span>
          <span className="ts-msg-share-card__pill">
            {parsed.searchable ? <Sparkles size={10} aria-hidden="true" /> : null}
            <span>{modeBadge}</span>
          </span>
        </div>

        <div className="ts-msg-share-card__title">{parsed.sourceTitle}</div>

        {parsed.previewLines.length > 0 ? (
          <div className="ts-msg-share-card__preview">
            {parsed.previewLines.map((line, index) => (
              <p key={index} className="ts-msg-share-card__line">
                {line}
              </p>
            ))}
          </div>
        ) : null}

        <div className="ts-msg-share-card__foot">
          <span>点击查看分享详情</span>
          <ChevronRight size={13} aria-hidden="true" />
        </div>
      </button>

      {parsed.trailingNote !== '' ? (
        <div className="ts-msg-share-note">
          {renderTrailingNote !== undefined ? (
            renderTrailingNote(parsed.trailingNote)
          ) : (
            <p className="user-text">{parsed.trailingNote}</p>
          )}
        </div>
      ) : null}

      {readerOpen ? (
        <ShareBlockReaderDrawer
          shareId={parsed.shareId}
          fallbackTitle={parsed.title}
          fallbackSourceChatId={parsed.sourceChatId}
          fallbackSourceTitle={parsed.sourceTitle}
          fallbackMode={parsed.mode}
          fallbackTurnCount={parsed.turnCount}
          fallbackSearchable={parsed.searchable}
          fallbackBodyMarkdown={parsed.cleanBodyMarkdown}
          returnFocusTo={cardRef.current}
          onClose={() => setReaderOpen(false)}
          onOpenChat={onOpenChat}
        />
      ) : null}
    </div>
  );
}
