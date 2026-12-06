import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { X } from 'lucide-react';

import type {
  ChatInput,
  ChatSummary,
  RoleSummary,
  RuntimeConfigSummary,
  RuntimeInstallation
} from './types.js';
import { ActorAvatar } from '../roles/ActorAvatar.js';
import { RuntimeBrandIcon } from '../runtimes/RuntimeBrandIcon.js';
import { runtimeDisplayName } from '../runtimes/runtimeCatalog.js';

export interface RoleSwitchEligibility {
  readonly allowed: boolean;
  readonly reason: string | null;
  readonly currentRuntimeId: string | undefined;
  readonly candidates: readonly RoleSummary[];
  readonly filteredCount: number;
}

const NON_TERMINAL_STATUSES: ReadonlySet<string> = new Set([
  'pending',
  'preparing',
  'accepted',
  'waiting',
  'running',
  'unknown'
]);

/**
 * A role can be swapped whenever this chat is idle, even across runtime
 * installations: the backend hands the prior transcript over to the new
 * native session on the next explicit message. Only genuinely occupied chats
 * are blocked.
 */
export function roleSwitchEligibility(
  chat: ChatSummary,
  currentRole: RoleSummary | undefined,
  roles: readonly RoleSummary[],
  configs: readonly RuntimeConfigSummary[],
  inputs: readonly ChatInput[]
): RoleSwitchEligibility {
  const currentConfig = configs.find(
    (config) => config.runtimeConfigId === currentRole?.runtimeConfigId
  );
  const currentRuntimeId = currentConfig?.runtimeId;
  const candidates: RoleSummary[] = [];
  let filteredCount = 0;
  for (const role of roles) {
    if (role.roleId === chat.roleId) continue;
    const config = configs.find((item) => item.runtimeConfigId === role.runtimeConfigId);
    const selectable =
      !role.archived &&
      role.runnable &&
      config !== undefined &&
      config.runtimeId !== undefined;
    if (selectable) candidates.push(role);
    else filteredCount += 1;
  }

  let reason: string | null = null;
  if (chat.status !== 'active') {
    reason = '该聊天已归档，不能更换智能体。';
  } else if (chat.queuePaused) {
    reason = '队列已暂停。先恢复队列，再更换智能体。';
  } else if (
    chat.currentInputId !== undefined ||
    chat.currentExecutionId !== undefined ||
    chat.currentExecutionState !== undefined
  ) {
    reason = '当前聊天有输入或执行占用；等这一轮结束即可更换智能体。';
  } else if (
    inputs.some(
      (input) => input.kind === 'message' && NON_TERMINAL_STATUSES.has(input.status)
    )
  ) {
    reason = '还有未完成的消息；等它结束后即可更换智能体。';
  } else if (candidates.length === 0) {
    reason =
      filteredCount > 0
        ? '没有其他可用的智能体；归档或不可运行的智能体不可选。'
        : '没有其他可用的智能体。';
  }

  return {
    allowed: reason === null && candidates.length > 0,
    reason,
    currentRuntimeId,
    candidates,
    filteredCount
  };
}

interface ChatRolePickerProps {
  readonly chat: ChatSummary;
  readonly currentRole: RoleSummary | undefined;
  readonly roles: readonly RoleSummary[];
  readonly configs: readonly RuntimeConfigSummary[];
  readonly runtimes?: readonly RuntimeInstallation[];
  readonly inputs: readonly ChatInput[];
  readonly busy: boolean;
  readonly error: string | null;
  readonly initialSelectedRoleId?: string;
  readonly onSelectionChange?: (role: RoleSummary | undefined) => void;
  readonly onClose: () => void;
  readonly onConfirm: (role: RoleSummary) => Promise<void>;
  readonly returnFocusRef?: RefObject<HTMLElement | null>;
}

export function ChatRolePicker({
  chat,
  currentRole,
  roles,
  configs,
  runtimes = [],
  inputs,
  busy,
  error,
  initialSelectedRoleId,
  onSelectionChange,
  onClose,
  onConfirm,
  returnFocusRef
}: ChatRolePickerProps) {
  const eligibility = useMemo(
    () => roleSwitchEligibility(chat, currentRole, roles, configs, inputs),
    [chat, currentRole, roles, configs, inputs]
  );
  const [selectedRoleId, setSelectedRoleId] = useState<string | null>(() =>
    initialSelectedRoleId !== undefined &&
    eligibility.candidates.some((role) => role.roleId === initialSelectedRoleId)
      ? initialSelectedRoleId
      : null
  );
  const dialogRef = useRef<HTMLElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const selectedRole = eligibility.candidates.find((role) => role.roleId === selectedRoleId);
  const initialSelectionNotifiedRef = useRef(false);

  useEffect(() => {
    if (initialSelectionNotifiedRef.current) return;
    initialSelectionNotifiedRef.current = true;
    if (initialSelectedRoleId === undefined) return;
    onSelectionChange?.(
      eligibility.candidates.find((role) => role.roleId === initialSelectedRoleId)
    );
  }, [eligibility.candidates, initialSelectedRoleId, onSelectionChange]);

  useEffect(() => {
    if (
      selectedRoleId !== null &&
      !eligibility.candidates.some((role) => role.roleId === selectedRoleId)
    ) {
      setSelectedRoleId(null);
      onSelectionChange?.(undefined);
    }
  }, [eligibility.candidates, onSelectionChange, selectedRoleId]);

  useEffect(() => {
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const first = dialogRef.current?.querySelector<HTMLElement>('input, button');
    first?.focus();
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        closeRef.current();
        return;
      }
      if (event.key !== 'Tab') return;
      const dialog = dialogRef.current;
      if (!dialog) return;
      if (!dialog.contains(document.activeElement)) {
        event.preventDefault();
        dialog.focus();
        return;
      }
      const focusable = [
        ...dialog.querySelectorAll<HTMLElement>(
          'button:not(:disabled), input:not(:disabled), [href]'
        )
      ];
      if (focusable.length === 0) {
        event.preventDefault();
        dialog.focus();
        return;
      }
      const first = focusable[0]!;
      const last = focusable[focusable.length - 1]!;
      if (document.activeElement === dialog) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      } else if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      const dialog = dialogRef.current;
      const active = document.activeElement;
      const ownsFocus =
        active === null ||
        active === document.body ||
        (dialog !== null && dialog.contains(active));
      if (!ownsFocus) return;
      const target =
        previousFocusRef.current !== null &&
        previousFocusRef.current.isConnected &&
        previousFocusRef.current !== document.body
          ? previousFocusRef.current
          : returnFocusRef?.current;
      target?.focus();
    };
  }, [returnFocusRef]);

  useEffect(() => {
    if (busy) dialogRef.current?.focus();
  }, [busy]);

  const runtimeForRole = (role: RoleSummary): RuntimeInstallation | undefined => {
    const config = configs.find((item) => item.runtimeConfigId === role.runtimeConfigId);
    return runtimes.find((runtime) => runtime.runtimeId === config?.runtimeId);
  };

  return (
    <div
      className="dialog-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <section
        ref={dialogRef}
        className="settings-dialog role-switch-dialog"
        role="dialog"
        aria-modal="true"
        aria-busy={busy}
        aria-labelledby="role-switch-heading"
        aria-describedby="role-switch-impact"
        tabIndex={-1}
      >
        <header className="settings-dialog__heading">
          <div>
            <p className="overline">本对话</p>
            <h2 id="role-switch-heading">更换智能体</h2>
          </div>
          <button
            type="button"
            className="icon-button"
            aria-label="关闭更换智能体"
            title="关闭"
            onClick={onClose}
          >
            <X size={17} aria-hidden="true" />
          </button>
        </header>

        <div className="role-switch-current" aria-label="当前智能体">
          <ActorAvatar
            name={currentRole?.name ?? '当前智能体'}
            {...(currentRole?.avatar === undefined ? {} : { avatar: currentRole.avatar })}
            size={34}
          />
          <div>
            <strong>{currentRole?.name ?? '未识别角色'}</strong>
            <p>
              {eligibility.currentRuntimeId === undefined
                ? '当前运行环境未确认'
                : '空闲对话可以切换任意运行环境下的智能体'}
            </p>
          </div>
        </div>

        {eligibility.reason !== null ? (
          <p className="role-switch-reason" role="status">
            {eligibility.reason}
          </p>
        ) : (
          <fieldset className="role-switch-options">
            <legend>可用的智能体</legend>
            {eligibility.candidates.map((role) => {
              const runtime = runtimeForRole(role);
              const roleConfig = configs.find(
                (config) => config.runtimeConfigId === role.runtimeConfigId
              );
              const crossRuntime =
                roleConfig?.runtimeId !== undefined &&
                eligibility.currentRuntimeId !== undefined &&
                roleConfig.runtimeId !== eligibility.currentRuntimeId;
              return (
                <label className="role-switch-option" key={role.roleId}>
                  <input
                    type="radio"
                    name="role-switch-target"
                    value={role.roleId}
                    checked={selectedRoleId === role.roleId}
                    onChange={() => {
                      setSelectedRoleId(role.roleId);
                      onSelectionChange?.(role);
                    }}
                    disabled={busy}
                  />
                  <ActorAvatar
                    name={role.name}
                    {...(role.avatar === undefined ? {} : { avatar: role.avatar })}
                    size={30}
                  />
                  <span className="role-switch-option__body">
                    <strong>{role.name}</strong>
                    <span>{role.description || '没有描述'}</span>
                    <span className="role-switch-option__runtime">
                      {runtime === undefined ? (
                        '运行环境未确认'
                      ) : (
                        <>
                          <RuntimeBrandIcon
                            kind={runtime.kind}
                            brand={runtime.brand}
                            size={12}
                          />
                          {runtimeDisplayName(runtime.kind, runtime.brand)}
                        </>
                      )}
                      {crossRuntime ? (
                        <span className="role-switch-cross">跨 Runtime · 自动衔接历史</span>
                      ) : null}
                    </span>
                  </span>
                </label>
              );
            })}
            {eligibility.filteredCount > 0 ? (
              <p className="role-switch-filtered">
                {eligibility.filteredCount} 个智能体因归档或不可运行不可选。
              </p>
            ) : null}
          </fieldset>
        )}

        <p className="settings-dialog__note" id="role-switch-impact">
          确认后只改变本对话的负责智能体，并清除本对话的模型/思考覆盖；目录、记录和草稿保留。跨运行环境时，下一轮消息会自动衔接前序对话。
        </p>

        {error ? (
          <p className="form-error" role="alert">
            {error}
          </p>
        ) : null}

        <div className="settings-dialog__actions">
          <button type="button" className="quiet-button" onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className="primary-button"
            onClick={() => {
              if (selectedRole !== undefined) void onConfirm(selectedRole);
            }}
            disabled={busy || !eligibility.allowed || selectedRole === undefined}
          >
            {busy ? '切换中…' : '确认更换'}
          </button>
        </div>
      </section>
    </div>
  );
}
