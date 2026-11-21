import { useState, useRef, type KeyboardEvent } from 'react';
import { ArrowUp, FileText, Plus, Square, X } from 'lucide-react';

import { isDirectoryCommand } from './draft.js';
import type { ChatProjectContext, ChatProjectRef } from './types.js';

interface ChatComposerProps {
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly projectRefs: readonly ChatProjectRef[];
  readonly onProjectRefsChange: (refs: readonly ChatProjectRef[]) => void;
  readonly projectContext: ChatProjectContext | null;
  readonly draftUnsaved: boolean;
  readonly onSend: (text: string, refs: readonly ChatProjectRef[]) => Promise<void>;
  readonly onStop: () => Promise<void>;
  readonly sending: boolean;
  readonly stopping: boolean;
  readonly running: boolean;
  readonly disabled: boolean;
  readonly error: string | null;
  readonly blockedReason: string | null;
  readonly roleName: string;
}

function refLabel(ref: ChatProjectRef): string {
  return ref.lineStart === undefined
    ? ref.relativePath
    : `${ref.relativePath}:${ref.lineStart}-${ref.lineEnd}`;
}

function sameRef(left: ChatProjectRef, right: ChatProjectRef): boolean {
  return (
    left.relativePath === right.relativePath &&
    left.lineStart === right.lineStart &&
    left.lineEnd === right.lineEnd
  );
}

function selection(
  relativePath: string,
  start: string,
  end: string
): ChatProjectRef | string {
  const trimmed = relativePath.trim();
  if (trimmed === '') return '请填写相对项目文件路径。';
  if (trimmed.startsWith('/') || trimmed.includes('\\') || trimmed.includes('\0')) {
    return '只能填写项目根内的相对路径，不接受本机绝对路径。';
  }
  const segments = trimmed.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    return '路径不能包含空段、“.”或“..”。';
  }
  const hasStart = start.trim() !== '';
  const hasEnd = end.trim() !== '';
  if (hasStart !== hasEnd) return '起止行必须同时填写，或都留空表示整个文件。';
  if (!hasStart) return { relativePath: trimmed };
  const lineStart = Number(start);
  const lineEnd = Number(end);
  if (
    !Number.isSafeInteger(lineStart) ||
    !Number.isSafeInteger(lineEnd) ||
    lineStart < 1 ||
    lineEnd < 1
  ) {
    return '行号必须是正整数。';
  }
  if (lineStart > lineEnd) return '起始行不能大于结束行。';
  return { relativePath: trimmed, lineStart, lineEnd };
}

export function ChatComposer({
  value,
  onChange,
  projectRefs,
  onProjectRefsChange,
  projectContext,
  draftUnsaved,
  onSend,
  onStop,
  sending,
  stopping,
  running,
  disabled,
  error,
  blockedReason,
  roleName
}: ChatComposerProps) {
  const composingRef = useRef(false);
  const [refsOpen, setRefsOpen] = useState(false);
  const [refPath, setRefPath] = useState('');
  const [refStart, setRefStart] = useState('');
  const [refEnd, setRefEnd] = useState('');
  const [refsError, setRefsError] = useState<string | null>(null);
  const trimmed = value.trim();
  const directoryCommand = isDirectoryCommand(value);
  const canReference = projectContext?.authorized !== false;
  const canSend =
    !disabled &&
    !sending &&
    !directoryCommand &&
    blockedReason === null &&
    (trimmed !== '' || projectRefs.length > 0);

  const submit = async () => {
    if (!canSend) return;
    await onSend(value, projectRefs);
  };

  const addRef = () => {
    const selected = selection(refPath, refStart, refEnd);
    if (typeof selected === 'string') {
      setRefsError(selected);
      return;
    }
    if (projectRefs.length >= 20) {
      setRefsError('每条输入最多引用 20 个项目选段。');
      return;
    }
    if (projectRefs.some((ref) => sameRef(ref, selected))) {
      setRefsError('该项目选段已在引用列表中。');
      return;
    }
    onProjectRefsChange([...projectRefs, selected]);
    setRefPath('');
    setRefStart('');
    setRefEnd('');
    setRefsError(null);
    setRefsOpen(false);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== 'Enter' || event.shiftKey || composingRef.current || event.nativeEvent.isComposing) {
      return;
    }
    event.preventDefault();
    void submit();
  };

  return (
    <div className="composer-region">
      {error ? (
        <p className="composer-error" role="alert">
          {error}
        </p>
      ) : null}
      {blockedReason ? (
        <p className="composer-hint" role="status">
          {blockedReason}
        </p>
      ) : null}
      {directoryCommand ? (
        <p className="composer-hint" role="status">
          `/cd` 目录切换将在 W11 开放；当前输入已保留，不会作为普通提示发送。
        </p>
      ) : null}
      {draftUnsaved ? (
        <p className="composer-hint" role="status">
          草稿尚未保存到本页；可见文字仍在，恢复浏览器存储后可显式重试。
        </p>
      ) : null}
      <div className={`composer${running ? ' composer--running' : ''}`}>
        {projectRefs.length > 0 ? (
          <ul className="composer-refs" aria-label="已引用项目选段">
            {projectRefs.map((ref) => (
              <li className="composer-ref" key={refLabel(ref)}>
                <FileText size={12} aria-hidden="true" />
                <span>{refLabel(ref)}</span>
                <span className="composer-ref__tag">提交时选段</span>
                <button
                  type="button"
                  className="composer-ref__remove"
                  aria-label={`移除引用 ${refLabel(ref)}`}
                  onClick={() => {
                    onProjectRefsChange(
                      projectRefs.filter((entry) => !sameRef(entry, ref))
                    );
                    setRefsError(null);
                  }}
                >
                  <X size={11} aria-hidden="true" />
                </button>
              </li>
            ))}
          </ul>
        ) : null}
        {refsOpen ? (
          <div className="composer-refs-form" role="group" aria-label="添加项目引用">
            <input
              value={refPath}
              aria-label="项目相对路径"
              placeholder="相对项目文件，例如 src/app.ts"
              spellCheck={false}
              onChange={(event) => {
                setRefPath(event.target.value);
                setRefsError(null);
              }}
            />
            <input
              value={refStart}
              aria-label="起始行（可选）"
              placeholder="起始行"
              inputMode="numeric"
              onChange={(event) => {
                setRefStart(event.target.value);
                setRefsError(null);
              }}
            />
            <input
              value={refEnd}
              aria-label="结束行（可选）"
              placeholder="结束行"
              inputMode="numeric"
              onChange={(event) => {
                setRefEnd(event.target.value);
                setRefsError(null);
              }}
            />
            <button type="button" className="quiet-button" onClick={addRef}>
              添加引用
            </button>
          </div>
        ) : null}
        {refsError ? (
          <p className="composer-error composer-error--inline" role="alert">
            {refsError}
          </p>
        ) : null}
        {projectContext && !projectContext.authorized ? (
          <p className="composer-hint" role="status">
            项目文件读取未授权；请由服务启动方设置 WORKBENCH_PROJECT_ROOT 后重启。当前仍可发送普通文本。
          </p>
        ) : null}
        <textarea
          value={value}
          aria-label={`给 ${roleName} 发消息`}
          placeholder={disabled ? '此聊天已归档，不能继续发送。' : `给 ${roleName} 发消息…`}
          rows={1}
          spellCheck={false}
          disabled={disabled}
          onChange={(event) => {
            onChange(event.target.value);
          }}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={() => {
            composingRef.current = false;
          }}
          onKeyDown={handleKeyDown}
        />
        <div className="composer__footer">
          <div className="composer__left">
            <button
              type="button"
              className="composer__ref-toggle"
              aria-expanded={refsOpen}
              aria-label="引用项目文件"
              title={
                canReference
                  ? '引用授权项目内的文本行段'
                  : '项目文件读取未授权'
              }
              disabled={disabled || !canReference}
              onClick={() => {
                setRefsOpen((open) => !open);
                setRefsError(null);
              }}
            >
              <Plus size={13} aria-hidden="true" />
              <span>项目引用</span>
            </button>
            <span className="composer__hint">
              {running
                ? '当前轮进行中；发送会进入真实队列。'
                : trimmed === '' && projectRefs.length > 0
                  ? '仅发送所选项目选段，不附加消息正文。'
                  : 'Enter 发送 · Shift+Enter 换行'}
            </span>
          </div>
          <div className="composer__actions">
            {running ? (
              <button
                type="button"
                className="composer__stop"
                aria-label="停止当前轮"
                title="停止当前轮并暂停队列"
                disabled={stopping}
                onClick={() => void onStop()}
              >
                <Square size={14} aria-hidden="true" />
                <span>{stopping ? '停止中…' : '停止'}</span>
              </button>
            ) : null}
            <button
              type="button"
              className="composer__send"
              aria-label="发送消息"
              title={
                disabled
                  ? '聊天已归档'
                  : blockedReason ??
                    (directoryCommand ? '目录切换尚未开放' : '发送消息')
              }
              disabled={!canSend}
              onClick={() => void submit()}
            >
              <ArrowUp size={17} aria-hidden="true" />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
