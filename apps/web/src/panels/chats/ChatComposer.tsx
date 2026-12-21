import * as React from 'react';
import { FileText, Send, X } from 'lucide-react';
import type {
  AgentAttachment,
  AgentProfile,
  AuthMode,
  AutonomyMode,
  ChatDetailResponse,
  QueuedInput,
  RuntimeOverviewEntry,
  UploadedFileDto
} from '../../shared/types';
import { notice } from '../../shared/ui';
import { ComposerBanners } from './ComposerBanners';
import type { ComposerPermissionMode } from './ComposerBanners';
import { ComposerPopovers } from './ComposerPopovers';
import { ComposerUploads, type ComposerUploadsHandle } from './ComposerUploads';
import type { LargePasteState } from './ComposerPopovers';
import { ComposerToolbar } from './ComposerToolbar';
import { PendingQueueBar } from './PendingQueueBar';
import {
  deriveContextPercent,
  useComposerBackend,
  type SlashMenuItem
} from './useComposerBackend';

export interface ChatComposerProps {
  readonly chatId: string | null;
  readonly profileId: string;
  readonly profiles: readonly AgentProfile[];
  readonly runtimeId: string;
  readonly model: string | null;
  readonly effort: string | null;
  readonly runtimes: readonly RuntimeOverviewEntry[];
  readonly running: boolean;
  readonly streaming: boolean;
  readonly busy: boolean;
  readonly compactBusy: boolean;
  readonly text: string;
  readonly onTextChange: (value: string) => void;
  readonly attachments: readonly AgentAttachment[];
  readonly onRemoveAttachment: (path: string) => void;
  readonly uploadedFiles?: readonly UploadedFileDto[];
  readonly onUploadedFilesChange?: (files: UploadedFileDto[]) => void;
  readonly onMentionFile: (path: string) => void;
  readonly cwd: string;
  readonly authMode: AuthMode;
  readonly detail: ChatDetailResponse | null;
  readonly queuedInputs: readonly QueuedInput[];
  readonly queueBusy: boolean;
  readonly onEditQueue: (queueId: string, text: string) => Promise<void> | void;
  readonly onSteerQueue: (queueId: string) => Promise<void> | void;
  readonly onWithdrawQueue: (queueId: string) => Promise<void> | void;
  readonly onSend: (
    deliveryMode: 'send' | 'queue' | 'steer',
    effectiveText?: string
  ) => Promise<void> | void;
  readonly onInterrupt: () => void;
  readonly onCompact: () => void;
  readonly onSideQuestion: (question: string) => Promise<void> | void;
  readonly onSwitchRuntime: (
    runtimeId: string,
    model?: string,
    effort?: string
  ) => Promise<void> | void;
  readonly onResetDefaults?: () => void;
  readonly onChangeProfile: (profileId: string) => void;
  readonly onChangeAutonomy: (mode: AutonomyMode) => void;
  readonly showAutonomy?: boolean;
  readonly autonomyMode?: AutonomyMode | null;
  readonly historyTexts: readonly string[];
  readonly permissionMode?: ComposerPermissionMode | null;
  readonly onChangePermissionMode?: (mode: ComposerPermissionMode) => Promise<void> | void;
}

function stashStorageKey(chatId: string | null): string {
  return `sidera.chat.stash.${chatId ?? '__new__'}`;
}

function readStash(key: string): string[] {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((entry): entry is string => typeof entry === 'string')
      : [];
  } catch {
    return [];
  }
}

export function ChatComposer(props: ChatComposerProps): React.ReactElement {
  const [stash, setStash] = React.useState<string[]>(() =>
    readStash(stashStorageKey(props.chatId))
  );
  const [largePaste, setLargePaste] = React.useState<LargePasteState | null>(null);
  const controlledPermission =
    props.permissionMode === undefined ? null : props.permissionMode ?? 'inherit';
  const [permissionMode, setPermissionMode] = React.useState<ComposerPermissionMode>(() => {
    if (controlledPermission !== null) return controlledPermission;
    try {
      const raw = window.localStorage.getItem(
        `sidera.chat.permission.${props.chatId ?? '__new__'}`
      );
      if (raw === 'full-access' || raw === 'read-only' || raw === 'inherit') return raw;
    } catch {
      // Ignore storage errors.
    }
    return 'full-access';
  });
  const [historyIndex, setHistoryIndex] = React.useState<number | null>(null);
  const [dragActive, setDragActive] = React.useState(false);
  const uploadsRef = React.useRef<ComposerUploadsHandle | null>(null);

  React.useEffect(() => {
    if (controlledPermission !== null) setPermissionMode(controlledPermission);
  }, [controlledPermission]);
  const textareaRef = React.useRef<HTMLTextAreaElement | null>(null);
  const isManager = props.profileId === 'manager';
  const hasText = props.text.trim().length > 0;
  const backend = useComposerBackend({
    chatId: props.chatId,
    isManager,
    hasText,
    running: props.running,
    streaming: props.streaming,
    text: props.text,
    cwd: props.cwd
  });

  React.useEffect(() => {
    setStash(readStash(stashStorageKey(props.chatId)));
    setLargePaste(null);
    setHistoryIndex(null);
  }, [props.chatId]);

  React.useEffect(() => {
    if (!hasText) setHistoryIndex(null);
  }, [hasText]);

  const persistStash = (next: string[]): void => {
    setStash(next);
    try {
      window.localStorage.setItem(stashStorageKey(props.chatId), JSON.stringify(next));
    } catch {
      // Best-effort persistence.
    }
  };

  const changePermissionMode = (next: ComposerPermissionMode): void => {
    setPermissionMode(next);
    try {
      window.localStorage.setItem(
        `sidera.chat.permission.${props.chatId ?? '__new__'}`,
        next
      );
    } catch {
      // Best-effort persistence.
    }
    if (props.onChangePermissionMode) {
      Promise.resolve(props.onChangePermissionMode(next)).catch(() => {
        if (controlledPermission !== null) setPermissionMode(controlledPermission);
      });
    }
  };

  const insertTextAtEnd = (next: string): void => {
    props.onTextChange(next);
    try {
      textareaRef.current?.focus();
    } catch {
      // Ignore focus errors.
    }
  };

  const applyMention = (file: string): void => {
    const lineSuffix = /(?:^|\s)@[^\s@]*:(\d+(?:-\d+)?)$/.exec(props.text);
    const suffix = lineSuffix ? `:${lineSuffix[1]}` : '';
    const replaced = props.text.replace(/(?:^|\s)@([^\s@]*)$/, (full) => {
      const leading = full.startsWith(' ') || full.startsWith('\n') ? full[0] : '';
      return `${leading ?? ''}@${file}${suffix} `;
    });
    props.onMentionFile(file);
    insertTextAtEnd(replaced);
    backend.setMentionOpen(false);
  };

  const sendWithMode = async (
    deliveryMode: 'send' | 'queue' | 'steer'
  ): Promise<void> => {
    if (props.busy) return;
    const combined = largePaste
      ? `${props.text}${props.text.trim().length > 0 ? '\n\n' : ''}${largePaste.content}`
      : props.text;
    const trimmed = combined.trim();
    const uploadedFiles = props.uploadedFiles ?? [];
    if (trimmed.length === 0 && uploadedFiles.length === 0) return;
    if (trimmed === '/compact') {
      props.onTextChange('');
      setLargePaste(null);
      props.onCompact();
      return;
    }
    if (trimmed === '/btw' || trimmed.startsWith('/btw ')) {
      const question = trimmed.slice('/btw'.length).trim();
      if (question.length === 0) {
        props.onTextChange('/btw ');
        notice('请输入要旁路快问的问题，例如 /btw 刚才改了哪些文件？', 'info');
        return;
      }
      props.onTextChange('');
      setLargePaste(null);
      await Promise.resolve(props.onSideQuestion(question));
      return;
    }
    await Promise.resolve(props.onSend(deliveryMode, combined));
    setLargePaste(null);
  };

  const selectSlashItem = (item: SlashMenuItem): void => {
    if (item.id === 'compact') {
      props.onTextChange('');
      props.onCompact();
    } else if (item.id === 'btw') {
      insertTextAtEnd('/btw ');
    } else {
      insertTextAtEnd(`${item.label} `);
    }
  };

  const contextPercent = deriveContextPercent(props.detail);
  const isShellMode = props.text.trim().startsWith('!');
  const uploadedFiles = props.uploadedFiles ?? [];
  const hasSendableContent =
    props.text.trim().length > 0 ||
    Boolean(largePaste?.content) ||
    uploadedFiles.length > 0;

  return (
    <div
      className={`composer chat-composer ${dragActive ? 'drag-over' : ''}`}
      onDragOver={(event) => {
        const types = Array.from(event.dataTransfer?.types ?? []);
        if (!types.includes('Files')) return;
        event.preventDefault();
        setDragActive(true);
      }}
      onDragLeave={(event) => {
        if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
        setDragActive(false);
      }}
      onDrop={(event) => {
        const files = event.dataTransfer?.files;
        if (!files || files.length === 0) return;
        event.preventDefault();
        setDragActive(false);
        void uploadsRef.current?.uploadFiles(Array.from(files));
      }}
    >
      <PendingQueueBar
        queuedInputs={props.queuedInputs}
        busy={props.queueBusy}
        onEdit={props.onEditQueue}
        onSteer={props.onSteerQueue}
        onWithdraw={props.onWithdrawQueue}
      />
      <ComposerBanners
        isManager={isManager}
        inboxCount={backend.inboxCount}
        onFlushInbox={backend.flushInbox}
        permissionMode={permissionMode}
        onPermissionModeChange={changePermissionMode}
        chatId={props.chatId}
        stalled={backend.stalled}
        onInterrupt={props.onInterrupt}
      />
      {props.attachments.length > 0 ? (
        <div className="row wrap">
          {props.attachments.map((attachment) => (
            <span className="attachment-chip" key={attachment.path}>
              <FileText size={12} aria-hidden="true" />@{attachment.path}
              <button
                type="button"
                className="icon-btn"
                aria-label={`移除引用 ${attachment.path}`}
                style={{ width: 20, height: 20 }}
                onClick={() => props.onRemoveAttachment(attachment.path)}
              >
                <X size={11} aria-hidden="true" />
              </button>
            </span>
          ))}
        </div>
      ) : null}
      <ComposerUploads
        ref={uploadsRef}
        chatId={props.chatId}
        uploadedFiles={uploadedFiles}
        onUploadedFilesChange={(files) => props.onUploadedFilesChange?.(files)}
      />
      {dragActive ? <span className="small muted">松开即可流式上传到当前对话</span> : null}
      <ComposerPopovers
        largePaste={largePaste}
        onTogglePaste={() =>
          setLargePaste((previous) =>
            previous ? { ...previous, expanded: !previous.expanded } : previous
          )
        }
        onRemovePaste={() => setLargePaste(null)}
        slashOpen={backend.slashOpen}
        slashItems={backend.slashItems}
        onSelectSlash={selectSlashItem}
        mentionOpen={backend.mentionOpen}
        mentionFiles={backend.mentionFiles}
        fileIndexLoaded={backend.fileIndexLoaded}
        onApplyMention={applyMention}
        isShellMode={isShellMode}
      />
      <div className="composer-area">
        <textarea
          ref={textareaRef}
          className="textarea grow"
          aria-label="消息内容"
          placeholder={
            props.running
              ? '输入消息，发送后将进入排队队列（或使用插话）… 支持 / 命令、@ 文件、! 本地 Shell'
              : '输入消息；/ 技能与 /btw 旁路快问、@ 引用文件、! 本地 Shell（Ctrl/Cmd+Enter 发送）'
          }
          value={props.text}
          onChange={(event) => {
            props.onTextChange(event.target.value);
            setHistoryIndex(null);
          }}
          onPaste={(event) => {
            const files = event.clipboardData?.files;
            const pastedFiles: File[] = [];
            if (files && files.length > 0) {
              pastedFiles.push(...Array.from(files));
            } else {
              for (const item of Array.from(event.clipboardData?.items ?? [])) {
                if (item.kind !== 'file') continue;
                const file = item.getAsFile();
                if (file) pastedFiles.push(file);
              }
            }
            if (pastedFiles.length > 0) {
              event.preventDefault();
              void uploadsRef.current?.uploadFiles(pastedFiles);
              return;
            }
            const pasted = event.clipboardData?.getData('text/plain') ?? '';
            if (pasted.length === 0) return;
            const lines = pasted.split(/\r?\n/).length;
            const bytes = new Blob([pasted]).size;
            if (lines > 150 || bytes > 8 * 1024) {
              event.preventDefault();
              setLargePaste({ content: pasted, lines, bytes, expanded: false });
            }
          }}
          onKeyDown={(event) => {
            if (
              event.key === 'ArrowUp' &&
              props.text.length === 0 &&
              props.historyTexts.length > 0
            ) {
              event.preventDefault();
              const nextIndex =
                historyIndex === null
                  ? props.historyTexts.length - 1
                  : Math.max(0, historyIndex - 1);
              setHistoryIndex(nextIndex);
              props.onTextChange(props.historyTexts[nextIndex] ?? '');
              return;
            }
            if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
              event.preventDefault();
              void sendWithMode(props.running ? 'queue' : 'send');
            }
          }}
        />
        {props.running ? (
          <button
            type="button"
            className="btn primary"
            onClick={() => void sendWithMode('queue')}
            disabled={props.busy || !hasSendableContent}
          >
            <Send size={14} aria-hidden="true" />
            排队发送
          </button>
        ) : (
          <button
            type="button"
            className="btn primary"
            onClick={() => void sendWithMode('send')}
            disabled={props.busy || !hasSendableContent}
          >
            <Send size={14} aria-hidden="true" />
            {isShellMode ? '运行命令' : '发送'}
          </button>
        )}
      </div>
      <ComposerToolbar
        chatId={props.chatId}
        profileId={props.profileId}
        profiles={props.profiles}
        runtimeId={props.runtimeId}
        model={props.model}
        effort={props.effort}
        runtimes={props.runtimes}
        running={props.running}
        busy={props.busy}
        text={props.text}
        compactBusy={props.compactBusy}
        cwd={props.cwd}
        permissionMode={permissionMode}
        onPermissionModeChange={changePermissionMode}
        showAutonomy={props.showAutonomy}
        autonomyMode={props.autonomyMode}
        onChangeProfile={props.onChangeProfile}
        onChangeAutonomy={props.onChangeAutonomy}
        onSwitchRuntime={props.onSwitchRuntime}
        onResetDefaults={props.onResetDefaults}
        stash={stash}
        onStash={() => {
          if (props.text.trim().length === 0) return;
          persistStash([...stash, props.text]);
          props.onTextChange('');
        }}
        onRestoreStash={(index) => {
          const value = stash[index];
          if (value !== undefined) props.onTextChange(value);
        }}
        onClearStash={() => persistStash([])}
        contextPercent={contextPercent}
        onCompact={props.onCompact}
        onSteerClick={() => void sendWithMode('steer')}
        onInterrupt={props.onInterrupt}
        onInsertAt={() => insertTextAtEnd(`${props.text}@`)}
      />
    </div>
  );
}
