import { useEffect, useMemo, useRef, useState, useId } from 'react';
import { ChevronDown, Search } from 'lucide-react';

import type {
  RoleSummary,
  RuntimeConfigSummary,
  RuntimeInstallation
} from './types.js';
import { ActorAvatar } from '../roles/ActorAvatar.js';
import { RuntimeBrandIcon } from '../runtimes/RuntimeBrandIcon.js';
import { runtimeDisplayName } from '../runtimes/runtimeCatalog.js';
import { matchesAnyPinyin } from '../../shared/ui/pinyinMatch.js';
import { useContainedPopoverStyle } from './useContainedPopoverStyle.js';
import { isTopOverlay, pushOverlay, removeOverlay } from '../../shared/ui/overlayStack.js';

export interface ComposerRolePopoverProps {
  readonly mode: 'draft' | 'chat';
  readonly currentRole: RoleSummary | undefined;
  readonly roles: readonly RoleSummary[];
  readonly configs: readonly RuntimeConfigSummary[];
  readonly runtimes?: readonly RuntimeInstallation[];
  readonly candidates?: readonly RoleSummary[];
  readonly eligibilityReason?: string | null;
  readonly busy?: boolean;
  readonly disabled?: boolean;
  readonly error?: string | null;
  readonly onOpen?: () => void;
  readonly onSelectDraftRole?: (roleId: string) => void;
  readonly onSelectTarget?: (role: RoleSummary) => void;
  readonly onConfirmSwitch?: (
    role: RoleSummary
  ) => Promise<boolean | void> | boolean | void;
  readonly onReturnFocus?: () => void;
  readonly buttonClassName?: string;
}

export function ComposerRolePopover({
  mode,
  currentRole,
  roles,
  configs,
  runtimes = [],
  candidates,
  eligibilityReason = null,
  busy = false,
  disabled = false,
  error = null,
  onOpen,
  onSelectDraftRole,
  onSelectTarget,
  onConfirmSwitch,
  onReturnFocus,
  buttonClassName
}: ComposerRolePopoverProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [pendingTarget, setPendingTarget] = useState<RoleSummary | null>(null);
  const [confirming, setConfirming] = useState(false);
  const roleNameId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const tokenRef = useRef<symbol>(Symbol('composer-role-popover'));
  const onReturnFocusRef = useRef(onReturnFocus);
  onReturnFocusRef.current = onReturnFocus;
  const popoverStyle = useContainedPopoverStyle(triggerRef, open, 372, 'start', 'up');

  const availableCandidates = useMemo(() => {
    const source =
      mode === 'chat'
        ? candidates ?? []
        : roles.filter((role) => !role.archived && role.runnable);
    return source.filter((role) => role.roleId !== currentRole?.roleId);
  }, [candidates, currentRole?.roleId, mode, roles]);

  const filtered = useMemo(() => {
    const trimmed = query.trim();
    if (trimmed === '') return availableCandidates;
    return availableCandidates.filter((role) =>
      matchesAnyPinyin([role.name, role.description], trimmed)
    );
  }, [availableCandidates, query]);

  const currentConfig = configs.find(
    (config) => config.runtimeConfigId === currentRole?.runtimeConfigId
  );
  const currentRuntime = runtimes.find(
    (runtime) => runtime.runtimeId === currentConfig?.runtimeId
  );

  const targetConfig = configs.find(
    (config) => config.runtimeConfigId === pendingTarget?.runtimeConfigId
  );
  const crossRuntime =
    pendingTarget !== null &&
    currentConfig?.runtimeId !== undefined &&
    targetConfig?.runtimeId !== undefined &&
    currentConfig.runtimeId !== targetConfig.runtimeId;

  useEffect(() => {
    if (!open) return;
    pushOverlay(tokenRef.current);
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target === null) return;
      if (dialogRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
      setOpen(false);
      setPendingTarget(null);
    };
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (!isTopOverlay(tokenRef.current)) return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      setPendingTarget(null);
      triggerRef.current?.focus();
    };
    document.addEventListener('pointerdown', handlePointerDown, true);
    document.addEventListener('keydown', handleKeyDown, true);
    return () => {
      removeOverlay(tokenRef.current);
      document.removeEventListener('pointerdown', handlePointerDown, true);
      document.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [open]);

  const closeAndReturnFocus = () => {
    setOpen(false);
    setPendingTarget(null);
    setQuery('');
    window.requestAnimationFrame(() =>
      (onReturnFocusRef.current ?? (() => triggerRef.current?.focus()))()
    );
  };

  const selectRole = (role: RoleSummary) => {
    if (mode === 'draft') {
      onSelectDraftRole?.(role.roleId);
      closeAndReturnFocus();
      return;
    }
    if (eligibilityReason !== null) return;
    onSelectTarget?.(role);
    setPendingTarget(role);
  };

  const confirmSwitch = async () => {
    if (pendingTarget === null || confirming || onConfirmSwitch === undefined) return;
    setConfirming(true);
    try {
      const result = await onConfirmSwitch(pendingTarget);
      if (result !== false) closeAndReturnFocus();
    } finally {
      setConfirming(false);
    }
  };

  const triggerDisabled =
    disabled || busy || (mode === 'chat' && eligibilityReason !== null && currentRole === undefined);

  return (
    <div className="composer-picker-anchor">
      <button
        ref={triggerRef}
        type="button"
        className={`composer-pill composer-role-pill${open ? ' is-open' : ''}${
          buttonClassName === undefined ? '' : ` ${buttonClassName}`
        }`}
        aria-label="切换当前智能体"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-describedby={currentRole === undefined ? undefined : roleNameId}
        disabled={triggerDisabled}
        title={
          currentRole === undefined
            ? '切换当前智能体'
            : `当前智能体：${currentRole.name}`
        }
        onClick={() => {
          const next = !open;
          if (next) {
            onOpen?.();
          } else {
            setPendingTarget(null);
            setQuery('');
          }
          setOpen(next);
        }}
      >
        {currentRole !== undefined ? (
          currentRole.avatar !== undefined && currentRole.avatar.trim() !== '' ? (
            <ActorAvatar name={currentRole.name} avatar={currentRole.avatar} size={16} />
          ) : currentRuntime !== undefined ? (
            <RuntimeBrandIcon
              kind={currentRuntime.kind}
              brand={currentRuntime.brand}
              size={14}
            />
          ) : (
            <ActorAvatar name={currentRole.name} size={16} />
          )
        ) : null}
        <span
          className="composer-pill__text"
          data-label={currentRole?.name ?? '切换智能体'}
          aria-hidden="true"
        />
        {currentRole !== undefined ? (
          <span className="sr-only" id={roleNameId}>
            当前智能体：{currentRole.name}
          </span>
        ) : null}
        <ChevronDown size={12} aria-hidden="true" />
      </button>

      {open ? (
        <div
          ref={dialogRef}
          className="composer-popover composer-role-popover"
          role="dialog"
          aria-label="切换当前智能体"
          aria-busy={busy || confirming}
          style={popoverStyle}
        >
          <div className="composer-popover__head">
            <strong>切换智能体</strong>
            <span className="composer-popover__sub">
              {mode === 'draft' ? '草稿内容与附件保持不变' : '空闲时可直接交接历史'}
            </span>
          </div>
          <label className="composer-role-search">
            <Search size={13} aria-hidden="true" />
            <input
              type="search"
              autoFocus
              value={query}
              aria-label="搜索切换智能体"
              placeholder="搜索智能体名称或说明…"
              onChange={(event) => setQuery(event.target.value)}
            />
          </label>
          {eligibilityReason !== null ? (
            <p className="composer-popover__status composer-role-popover__reason" role="status">
              {eligibilityReason}
            </p>
          ) : null}
          {filtered.length === 0 ? (
            <p className="composer-popover__empty">没有匹配的智能体。</p>
          ) : (
            <div
              className="composer-role-list"
              role="listbox"
              aria-label="可用智能体"
            >
              {filtered.map((role) => {
                const config = configs.find(
                  (item) => item.runtimeConfigId === role.runtimeConfigId
                );
                const runtime = runtimes.find(
                  (item) => item.runtimeId === config?.runtimeId
                );
                const disabledByEligibility =
                  mode === 'chat' && eligibilityReason !== null;
                return (
                  <button
                    key={role.roleId}
                    type="button"
                    role="option"
                    aria-selected={pendingTarget?.roleId === role.roleId}
                    className={`composer-role-option${
                      pendingTarget?.roleId === role.roleId ? ' is-selected' : ''
                    }`}
                    disabled={busy || confirming || disabledByEligibility}
                    onClick={() => selectRole(role)}
                  >
                    <ActorAvatar name={role.name} avatar={role.avatar} size={24} />
                    <span className="composer-role-option__body">
                      <strong>{role.name}</strong>
                      <span>{role.description || '未提供说明'}</span>
                    </span>
                    {runtime !== undefined ? (
                      <span className="composer-role-option__runtime">
                        <RuntimeBrandIcon
                          kind={runtime.kind}
                          brand={runtime.brand}
                          size={13}
                        />
                        {runtimeDisplayName(runtime.kind, runtime.brand)}
                      </span>
                    ) : null}
                  </button>
                );
              })}
            </div>
          )}
          {pendingTarget !== null && mode === 'chat' ? (
            <div className="composer-role-handoff">
              <strong>
                切换到 {pendingTarget.name}
                {crossRuntime ? ' · 跨 Runtime · 自动衔接历史' : ''}
              </strong>
              <p>切换后将清除本对话模型/思考覆盖，保留目录与草稿。</p>
              <button
                type="button"
                className="primary-button"
                disabled={busy || confirming}
                onClick={() => void confirmSwitch()}
              >
                {confirming || busy ? '切换中…' : '确认切换智能体'}
              </button>
            </div>
          ) : null}
          {error !== null ? (
            <p className="composer-popover__error" role="alert">
              {error}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
