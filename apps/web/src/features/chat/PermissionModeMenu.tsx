import { useEffect, useRef, useState } from 'react';
import { Check, ChevronDown, Lock, Shield, ShieldCheck } from 'lucide-react';

import type { ExecutionPermissionMode, RuntimeInstallation } from './types.js';
import { useContainedPopoverStyle } from './useContainedPopoverStyle.js';
import { isTopOverlay, pushOverlay, removeOverlay } from '../../shared/ui/overlayStack.js';

export interface PermissionModeOption {
  readonly mode: ExecutionPermissionMode;
  readonly label: string;
  readonly shortLabel: string;
  readonly description: string;
}

export const EXECUTION_PERMISSION_MODES: readonly ExecutionPermissionMode[] = [
  'full-access',
  'auto',
  'accept-edits',
  'plan',
  'inherit'
];

export const PERMISSION_MODE_OPTIONS: readonly PermissionModeOption[] = [
  {
    mode: 'full-access',
    label: '全自动',
    shortLabel: '全自动',
    description: '免确认执行授权目录内的读写与命令'
  },
  {
    mode: 'auto',
    label: '智能批准 · Auto',
    shortLabel: 'Auto',
    description: '自动执行常规安全步骤，高风险变更询问确认'
  },
  {
    mode: 'accept-edits',
    label: '自动接受编辑',
    shortLabel: '自动接受编辑',
    description: '自动应用文件修改，终端命令按规则把关'
  },
  {
    mode: 'plan',
    label: '只读规划',
    shortLabel: '只读规划',
    description: '只读梳理上下文与实施计划，禁止写入文件'
  },
  {
    mode: 'inherit',
    label: '继承本机配置',
    shortLabel: '继承本机配置',
    description: '遵循当前本机 CLI 自己的默认权限设置'
  }
];

export function permissionModeLabel(mode?: ExecutionPermissionMode): string {
  const target = mode ?? 'full-access';
  return PERMISSION_MODE_OPTIONS.find((item) => item.mode === target)?.label ?? '全自动';
}

export function permissionModeShortLabel(mode?: ExecutionPermissionMode): string {
  const target = mode ?? 'full-access';
  return PERMISSION_MODE_OPTIONS.find((item) => item.mode === target)?.shortLabel ?? '全自动';
}

/**
 * Returns `null` when runtime metadata or its `permissionModes` capability is
 * unavailable/loading so consumers fail closed for unverified presets instead
 * of assuming support. When present, restricts modes to `constraints.supportedModes`.
 */
export function resolveSupportedPermissionModes(
  runtime?: RuntimeInstallation
): ReadonlySet<ExecutionPermissionMode> | null {
  const cap = runtime?.capabilities?.permissionModes;
  if (cap === undefined) return null;
  if (cap.status !== 'supported') return new Set();
  const rawModes = cap.constraints?.supportedModes;
  if (!Array.isArray(rawModes)) return new Set();
  const supported = new Set<ExecutionPermissionMode>();
  for (const item of rawModes) {
    if (
      typeof item === 'string' &&
      (EXECUTION_PERMISSION_MODES as readonly string[]).includes(item)
    ) {
      supported.add(item as ExecutionPermissionMode);
    }
  }
  return supported;
}

/**
 * Shared capability gate: when runtime capability discovery has not yet
 * settled (`supportedModes === null`), only `'full-access'` is treated as
 * verified selectable; unconfirmed modes stay conservatively disabled.
 */
export function isPermissionModeSelectable(
  mode: ExecutionPermissionMode,
  supportedModes: ReadonlySet<ExecutionPermissionMode> | null | undefined
): boolean {
  if (supportedModes === null || supportedModes === undefined) {
    return mode === 'full-access';
  }
  return supportedModes.has(mode);
}

export type PermissionSlashParseResult =
  | { readonly kind: 'menu' }
  | { readonly kind: 'set'; readonly mode: ExecutionPermissionMode }
  | { readonly kind: 'invalid'; readonly raw: string }
  | null;

export function parsePermissionSlashCommand(value: string): PermissionSlashParseResult {
  const trimmed = value.trim();
  if (!/^\/permission(?:\s+|$)/i.test(trimmed)) return null;
  const rest = trimmed.replace(/^\/permission\s*/i, '').trim().toLowerCase();
  if (rest === '') return { kind: 'menu' };
  if ((EXECUTION_PERMISSION_MODES as readonly string[]).includes(rest)) {
    return { kind: 'set', mode: rest as ExecutionPermissionMode };
  }
  return { kind: 'invalid', raw: rest };
}

export interface PermissionModeMenuProps {
  readonly value: ExecutionPermissionMode;
  readonly isOverride?: boolean;
  readonly supportedModes?: ReadonlySet<ExecutionPermissionMode> | null;
  readonly disabled?: boolean;
  readonly disabledReason?: string | null;
  readonly busy?: boolean;
  readonly externalOpenSignal?: number;
  readonly onSelect: (mode: ExecutionPermissionMode | null) => Promise<void> | void;
  readonly onReturnFocus?: () => void;
  readonly buttonClassName?: string;
}

export function PermissionModeMenu({
  value,
  isOverride = false,
  supportedModes = null,
  disabled = false,
  disabledReason = null,
  busy = false,
  externalOpenSignal = 0,
  onSelect,
  onReturnFocus,
  buttonClassName
}: PermissionModeMenuProps) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const tokenRef = useRef<symbol>(Symbol('permission-mode-menu'));
  const onReturnFocusRef = useRef(onReturnFocus);
  onReturnFocusRef.current = onReturnFocus;
  const lastSignalRef = useRef(externalOpenSignal);
  const popoverStyle = useContainedPopoverStyle(triggerRef, open, 312, 'start');

  useEffect(() => {
    if (externalOpenSignal !== lastSignalRef.current) {
      lastSignalRef.current = externalOpenSignal;
      if (!disabled && disabledReason === null) {
        setOpen(true);
      }
    }
  }, [disabled, disabledReason, externalOpenSignal]);

  useEffect(() => {
    if (!open) return;
    pushOverlay(tokenRef.current);
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target === null) return;
      if (menuRef.current?.contains(target) || triggerRef.current?.contains(target)) {
        return;
      }
      setOpen(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (!isTopOverlay(tokenRef.current)) return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      (onReturnFocusRef.current ?? (() => triggerRef.current?.focus()))();
    };
    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown, true);
    return () => {
      removeOverlay(tokenRef.current);
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [open]);

  const Icon =
    value === 'plan' ? Lock : value === 'auto' || value === 'accept-edits' ? ShieldCheck : Shield;
  const triggerDisabled = disabled || busy || disabledReason !== null;

  return (
    <div className="composer-picker-anchor">
      <button
        ref={triggerRef}
        type="button"
        className={`composer-pill composer-permission-pill${open ? ' is-open' : ''}${
          value === 'plan' ? ' is-plan' : ''
        }${isOverride ? ' is-override' : ''}${buttonClassName ? ` ${buttonClassName}` : ''}`}
        aria-label="权限模式"
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={triggerDisabled}
        title={disabledReason ?? `权限模式：${permissionModeLabel(value)}`}
        onClick={() => setOpen((current) => !current)}
      >
        <Icon size={13} aria-hidden="true" />
        <span className="composer-pill__text">{permissionModeShortLabel(value)}</span>
        <ChevronDown size={12} aria-hidden="true" />
      </button>

      {open ? (
        <div
          ref={menuRef}
          className="composer-popover composer-permission-menu"
          role="menu"
          aria-label="权限模式选择"
          style={popoverStyle}
        >
          <div className="composer-popover__head">
            <strong>执行权限模式</strong>
            <span className="composer-popover__sub">
              {isOverride ? '本对话已自定义' : '跟随当前智能体'}
            </span>
          </div>

          <div className="composer-permission-menu__list">
            {PERMISSION_MODE_OPTIONS.map((option) => {
              const capabilityUnknown = supportedModes === null;
              const supported = isPermissionModeSelectable(option.mode, supportedModes);
              const selected = value === option.mode;
              const unsupportedLabel = capabilityUnknown
                ? '正在加载或未确认运行时权限能力'
                : '当前运行时不支持';
              return (
                <button
                  key={option.mode}
                  type="button"
                  role="menuitemradio"
                  aria-checked={selected}
                  disabled={busy || !supported}
                  className={`composer-permission-menu__option${selected ? ' is-selected' : ''}`}
                  onClick={async () => {
                    if (!supported || busy) return;
                    setOpen(false);
                    await onSelect(option.mode);
                    (onReturnFocus ?? (() => triggerRef.current?.focus()))();
                  }}
                >
                  <span className="composer-permission-menu__row-top">
                    <span className="composer-permission-menu__label">{option.label}</span>
                    <span className="composer-permission-menu__badges">
                      {!supported ? (
                        <span className="composer-permission-menu__unsupported">
                          {unsupportedLabel}
                        </span>
                      ) : null}
                      {selected ? <Check size={13} aria-hidden="true" /> : null}
                    </span>
                  </span>
                  <span className="composer-permission-menu__desc">{option.description}</span>
                </button>
              );
            })}
          </div>

          {isOverride ? (
            <div className="composer-permission-menu__footer">
              <button
                type="button"
                className="quiet-button"
                disabled={busy}
                onClick={async () => {
                  setOpen(false);
                  await onSelect(null);
                  (onReturnFocus ?? (() => triggerRef.current?.focus()))();
                }}
              >
                恢复跟随角色默认
              </button>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
