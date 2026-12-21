import * as React from 'react';
import { ChevronDown, Search, X } from 'lucide-react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { highlightCode } from './code-highlight';
import { resolveWorkspaceFile } from './file-links';
import { MermaidBlock } from './mermaid-block';

export type NoticeTone = 'info' | 'ok' | 'warn' | 'bad';

export interface NoticeItem {
  readonly id: number;
  readonly message: string;
  readonly tone: NoticeTone;
}

type NoticeListener = (item: NoticeItem) => void;
const noticeListeners = new Set<NoticeListener>();
let nextNoticeId = 0;

export function notice(message: string, tone: NoticeTone = 'info'): void {
  const item: NoticeItem = { id: (nextNoticeId += 1), message, tone };
  for (const listener of [...noticeListeners]) {
    try {
      listener(item);
    } catch {
      // Notice observers must never break actions.
    }
  }
}

export function NoticeHost(): React.ReactElement | null {
  const [items, setItems] = React.useState<NoticeItem[]>([]);

  React.useEffect(() => {
    const timers = new Map<number, ReturnType<typeof setTimeout>>();
    const listener: NoticeListener = (item) => {
      setItems((previous) => [...previous.slice(-3), item]);
      const timer = setTimeout(() => {
        timers.delete(item.id);
        setItems((previous) => previous.filter((entry) => entry.id !== item.id));
      }, 4200);
      timers.set(item.id, timer);
    };
    noticeListeners.add(listener);
    return () => {
      noticeListeners.delete(listener);
      for (const timer of timers.values()) clearTimeout(timer);
    };
  }, []);

  if (items.length === 0) return null;
  return (
    <div className="toast-host" role="status" aria-live="polite">
      {items.map((item) => (
        <div key={item.id} className={`toast toast-${item.tone}`}>
          <span>{item.message}</span>
          <button
            type="button"
            className="toast-close"
            aria-label="关闭提示"
            onClick={() =>
              setItems((previous) => previous.filter((entry) => entry.id !== item.id))
            }
          >
            <X size={13} aria-hidden="true" />
          </button>
        </div>
      ))}
    </div>
  );
}

export interface ConfirmOptions {
  readonly title: string;
  readonly message: string;
  readonly confirmLabel?: string;
  readonly cancelLabel?: string;
  readonly danger?: boolean;
}

interface ConfirmRequest extends ConfirmOptions {
  readonly id: number;
  readonly resolve: (confirmed: boolean) => void;
}

type ConfirmListener = (request: ConfirmRequest | null) => void;
const confirmListeners = new Set<ConfirmListener>();
let activeConfirm: ConfirmRequest | null = null;
let nextConfirmId = 0;

export function askConfirm(options: ConfirmOptions): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    if (activeConfirm) {
      const previous = activeConfirm;
      activeConfirm = null;
      previous.resolve(false);
    }
    if (confirmListeners.size === 0) {
      resolve(false);
      return;
    }
    const request: ConfirmRequest = {
      ...options,
      id: (nextConfirmId += 1),
      resolve
    };
    activeConfirm = request;
    for (const listener of [...confirmListeners]) listener(request);
  });
}

export function ConfirmHost(): React.ReactElement | null {
  const [request, setRequest] = React.useState<ConfirmRequest | null>(activeConfirm);
  const confirmButtonRef = React.useRef<HTMLButtonElement | null>(null);
  const previousFocusRef = React.useRef<Element | null>(null);

  React.useEffect(() => {
    const listener: ConfirmListener = (next) => {
      if (next) previousFocusRef.current = document.activeElement;
      setRequest(next);
    };
    confirmListeners.add(listener);
    return () => {
      confirmListeners.delete(listener);
    };
  }, []);

  const finish = React.useCallback(
    (confirmed: boolean) => {
      const current = request;
      setRequest(null);
      if (activeConfirm === current) activeConfirm = null;
      const target = previousFocusRef.current;
      previousFocusRef.current = null;
      if (target instanceof HTMLElement) {
        try {
          target.focus();
        } catch {
          // Ignore focus restoration errors.
        }
      }
      current?.resolve(confirmed);
    },
    [request]
  );

  React.useEffect(() => {
    if (!request) return;
    confirmButtonRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        finish(false);
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [request, finish]);

  if (!request) return null;
  return (
    <div className="modal-backdrop" role="presentation">
      <div
        className="modal-card confirm-card"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="confirm-dialog-title"
        aria-describedby="confirm-dialog-desc"
      >
        <h2 id="confirm-dialog-title">{request.title}</h2>
        <p id="confirm-dialog-desc">{request.message}</p>
        <div className="modal-actions">
          <button type="button" className="btn ghost" onClick={() => finish(false)}>
            {request.cancelLabel ?? '取消'}
          </button>
          <button
            ref={confirmButtonRef}
            type="button"
            className={`btn ${request.danger ? 'danger' : 'primary'}`}
            onClick={() => finish(true)}
          >
            {request.confirmLabel ?? '确认'}
          </button>
        </div>
      </div>
    </div>
  );
}

export interface PickOption<T extends string | number> {
  readonly value: T;
  readonly label: string;
  readonly description?: string;
  readonly disabled?: boolean;
  readonly badge?: string;
}

export interface PickProps<T extends string | number> {
  readonly value: T;
  readonly options: readonly PickOption<T>[];
  readonly onChange: (value: T) => void;
  readonly ariaLabel: string;
  readonly placeholder?: string;
  readonly disabled?: boolean;
  readonly className?: string;
}

export function Pick<T extends string | number>(props: PickProps<T>): React.ReactElement {
  const [open, setOpen] = React.useState(false);
  const [activeIndex, setActiveIndex] = React.useState(0);
  const rootRef = React.useRef<HTMLDivElement | null>(null);
  const listId = React.useId();
  const selectedIndex = props.options.findIndex((option) => option.value === props.value);
  const selected = selectedIndex >= 0 ? props.options[selectedIndex] : undefined;

  const enabledOptions = React.useMemo(
    () => props.options.filter((option) => !option.disabled),
    [props.options]
  );

  const openMenu = (): void => {
    if (props.disabled) return;
    const firstEnabled = props.options.findIndex((option) => !option.disabled);
    setActiveIndex(selectedIndex >= 0 && !props.options[selectedIndex]?.disabled ? selectedIndex : Math.max(0, firstEnabled));
    setOpen(true);
  };

  const selectOption = (option: PickOption<T>): void => {
    if (option.disabled) return;
    props.onChange(option.value);
    setOpen(false);
  };

  React.useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent | TouchEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setOpen(false);
        return;
      }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        if (enabledOptions.length === 0) return;
        const current = props.options[activeIndex];
        const currentEnabledIndex = current && !current.disabled ? enabledOptions.indexOf(current) : -1;
        const delta = event.key === 'ArrowDown' ? 1 : -1;
        const nextEnabled =
          currentEnabledIndex < 0
            ? delta > 0
              ? 0
              : enabledOptions.length - 1
            : (currentEnabledIndex + delta + enabledOptions.length) % enabledOptions.length;
        const nextOption = enabledOptions[nextEnabled];
        const globalIndex = nextOption ? props.options.indexOf(nextOption) : 0;
        setActiveIndex(globalIndex >= 0 ? globalIndex : 0);
        return;
      }
      if (event.key === 'Enter') {
        event.preventDefault();
        const option = props.options[activeIndex];
        if (option) selectOption(option);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('touchstart', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('touchstart', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open, activeIndex, enabledOptions, props.options]);

  return (
    <div className={`pick ${props.className ?? ''}`} ref={rootRef}>
      <button
        type="button"
        className="pick-trigger"
        role="combobox"
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-controls={listId}
        aria-label={props.ariaLabel}
        disabled={props.disabled}
        onClick={() => (open ? setOpen(false) : openMenu())}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            if (!open) openMenu();
          } else if (event.key === 'Enter' || event.key === ' ') {
            if (!open) {
              event.preventDefault();
              openMenu();
            }
          } else if (event.key === 'Escape' && open) {
            event.preventDefault();
            setOpen(false);
          }
        }}
      >
        <span className="pick-value">{selected ? selected.label : (props.placeholder ?? '请选择')}</span>
        <ChevronDown size={14} aria-hidden="true" />
      </button>
      {open ? (
        <ul id={listId} className="pick-menu" role="listbox" aria-label={props.ariaLabel}>
          {props.options.map((option, index) => (
            <li
              key={String(option.value)}
              role="option"
              aria-selected={option.value === props.value}
              aria-disabled={option.disabled ? true : undefined}
              className={`pick-option ${index === activeIndex ? 'active' : ''} ${
                option.value === props.value ? 'selected' : ''
              } ${option.disabled ? 'disabled' : ''}`}
              onMouseEnter={() => {
                if (!option.disabled) setActiveIndex(index);
              }}
              onClick={() => selectOption(option)}
            >
              <span className="pick-option-label">{option.label}</span>
              {option.description ? (
                <span className="pick-option-desc">{option.description}</span>
              ) : null}
              {option.badge ? <span className="chip">{option.badge}</span> : null}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

export interface ModalProps {
  readonly open: boolean;
  readonly title: string;
  readonly onClose: () => void;
  readonly children: React.ReactNode;
  readonly footer?: React.ReactNode;
  readonly width?: number;
}

export function Modal(props: ModalProps): React.ReactElement | null {
  const titleId = React.useId();
  const dialogRef = React.useRef<HTMLDivElement | null>(null);
  const previousFocusRef = React.useRef<Element | null>(null);
  const onCloseRef = React.useRef(props.onClose);
  onCloseRef.current = props.onClose;

  React.useEffect(() => {
    if (!props.open) return;
    previousFocusRef.current = document.activeElement;
    try {
      dialogRef.current?.focus();
    } catch {
      // Ignore focus errors.
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onCloseRef.current();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      const target = previousFocusRef.current;
      previousFocusRef.current = null;
      if (target instanceof HTMLElement) {
        try {
          target.focus();
        } catch {
          // Ignore focus restoration errors.
        }
      }
    };
  }, [props.open]);

  if (!props.open) return null;
  return (
    <div
      className="modal-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onCloseRef.current();
      }}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="modal-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        style={props.width ? { maxWidth: props.width } : undefined}
      >
        <div className="modal-head">
          <h2 id={titleId}>{props.title}</h2>
          <button
            type="button"
            className="icon-btn"
            aria-label="关闭"
            onClick={() => onCloseRef.current()}
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>
        <div className="modal-body">{props.children}</div>
        {props.footer ? <div className="modal-actions">{props.footer}</div> : null}
      </div>
    </div>
  );
}

export interface AvatarProps {
  readonly avatar?: string | null;
  readonly name?: string;
  readonly size?: number;
}

export function Avatar(props: AvatarProps): React.ReactElement {
  const [failed, setFailed] = React.useState(false);
  React.useEffect(() => {
    setFailed(false);
  }, [props.avatar]);
  const size = props.size ?? 32;
  const key =
    typeof props.avatar === 'string' && props.avatar.startsWith('pixel:')
      ? props.avatar.slice('pixel:'.length)
      : null;
  if (key && !failed) {
    return (
      <img
        className="avatar avatar-img"
        src={`/avatars/${key}.png`}
        alt={props.name ? `${props.name} 头像` : `${key} 头像`}
        width={size}
        height={size}
        style={{ width: size, height: size }}
        draggable={false}
        onError={() => setFailed(true)}
      />
    );
  }
  const fallbackLabel = (props.name?.trim().slice(0, 1) ?? key?.slice(0, 1) ?? '?').toUpperCase();
  return (
    <span
      className="avatar avatar-fallback"
      style={{ width: size, height: size, fontSize: Math.max(11, Math.round(size * 0.42)) }}
      aria-label={props.name ? `${props.name} 头像` : undefined}
    >
      {fallbackLabel}
    </span>
  );
}

const RUNTIME_LABELS: Readonly<Record<string, string>> = {
  claude: 'Claude',
  codex: 'Codex',
  antigravity: 'Antigravity',
  opencode: 'OpenCode',
  pi: 'Pi',
  dsh: 'dsh',
  kimi: 'Kimi',
  grok: 'Grok',
  qwen: 'Qwen',
  factory: 'Factory',
  qoder: 'Qoder',
  codebuddy: 'CodeBuddy',
  devin: 'Devin',
  bottega: 'Bottega',
  muse: 'Muse Code'
};

export function runtimeDisplayName(runtimeId: string | null | undefined): string {
  const id = (runtimeId ?? '').trim();
  if (id.length === 0) return '未指定';
  return RUNTIME_LABELS[id.toLowerCase()] ?? id;
}

export function RuntimeBadge(props: {
  readonly runtimeId?: string | null;
  readonly model?: string | null;
}): React.ReactElement {
  const rawId = (props.runtimeId ?? '').trim();
  const key = rawId.toLowerCase() || 'unknown';
  const label = runtimeDisplayName(rawId);
  return (
    <span
      className={`runtime-badge runtime-${key}`}
      data-runtime={key}
      title={props.model ? `${label} · ${props.model}` : label}
    >
      <span className="runtime-dot" aria-hidden="true" />
      <span>{label}</span>
      {props.model ? <span className="runtime-model">{props.model}</span> : null}
    </span>
  );
}

export interface TabItem {
  readonly id: string;
  readonly label: string;
  readonly icon?: React.ReactNode;
}

export function Tabs(props: {
  readonly tabs: readonly TabItem[];
  readonly active: string;
  readonly onChange: (id: string) => void;
  readonly ariaLabel?: string;
}): React.ReactElement {
  return (
    <div className="tabs" role="tablist" aria-label={props.ariaLabel}>
      {props.tabs.map((tab) => (
        <button
          key={tab.id}
          type="button"
          role="tab"
          aria-selected={props.active === tab.id}
          className={`tab ${props.active === tab.id ? 'active' : ''}`}
          onClick={() => props.onChange(tab.id)}
        >
          {tab.icon}
          <span>{tab.label}</span>
        </button>
      ))}
    </div>
  );
}

export function SearchBox(props: {
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly placeholder?: string;
  readonly ariaLabel?: string;
}): React.ReactElement {
  return (
    <label className="search-box">
      <Search size={14} aria-hidden="true" />
      <input
        type="search"
        value={props.value}
        onChange={(event) => props.onChange(event.target.value)}
        placeholder={props.placeholder ?? '搜索'}
        aria-label={props.ariaLabel ?? props.placeholder ?? '搜索'}
      />
    </label>
  );
}

export function MarkdownView(props: {
  readonly content: string;
  readonly className?: string;
  readonly workspaceFiles?: readonly string[];
  readonly cwd?: string;
  readonly onOpenFile?: (path: string, lineStart?: number, lineEnd?: number) => void;
}): React.ReactElement {
  const fileResolver = (
    raw: string
  ): { readonly path: string; readonly lineStart?: number; readonly lineEnd?: number } | null => {
    if (!props.workspaceFiles || props.workspaceFiles.length === 0 || !props.onOpenFile) {
      return null;
    }
    return resolveWorkspaceFile(raw, props.workspaceFiles, props.cwd);
  };
  const linkifiedContent =
    props.onOpenFile && props.workspaceFiles && props.workspaceFiles.length > 0
      ? props.content.replace(
          /(?<!\()(file:\/\/\/[^\s<>)"']+#L\d+(?:-L?\d+)?)/g,
          '[$1](<$1>)'
        )
      : props.content;
  return (
    <div className={`markdown ${props.className ?? ''}`}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          pre({ children }) {
            if (React.isValidElement(children)) {
              const childProps = children.props as {
                readonly className?: string;
                readonly children?: React.ReactNode;
              };
              const className = childProps.className ?? '';
              const languageMatch = /language-([A-Za-z0-9_-]+)/.exec(className);
              const raw = String(childProps.children ?? '').replace(/\n$/, '');
              if (languageMatch?.[1]?.toLowerCase() === 'mermaid') {
                return <MermaidBlock code={raw} />;
              }
              if (languageMatch?.[1]) {
                return (
                  <pre className="md-code-block" data-language={languageMatch[1]}>
                    <code
                      dangerouslySetInnerHTML={{
                        __html: highlightCode(raw, languageMatch[1])
                      }}
                    />
                  </pre>
                );
              }
            }
            return <pre>{children}</pre>;
          },
          code({ className, children }) {
            const raw = String(children ?? '');
            if (!className && raw.trim().length > 0) {
              const resolved = fileResolver(raw.replace(/\n$/, ''));
              if (resolved && props.onOpenFile) {
                return (
                  <button
                    type="button"
                    className="smart-file-chip"
                    data-file-chip={resolved.path}
                    title={`打开 ${resolved.path}`}
                    onClick={() =>
                      props.onOpenFile?.(
                        resolved.path,
                        resolved.lineStart,
                        resolved.lineEnd
                      )
                    }
                  >
                    {raw.replace(/\n$/, '')}
                  </button>
                );
              }
            }
            return <code className={className}>{children}</code>;
          },
          a({ href, children }) {
            const rawHref = typeof href === 'string' ? href : '';
            if (rawHref.startsWith('file://')) {
              const resolved = fileResolver(rawHref);
              if (resolved && props.onOpenFile) {
                return (
                  <button
                    type="button"
                    className="smart-file-chip"
                    data-file-chip={resolved.path}
                    title={`打开 ${resolved.path}`}
                    onClick={() =>
                      props.onOpenFile?.(
                        resolved.path,
                        resolved.lineStart,
                        resolved.lineEnd
                      )
                    }
                  >
                    {children}
                  </button>
                );
              }
            }
            return <a href={href}>{children}</a>;
          }
        }}
      >
        {linkifiedContent}
      </ReactMarkdown>
    </div>
  );
}

export function Spinner(props: { readonly label?: string }): React.ReactElement {
  return (
    <div className="spinner-row" role="status">
      <span className="spinner" aria-hidden="true" />
      <span>{props.label ?? '加载中…'}</span>
    </div>
  );
}

export function EmptyState(props: {
  readonly title: string;
  readonly hint?: string;
  readonly action?: React.ReactNode;
}): React.ReactElement {
  return (
    <div className="empty-state">
      <div className="empty-state-title">{props.title}</div>
      {props.hint ? <div className="empty-state-hint">{props.hint}</div> : null}
      {props.action ? <div className="empty-state-action">{props.action}</div> : null}
    </div>
  );
}
