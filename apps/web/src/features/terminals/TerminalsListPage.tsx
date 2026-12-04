import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Plus, RefreshCw, TerminalSquare } from 'lucide-react';

import type { RuntimeInstallation } from '../chat/types.js';
import { ApiError, chatApi } from '../../shared/api/client.js';
import { Dialog } from '../../shared/ui/Dialog.js';
import {
  classifyInstallationOrigin,
  formatRuntimeVersion,
  groupRuntimesByKind,
  runtimeDisplayName
} from '../runtimes/runtimeCatalog.js';
import {
  EmptyState,
  ErrorNotice,
  LoadingState,
  PageHeader,
  StatusBadge,
  type StatusTone
} from '../config/layout.js';
import type { InteractiveTerminalSnapshot } from './types.js';
import { createOperationId } from './viewerId.js';

const DEFAULT_COLS = 100;
const DEFAULT_ROWS = 30;
const MIN_COLS = 20;
const MAX_COLS = 500;
const MIN_ROWS = 5;
const MAX_ROWS = 200;

export function formatTerminalTitle(terminal: InteractiveTerminalSnapshot): string {
  const dirName =
    terminal.workspaceDirectory.split('/').filter(Boolean).at(-1) ?? terminal.workspaceDirectory;
  return `${dirName} · ${terminal.identity.address}`;
}

function isInteractiveSupported(runtime: RuntimeInstallation): boolean {
  return runtime.capabilities.interactiveTerminal?.status === 'supported';
}

function unsupportedReasonText(runtime: RuntimeInstallation): string {
  const cap = runtime.capabilities.interactiveTerminal;
  if (cap?.reasonCode === 'interactive_terminal_backend_unavailable') {
    return '本机缺少可用隔离终端核心（herdr-core），暂不可创建交互终端';
  }
  if (cap?.reasonCode === 'protocol_adapter_no_pty' || runtime.kind !== 'codex') {
    return '协议型后端不支持交互终端，请在聊天工作区使用';
  }
  return '当前安装不支持交互终端';
}

function stateBadge(state: InteractiveTerminalSnapshot['state']): {
  readonly label: string;
  readonly tone: StatusTone;
} {
  if (state === 'live') return { label: '运行中', tone: 'complete' };
  if (state === 'finished') return { label: '已结束', tone: 'attention' };
  return { label: '已关闭', tone: 'neutral' };
}

function controlSummary(terminal: InteractiveTerminalSnapshot): {
  readonly label: string;
  readonly tone: StatusTone;
} {
  if (terminal.state !== 'live') return { label: '只读留存', tone: 'neutral' };
  if (terminal.control === null) return { label: '只读观察（可接管）', tone: 'neutral' };
  return { label: '已有视图控制中', tone: 'attention' };
}

function runtimeDisplayLabel(runtime: RuntimeInstallation): string {
  return `${runtimeDisplayName(runtime.kind, runtime.brand)} · ${formatRuntimeVersion(runtime.version)}`;
}

export function isAmbiguousCreateError(error: unknown): boolean {
  if (!(error instanceof ApiError)) return true;
  return (
    error.status >= 500 ||
    error.reasonCode === 'interactive_terminal_response_invalid' ||
    error.reasonCode === 'terminal_operation_ambiguous' ||
    error.reasonCode === 'operation_in_progress' ||
    error.reasonCode === 'herdr_core_unavailable' ||
    error.reasonCode === 'interactive_terminal_unavailable'
  );
}

interface TerminalsListPageProps {
  readonly runtimes: readonly RuntimeInstallation[];
  readonly runtimePreferences?: Readonly<Record<string, string>>;
  readonly onOpenTerminal: (terminal: InteractiveTerminalSnapshot) => void;
  readonly onOpenRuntimes: () => void;
}

export function TerminalsListPage({
  runtimes,
  runtimePreferences = {},
  onOpenTerminal,
  onOpenRuntimes
}: TerminalsListPageProps) {
  const [terminals, setTerminals] = useState<readonly InteractiveTerminalSnapshot[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);

  const requestSeq = useRef(0);

  const refreshTerminals = useCallback(async () => {
    const seq = ++requestSeq.current;
    setLoading(true);
    try {
      const next = await chatApi.listInteractiveTerminals();
      if (seq !== requestSeq.current) return;
      setTerminals(next);
      setError(null);
    } catch (err) {
      if (seq !== requestSeq.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === requestSeq.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshTerminals();
  }, [refreshTerminals]);

  return (
    <section className="config-page" aria-label="交互终端目录">
      <PageHeader
        title="交互终端"
        count={terminals.length}
        description="独立管理本机隔离运行的交互式 Codex 终端。默认以只读观察打开，显式接管后单写者输入；关闭页面不会终止后台进程。"
        actions={
          <>
            <button
              type="button"
              className="quiet-button"
              onClick={() => void refreshTerminals()}
              disabled={loading}
            >
              <RefreshCw size={14} aria-hidden="true" />
              刷新
            </button>
            <button
              type="button"
              className="primary-button"
              onClick={() => setCreateOpen(true)}
            >
              <Plus size={14} aria-hidden="true" />
              新建交互终端
            </button>
          </>
        }
      />

      {error ? (
        <ErrorNotice message={error} onRetry={() => void refreshTerminals()} />
      ) : null}

      {loading && terminals.length === 0 ? (
        <LoadingState label="正在读取交互终端列表…" />
      ) : terminals.length === 0 ? (
        <EmptyState
          title="尚未创建交互终端"
          description="仅已注册且支持交互终端能力的 Codex CLI 安装可在此创建；OpenCode、Claude Code 与 Pi 属于协议型后端，请在聊天工作区使用。"
          action={
            <button
              type="button"
              className="primary-button"
              onClick={() => setCreateOpen(true)}
            >
              <Plus size={14} aria-hidden="true" />
              新建交互终端
            </button>
          }
        />
      ) : (
        <div className="config-table-wrap">
          <table className="config-table">
            <thead>
              <tr>
                <th scope="col">工作目录</th>
                <th scope="col">运行时</th>
                <th scope="col">进程身份</th>
                <th scope="col">世代</th>
                <th scope="col">尺寸</th>
                <th scope="col">状态</th>
                <th scope="col">控制状态</th>
                <th scope="col">
                  <span className="sr-only">操作</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {terminals.map((terminal) => {
                const lifecycle = stateBadge(terminal.state);
                const control = controlSummary(terminal);
                return (
                  <tr key={terminal.terminalId}>
                    <td>
                      <div className="config-identity">
                        <span
                          className="config-avatar config-avatar--square"
                          aria-hidden="true"
                        >
                          <TerminalSquare size={15} />
                        </span>
                        <div>
                          <button
                            type="button"
                            className="config-link"
                            onClick={() => onOpenTerminal(terminal)}
                          >
                            {formatTerminalTitle(terminal)}
                          </button>
                          <span
                            className="config-subline config-mono"
                            title={terminal.workspaceDirectory}
                          >
                            {terminal.workspaceDirectory}
                          </span>
                        </div>
                      </div>
                    </td>
                    <td className="config-nowrap">
                      <span className="config-mono">{terminal.runtimeKind}</span>
                    </td>
                    <td className="config-nowrap">
                      <span className="config-mono">
                        {terminal.identity.address} · PID {terminal.identity.pid}
                      </span>
                    </td>
                    <td className="config-nowrap">第 {terminal.generation} 代</td>
                    <td className="config-nowrap">
                      <span className="config-mono">
                        {terminal.cols}×{terminal.rows}
                      </span>
                    </td>
                    <td className="config-nowrap">
                      <StatusBadge tone={lifecycle.tone}>{lifecycle.label}</StatusBadge>
                    </td>
                    <td className="config-nowrap">
                      <StatusBadge tone={control.tone}>{control.label}</StatusBadge>
                    </td>
                    <td className="config-nowrap">
                      <div className="config-row-actions">
                        <button
                          type="button"
                          className="quiet-button"
                          onClick={() => onOpenTerminal(terminal)}
                        >
                          打开
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {createOpen ? (
        <CreateTerminalDialog
          runtimes={runtimes}
          runtimePreferences={runtimePreferences}
          onClose={() => setCreateOpen(false)}
          onOpenRuntimes={() => {
            setCreateOpen(false);
            onOpenRuntimes();
          }}
          onCreated={(created) => {
            setCreateOpen(false);
            setTerminals((current) => [
              created,
              ...current.filter((item) => item.terminalId !== created.terminalId)
            ]);
            onOpenTerminal(created);
          }}
        />
      ) : null}
    </section>
  );
}

interface CreateTerminalDialogProps {
  readonly runtimes: readonly RuntimeInstallation[];
  readonly runtimePreferences?: Readonly<Record<string, string>>;
  readonly onClose: () => void;
  readonly onOpenRuntimes: () => void;
  readonly onCreated: (terminal: InteractiveTerminalSnapshot) => void;
}

function CreateTerminalDialog({
  runtimes,
  runtimePreferences = {},
  onClose,
  onOpenRuntimes,
  onCreated
}: CreateTerminalDialogProps) {
  const brandGroups = useMemo(
    () => groupRuntimesByKind(runtimes, runtimePreferences),
    [runtimePreferences, runtimes]
  );
  const supportedRuntimes = useMemo(
    () => brandGroups.flatMap((group) => group.installations).filter(isInteractiveSupported),
    [brandGroups]
  );
  const [selectedRuntimeId, setSelectedRuntimeId] = useState<string>(
    () => supportedRuntimes[0]?.runtimeId ?? ''
  );
  const [directory, setDirectory] = useState('');
  const [colsInput, setColsInput] = useState(String(DEFAULT_COLS));
  const [rowsInput, setRowsInput] = useState(String(DEFAULT_ROWS));
  const [busy, setBusy] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [pendingRetry, setPendingRetry] = useState<{
    readonly operationId: string;
    readonly runtimeId: string;
    readonly directory: string;
    readonly cols: number;
    readonly rows: number;
  } | null>(null);

  useEffect(() => {
    if (
      selectedRuntimeId === '' ||
      !supportedRuntimes.some((item) => item.runtimeId === selectedRuntimeId)
    ) {
      setSelectedRuntimeId(supportedRuntimes[0]?.runtimeId ?? '');
    }
  }, [selectedRuntimeId, supportedRuntimes]);

  const clearErrorOnEdit = () => {
    if (submitError !== null && pendingRetry === null) setSubmitError(null);
  };

  const executeCreate = async (payload: {
    readonly operationId: string;
    readonly runtimeId: string;
    readonly directory: string;
    readonly cols: number;
    readonly rows: number;
  }) => {
    setBusy(true);
    setSubmitError(null);
    try {
      const created = await chatApi.createInteractiveTerminal(payload);
      setPendingRetry(null);
      onCreated(created);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (isAmbiguousCreateError(err)) {
        setPendingRetry(payload);
        setSubmitError(
          `${message} 创建结果未决，已锁定当前参数与 operationId，避免重复启动新终端；请选择「按原操作重试创建」或「放弃未决创建并修改参数」。`
        );
      } else {
        setPendingRetry(null);
        setSubmitError(message);
      }
    } finally {
      setBusy(false);
    }
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy || pendingRetry !== null) return;
    if (selectedRuntimeId === '') {
      setSubmitError('请先在运行时页面登记支持交互终端的 Codex CLI 安装。');
      return;
    }
    const trimmedDir = directory.trim();
    if (trimmedDir === '') {
      setSubmitError('请明确填写绝对工作目录路径，系统不会自动猜测路径。');
      return;
    }
    const cols = Number.parseInt(colsInput, 10);
    const rows = Number.parseInt(rowsInput, 10);
    if (!Number.isInteger(cols) || cols < MIN_COLS || cols > MAX_COLS) {
      setSubmitError(`终端列数必须为 ${MIN_COLS}–${MAX_COLS} 之间的整数。`);
      return;
    }
    if (!Number.isInteger(rows) || rows < MIN_ROWS || rows > MAX_ROWS) {
      setSubmitError(`终端行数必须为 ${MIN_ROWS}–${MAX_ROWS} 之间的整数。`);
      return;
    }

    await executeCreate({
      operationId: createOperationId(),
      runtimeId: selectedRuntimeId,
      directory: trimmedDir,
      cols,
      rows
    });
  };

  const formLocked = busy || pendingRetry !== null;

  const handleRequestClose = () => {
    if (busy || pendingRetry !== null) return;
    onClose();
  };

  const handleOpenRuntimes = () => {
    if (busy || pendingRetry !== null) return;
    onOpenRuntimes();
  };

  return (
    <Dialog
      title="新建交互终端"
      description="仅支持具备交互终端能力的已注册 Codex 安装；创建后默认以只读观察态打开。"
      onClose={handleRequestClose}
      busy={busy}
      footer={
        pendingRetry ? (
          <>
            <button
              type="button"
              className="quiet-button"
              onClick={() => {
                setPendingRetry(null);
                setSubmitError(null);
                onClose();
              }}
              disabled={busy}
            >
              放弃未决创建并关闭
            </button>
            <button
              type="button"
              className="quiet-button"
              onClick={() => {
                setPendingRetry(null);
                setSubmitError(null);
              }}
              disabled={busy}
            >
              放弃未决创建并修改参数
            </button>
            <button
              type="button"
              className="primary-button"
              onClick={() => void executeCreate(pendingRetry)}
              disabled={busy}
            >
              {busy ? '正在重试…' : '按原操作重试创建'}
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              className="quiet-button"
              onClick={handleRequestClose}
              disabled={busy}
            >
              取消
            </button>
            <button
              type="submit"
              form="create-interactive-terminal-form"
              className="primary-button"
              disabled={busy || supportedRuntimes.length === 0}
            >
              {busy ? '正在创建…' : '创建交互终端'}
            </button>
          </>
        )
      }
    >
      <form
        id="create-interactive-terminal-form"
        className="terminal-create-form"
        onSubmit={(event) => void handleSubmit(event)}
      >
        <fieldset className="terminal-runtime-picker">
          <legend>选择已注册运行时</legend>
          {runtimes.length === 0 ? (
            <div className="config-notice" role="status">
              <span>当前尚未登记任何本机运行时。</span>
              <button
                type="button"
                className="quiet-button"
                disabled={formLocked}
                onClick={handleOpenRuntimes}
              >
                前往运行时页面登记
              </button>
            </div>
          ) : (
            <div className="terminal-runtime-options">
              {brandGroups.map((group) => {
                const supportedInBrand = group.installations.filter(isInteractiveSupported);
                const supported = supportedInBrand.length > 0;
                const defaultChoice = supportedInBrand[0] ?? group.preferred;
                const activeInBrand =
                  supportedInBrand.find((item) => item.runtimeId === selectedRuntimeId) ??
                  defaultChoice;
                const isBrandSelected =
                  supported && supportedInBrand.some((item) => item.runtimeId === selectedRuntimeId);
                const label = runtimeDisplayLabel(activeInBrand);
                const originLabel = classifyInstallationOrigin(activeInBrand.executablePath).label;
                return (
                  <label
                    key={group.kind}
                    className={`terminal-runtime-option${supported ? '' : ' is-disabled'}`}
                  >
                    <input
                      type="radio"
                      name="interactive-terminal-runtime"
                      value={activeInBrand.runtimeId}
                      checked={isBrandSelected}
                      disabled={!supported || formLocked}
                      onChange={() => {
                        setSelectedRuntimeId(activeInBrand.runtimeId);
                        clearErrorOnEdit();
                      }}
                    />
                    <div className="terminal-runtime-option__body">
                      <div className="terminal-runtime-option__head">
                        <strong>{label}</strong>
                        <StatusBadge tone={supported ? 'complete' : 'neutral'}>
                          {supported ? '支持交互终端' : '不支持交互终端'}
                        </StatusBadge>
                      </div>
                      <span className="config-subline">
                        {originLabel}
                        {activeInBrand.runtimeId === group.preferred.runtimeId ? ' · 首选' : ''}
                        {group.installations.length > 1
                          ? ` · 共 ${group.installations.length} 个版本`
                          : ''}
                      </span>
                      {supportedInBrand.length > 1 && isBrandSelected ? (
                        <select
                          aria-label={`选择 ${group.displayName} 版本`}
                          value={activeInBrand.runtimeId}
                          disabled={formLocked}
                          onChange={(event) => {
                            setSelectedRuntimeId(event.target.value);
                            clearErrorOnEdit();
                          }}
                          style={{ marginTop: 6, maxWidth: 280 }}
                        >
                          {supportedInBrand.map((inst) => (
                            <option key={inst.runtimeId} value={inst.runtimeId}>
                              {formatRuntimeVersion(inst.version)} ·{' '}
                              {classifyInstallationOrigin(inst.executablePath).label}
                              {inst.runtimeId === group.preferred.runtimeId ? ' · 首选' : ''}
                            </option>
                          ))}
                        </select>
                      ) : null}
                      {!supported ? (
                        <span className="terminal-runtime-option__reason">
                          {unsupportedReasonText(activeInBrand)}
                        </span>
                      ) : null}
                    </div>
                  </label>
                );
              })}
            </div>
          )}
        </fieldset>

        <label className="terminal-field" htmlFor="terminal-create-directory">
          <span>工作目录（必填绝对路径）</span>
          <input
            id="terminal-create-directory"
            type="text"
            required
            placeholder="例如 /Users/yourname/project"
            value={directory}
            disabled={formLocked}
            onChange={(event) => {
              setDirectory(event.target.value);
              clearErrorOnEdit();
            }}
          />
        </label>

        <div className="terminal-size-grid">
          <label className="terminal-field" htmlFor="terminal-create-cols">
            <span>初始列数（cols）</span>
            <input
              id="terminal-create-cols"
              type="number"
              min={MIN_COLS}
              max={MAX_COLS}
              value={colsInput}
              disabled={formLocked}
              onChange={(event) => {
                setColsInput(event.target.value);
                clearErrorOnEdit();
              }}
            />
          </label>
          <label className="terminal-field" htmlFor="terminal-create-rows">
            <span>初始行数（rows）</span>
            <input
              id="terminal-create-rows"
              type="number"
              min={MIN_ROWS}
              max={MAX_ROWS}
              value={rowsInput}
              disabled={formLocked}
              onChange={(event) => {
                setRowsInput(event.target.value);
                clearErrorOnEdit();
              }}
            />
          </label>
        </div>

        {submitError ? (
          <div className="config-notice config-notice--error" role="alert">
            <span>{submitError}</span>
          </div>
        ) : null}
      </form>
    </Dialog>
  );
}
