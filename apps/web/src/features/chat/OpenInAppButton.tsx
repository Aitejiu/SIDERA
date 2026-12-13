import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore
} from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, Code2, FolderOpen, Terminal } from 'lucide-react';

import { ApiError, chatApi } from '../../shared/api/client.js';
import { isTopOverlay, pushOverlay, removeOverlay } from '../../shared/ui/overlayStack.js';
import { useContainedPopoverStyle } from './useContainedPopoverStyle.js';
import type { LocalAppDescriptor, OpenLocalWorkspaceTargetReceipt } from './types.js';

export const OPEN_IN_APP_CHOICE_STORAGE_KEY = 'sidera.open-in-app.choice';

const FALLBACK_SYSTEM_APPS: readonly LocalAppDescriptor[] = [
  {
    id: 'reveal',
    name: '在访达中显示',
    kind: 'system',
    available: true,
    supportsLine: false
  },
  {
    id: 'system-default',
    name: '默认应用打开',
    kind: 'system',
    available: true,
    supportsLine: false
  }
];

let cachedApps: readonly LocalAppDescriptor[] | null = null;
let inflightApps: Promise<readonly LocalAppDescriptor[]> | null = null;
const appListListeners = new Set<() => void>();
const choiceListeners = new Set<() => void>();

function notifyAppList() {
  for (const listener of appListListeners) listener();
}

function notifyChoice() {
  for (const listener of choiceListeners) listener();
}

function readStoredAppChoice(): string | null {
  try {
    if (typeof window === 'undefined') return null;
    const raw = window.localStorage.getItem(OPEN_IN_APP_CHOICE_STORAGE_KEY);
    return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : null;
  } catch {
    return null;
  }
}

/** Pure read helper for surfaces that only submit a remembered appId. */
export function getPreferredLocalAppId(): string | null {
  return readStoredAppChoice();
}

function writeStoredAppChoice(appId: string): void {
  try {
    if (typeof window !== 'undefined') {
      window.localStorage.setItem(OPEN_IN_APP_CHOICE_STORAGE_KEY, appId);
    }
  } catch {
    // Ignore storage denial in locked-down contexts.
  }
  notifyChoice();
}

function loadLocalAppsOnce(): Promise<readonly LocalAppDescriptor[]> {
  if (cachedApps !== null) return Promise.resolve(cachedApps);
  if (inflightApps !== null) return inflightApps;
  inflightApps = chatApi
    .getLocalApps()
    .then((result) => {
      const list = Array.isArray(result.apps) && result.apps.length > 0
        ? result.apps
        : FALLBACK_SYSTEM_APPS;
      cachedApps = list;
      notifyAppList();
      return list;
    })
    .catch(() => {
      // A transient discovery failure must not become a permanent catalog fact.
      // Keep the cache empty so a later mount/retry can discover real editors.
      return FALLBACK_SYSTEM_APPS;
    })
    .finally(() => {
      inflightApps = null;
    });
  return inflightApps;
}

/** Reset cached local apps list cleanly between isolated test suites. */
export function clearLocalAppsCacheForTest(): void {
  cachedApps = null;
  inflightApps = null;
}

function useLocalAppsCatalog(): readonly LocalAppDescriptor[] {
  const apps = useSyncExternalStore(
    (listener) => {
      appListListeners.add(listener);
      return () => appListListeners.delete(listener);
    },
    () => cachedApps ?? FALLBACK_SYSTEM_APPS,
    () => FALLBACK_SYSTEM_APPS
  );

  useEffect(() => {
    if (cachedApps === null) {
      void loadLocalAppsOnce();
    }
  }, []);

  return apps;
}

function usePreferredLocalAppId(): string | null {
  return useSyncExternalStore(
    (listener) => {
      choiceListeners.add(listener);
      return () => choiceListeners.delete(listener);
    },
    readStoredAppChoice,
    () => null
  );
}

function resolvePreferredApp(
  apps: readonly LocalAppDescriptor[],
  storedId: string | null
): LocalAppDescriptor {
  if (storedId !== null) {
    const matched = apps.find((item) => item.id === storedId && item.available);
    if (matched) return matched;
  }
  const firstEditor = apps.find((item) => item.kind === 'editor' && item.available);
  if (firstEditor) return firstEditor;
  const reveal = apps.find((item) => item.id === 'reveal' && item.available);
  if (reveal) return reveal;
  return apps.find((item) => item.available) ?? FALLBACK_SYSTEM_APPS[0]!;
}

export interface OpenInAppButtonProps {
  readonly chatId: string;
  readonly relativePath?: string;
  readonly line?: number;
  readonly compact?: boolean;
  readonly disabled?: boolean;
  readonly className?: string;
  readonly caretAriaLabel?: string;
  readonly onOpened?: (receipt: OpenLocalWorkspaceTargetReceipt) => void;
  readonly onError?: (message: string) => void;
}

function openLocalErrorLabel(error: unknown): string {
  if (error instanceof ApiError) {
    switch (error.reasonCode) {
      case 'workspace_no_directory':
        return '尚未关联工作区目录';
      case 'workspace_not_authorized':
        return '工作区不在允许范围内';
      case 'workspace_path_invalid':
        return '路径无效或不存在';
      case 'workspace_path_not_found':
        return '未在当前工作区找到目标文件或目录';
      case 'workspace_path_ambiguous':
        return error.message;
      case 'workspace_symlink_refused':
        return '出于安全限制，暂不支持直接打开符号链接';
      case 'local_app_unavailable':
        return '所选本机应用不可用';
      case 'local_open_failed':
        return `本机打开失败：${error.message}`;
      default:
        return error.message;
    }
  }
  return error instanceof Error ? error.message : String(error);
}

export function OpenInAppButton({
  chatId,
  relativePath,
  line,
  compact = false,
  disabled = false,
  className,
  caretAriaLabel = '选择打开方式',
  onOpened,
  onError
}: OpenInAppButtonProps) {
  const apps = useLocalAppsCatalog();
  const storedId = usePreferredLocalAppId();
  const preferred = resolvePreferredApp(apps, storedId);

  const [menuOpen, setMenuOpen] = useState(false);
  const [opening, setOpening] = useState(false);
  const [inlineError, setInlineError] = useState<string | null>(null);
  const openingRef = useRef(false);
  const mountedRef = useRef(true);
  const primaryBtnRef = useRef<HTMLButtonElement | null>(null);
  const caretBtnRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const overlayTokenRef = useRef<symbol>(Symbol('open-in-app-menu'));
  const targetKey = `${chatId}\u0000${relativePath ?? ''}\u0000${line ?? ''}`;
  const targetKeyRef = useRef(targetKey);
  targetKeyRef.current = targetKey;
  const popoverStyle = useContainedPopoverStyle(
    caretBtnRef,
    menuOpen,
    224,
    'end',
    'auto',
    'fixed'
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setInlineError(null);
    setMenuOpen(false);
  }, [chatId, line, relativePath]);

  useEffect(() => {
    if (!menuOpen) return;
    const focusFrame = window.requestAnimationFrame(() => {
      menuRef.current
        ?.querySelector<HTMLButtonElement>('[role="menuitemradio"]:not([disabled])')
        ?.focus();
    });
    return () => window.cancelAnimationFrame(focusFrame);
  }, [menuOpen]);

  useEffect(() => {
    if (!menuOpen) return;
    pushOverlay(overlayTokenRef.current);
    return () => removeOverlay(overlayTokenRef.current);
  }, [menuOpen]);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target === null) return;
      if (menuRef.current?.contains(target) || caretBtnRef.current?.contains(target)) {
        return;
      }
      setMenuOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (!isTopOverlay(overlayTokenRef.current)) return;
      event.preventDefault();
      event.stopPropagation();
      setMenuOpen(false);
      caretBtnRef.current?.focus();
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [menuOpen]);

  const executeOpen = useCallback(
    async (app: LocalAppDescriptor) => {
      if (openingRef.current || disabled) return;
      const requestTargetKey = targetKey;
      openingRef.current = true;
      setMenuOpen(false);
      setOpening(true);
      setInlineError(null);
      try {
        const lineArg =
          relativePath !== undefined &&
          app.supportsLine &&
          line !== undefined &&
          Number.isInteger(line) &&
          line >= 1
            ? line
            : undefined;
        const receipt = await chatApi.openLocalWorkspaceTarget(chatId, {
          ...(relativePath === undefined ? {} : { relativePath }),
          ...(lineArg === undefined ? {} : { line: lineArg }),
          appId: app.id
        });
        if (!mountedRef.current || targetKeyRef.current !== requestTargetKey) return;
        onOpened?.(receipt);
      } catch (error) {
        if (!mountedRef.current || targetKeyRef.current !== requestTargetKey) return;
        const msg = openLocalErrorLabel(error);
        setInlineError(msg);
        onError?.(msg);
      } finally {
        if (mountedRef.current) {
          openingRef.current = false;
          setOpening(false);
          window.requestAnimationFrame(() => {
            if (
              mountedRef.current &&
              targetKeyRef.current === requestTargetKey &&
              primaryBtnRef.current !== null &&
              !primaryBtnRef.current.disabled
            ) {
              primaryBtnRef.current.focus();
            }
          });
        }
      }
    },
    [chatId, disabled, line, onError, onOpened, relativePath, targetKey]
  );

  const primaryDisabled = disabled || !preferred.available;
  const targetLabel = relativePath ? ` ${relativePath}` : '';
  const openActionLabel =
    preferred.kind === 'system'
      ? `${preferred.name}${targetLabel}`
      : `在 ${preferred.name} 打开${targetLabel}`;
  const primaryTitle = `${
    preferred.kind === 'system'
      ? `${preferred.name}${relativePath ? `：${relativePath}` : ''}`
      : `在 ${preferred.name} 打开${relativePath ? `文件 ${relativePath}` : '工作区目录'}`
  }${inlineError ? `（${inlineError}）` : ''}`;
  const PrimaryIcon =
    preferred.kind === 'editor'
      ? Code2
      : preferred.kind === 'terminal'
        ? Terminal
        : FolderOpen;

  return (
    <span
      className={`open-in-app${compact ? ' is-compact' : ''}${inlineError ? ' has-error' : ''}${
        className ? ` ${className}` : ''
      }`}
      onClick={(event) => event.stopPropagation()}
    >
      <button
        ref={primaryBtnRef}
        type="button"
        className="open-in-app__primary"
        aria-label={openActionLabel}
        title={primaryTitle}
        disabled={primaryDisabled}
        aria-disabled={primaryDisabled || opening}
        aria-busy={opening}
        onClick={() => {
          if (primaryDisabled || opening) return;
          void executeOpen(preferred);
        }}
      >
        <PrimaryIcon size={compact ? 12 : 13} aria-hidden="true" />
        {compact ? null : <span className="open-in-app__label">{preferred.name}</span>}
      </button>
      <button
        ref={caretBtnRef}
        type="button"
        className={`open-in-app__caret${menuOpen ? ' is-open' : ''}`}
        aria-label={caretAriaLabel}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        title="选择本机编辑器、终端或系统打开方式"
        disabled={disabled}
        aria-disabled={disabled || opening}
        onClick={() => {
          if (disabled || opening) return;
          setMenuOpen((open) => !open);
        }}
      >
        <ChevronDown size={11} aria-hidden="true" />
      </button>

      {menuOpen && typeof document !== 'undefined' ? createPortal(
        <div
          ref={menuRef}
          className="composer-popover open-in-app__menu"
          data-open-in-app-menu="true"
          role="menu"
          aria-label="打开方式列表"
          style={{ ...popoverStyle, zIndex: 150 }}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              if (!isTopOverlay(overlayTokenRef.current)) return;
              event.preventDefault();
              event.stopPropagation();
              setMenuOpen(false);
              caretBtnRef.current?.focus();
              return;
            }
            const options = [
              ...(menuRef.current?.querySelectorAll<HTMLButtonElement>(
                '[role="menuitemradio"]:not([disabled])'
              ) ?? [])
            ];
            if (options.length === 0) return;
            if (event.key === 'Tab') {
              event.preventDefault();
              event.stopPropagation();
              const active = document.activeElement as HTMLButtonElement | null;
              const index = active === null ? -1 : options.indexOf(active);
              const nextIndex = event.shiftKey
                ? index <= 0
                  ? options.length - 1
                  : index - 1
                : index < 0 || index >= options.length - 1
                  ? 0
                  : index + 1;
              options[nextIndex]?.focus();
              return;
            }
            if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
            event.preventDefault();
            event.stopPropagation();
            const active = document.activeElement as HTMLButtonElement | null;
            const index = active === null ? -1 : options.indexOf(active);
            const nextIndex =
              event.key === 'Home'
                ? 0
                : event.key === 'End'
                  ? options.length - 1
                  : event.key === 'ArrowDown'
                    ? (index + 1 + options.length) % options.length
                    : (index - 1 + options.length) % options.length;
            options[nextIndex]?.focus();
          }}
        >
          {apps.map((app) => {
            const isSelected = app.id === preferred.id;
            const OptionIcon =
              app.kind === 'editor' ? Code2 : app.kind === 'terminal' ? Terminal : FolderOpen;
            return (
              <button
                key={app.id}
                type="button"
                role="menuitemradio"
                aria-checked={isSelected}
                disabled={!app.available || opening}
                className={`open-in-app__option${isSelected ? ' is-selected' : ''}`}
                onClick={() => {
                  if (!app.available || opening) return;
                  writeStoredAppChoice(app.id);
                  primaryBtnRef.current?.focus();
                  void executeOpen(app);
                }}
              >
                <span className="open-in-app__option-main">
                  <OptionIcon size={12} aria-hidden="true" />
                  <span>{app.name}</span>
                  {app.supportsLine && relativePath !== undefined && line !== undefined ? (
                    <span className="open-in-app__line-tag">L{line}</span>
                  ) : null}
                </span>
                {isSelected ? <Check size={12} aria-hidden="true" /> : null}
              </button>
            );
          })}
          {inlineError ? (
            <p className="composer-popover__error" role="status">
              {inlineError}
            </p>
          ) : null}
        </div>,
        document.body
      ) : null}

      {inlineError && !menuOpen && !compact ? (
        <span className="open-in-app__error" role="status" title={inlineError}>
          {inlineError}
        </span>
      ) : null}
    </span>
  );
}
