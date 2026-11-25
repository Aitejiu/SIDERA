import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { X } from 'lucide-react';

import type {
  ChatInput,
  ChatSummary,
  RoleSummary,
  RuntimeConfigSummary
} from './types.js';

export interface RoleSwitchEligibility {
  readonly allowed: boolean;
  readonly reason: string | null;
  readonly currentRuntimeId: string | undefined;
  readonly candidates: readonly RoleSummary[];
  readonly filteredCount: number;
}

const MESSAGE_BLOCKING_STATUSES: ReadonlySet<string> = new Set([
  'pending',
  'preparing',
  'accepted',
  'waiting',
  'running',
  'unknown',
  'succeeded',
  'failed',
  'interrupted'
]);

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
      config.runtimeId !== undefined &&
      currentRuntimeId !== undefined &&
      config.runtimeId === currentRuntimeId;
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
    reason = '当前聊天有输入或执行占用，首轮前才能更换智能体。';
  } else if (chat.nativeSessionRef !== undefined) {
    reason = '该聊天已关联原生会话，首轮前才能更换智能体。';
  } else if (
    inputs.some(
      (input) =>
        input.kind === 'message' && MESSAGE_BLOCKING_STATUSES.has(input.status)
    )
  ) {
    reason = '该聊天已有消息提交或记录，首轮前才能更换智能体。';
  } else if (currentRole === undefined) {
    reason = '当前智能体未载入，暂时无法确认同一运行安装。';
  } else if (currentRuntimeId === undefined) {
    reason = '当前智能体没有可确认的运行安装，不能安全切换。';
  } else if (candidates.length === 0) {
    reason =
      filteredCount > 0
        ? '没有同一运行安装下可用的其他智能体；归档、不可运行或跨安装角色不可选。'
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
          <span className="role-switch-current__avatar" aria-hidden="true">
            {currentRole?.name.trim().charAt(0) || 'A'}
          </span>
          <div>
            <strong>{currentRole?.name ?? '未识别角色'}</strong>
            <p>
              {currentRole ? `角色修订 r${currentRole.revision}` : '当前智能体未载入'}
              {eligibility.currentRuntimeId === undefined ? ' · 运行安装未确认' : ''}
            </p>
          </div>
        </div>

        {eligibility.reason !== null ? (
          <p className="role-switch-reason" role="status">
            {eligibility.reason}
          </p>
        ) : (
          <fieldset className="role-switch-options">
            <legend>同一运行安装下可用的智能体</legend>
            {eligibility.candidates.map((role) => (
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
                <span className="role-switch-option__body">
                  <strong>{role.name}</strong>
                  <span>
                    {role.description || '没有描述'}
                    {role.runtimeConfigId === undefined
                      ? ''
                      : ` · ${configs.find((config) => config.runtimeConfigId === role.runtimeConfigId)?.name ?? '运行配置'}`}
                  </span>
                  <small>角色修订 r{role.revision}</small>
                </span>
              </label>
            ))}
            {eligibility.filteredCount > 0 ? (
              <p className="role-switch-filtered">
                {eligibility.filteredCount} 个角色因归档、不可运行或不同运行安装不可选。
              </p>
            ) : null}
          </fieldset>
        )}

        <p className="settings-dialog__note" id="role-switch-impact">
          确认后只改变本对话的负责智能体，并清除本对话的模型/思考覆盖；目录、记录和草稿保留。切换本身不会启动模型，首条消息仍由你显式发送。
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
