import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Archive, Brain, Plus, RefreshCw, Search } from 'lucide-react';

import type {
  MemoryConnectionDraft,
  MemoryConnectionSummary,
  RoleSummary
} from '../chat/types.js';
import { clearDraft, draftKey, readDraft, writeDraft } from '../../app/objectDrafts.js';
import { ApiError, chatApi } from '../../shared/api/client.js';
import { Dialog } from '../../shared/ui/Dialog.js';
import {
  EmptyState,
  ErrorNotice,
  LoadingState,
  StatusBadge,
  type StatusTone
} from '../config/layout.js';

interface MemoryConnectionsPanelProps {
  readonly roles?: readonly RoleSummary[];
  readonly rolesLoading?: boolean;
  readonly rolesError?: string | null;
  readonly onChanged?: () => void;
}

type MemoryDialog =
  | { readonly kind: 'create' }
  | { readonly kind: 'archive'; readonly connection: MemoryConnectionSummary };

interface MemoryCreateDraftState {
  readonly name: string;
  readonly description: string;
  readonly owner: string;
}
type MemoryCreatePhase = 'submitting' | 'unknown';
interface PendingMemoryCreate {
  readonly requestId: string;
  readonly phase: MemoryCreatePhase;
  readonly draft: MemoryCreateDraftState;
  readonly error: string;
}
const MEMORY_CREATE_KEY = draftKey('memory-connection', 'create', 'pending');
const memoryCreateListeners = new Set<() => void>();
let memoryCreateSequence = 0;

function readPendingMemoryCreate(): PendingMemoryCreate | null {
  return readDraft<PendingMemoryCreate>(MEMORY_CREATE_KEY) ?? null;
}
function emitMemoryCreate(): void {
  for (const listener of memoryCreateListeners) listener();
}
function writePendingMemoryCreate(pending: PendingMemoryCreate): void {
  writeDraft(MEMORY_CREATE_KEY, pending);
  emitMemoryCreate();
}
function clearPendingMemoryCreate(): void {
  clearDraft(MEMORY_CREATE_KEY);
  emitMemoryCreate();
}
function subscribeMemoryCreate(listener: () => void): () => void {
  memoryCreateListeners.add(listener);
  return () => {
    memoryCreateListeners.delete(listener);
  };
}
function usePendingMemoryCreate(): PendingMemoryCreate | null {
  return useSyncExternalStore(
    subscribeMemoryCreate,
    readPendingMemoryCreate,
    readPendingMemoryCreate
  );
}
function nextMemoryCreateRequestId(): string {
  memoryCreateSequence += 1;
  return `memory-create-${Date.now()}-${memoryCreateSequence}`;
}
function memoryCreateDraft(draft: MemoryCreateDraftState): MemoryConnectionDraft {
  const ownership = draft.owner === 'shared'
    ? { kind: 'shared' as const }
    : { kind: 'role' as const, roleId: draft.owner };
  return {
    name: draft.name,
    ...(draft.description === '' ? {} : { description: draft.description }),
    ownership
  };
}
function beginPendingMemoryCreate(draft: MemoryCreateDraftState): PendingMemoryCreate | null {
  if (readPendingMemoryCreate() !== null) return null;
  const pending: PendingMemoryCreate = {
    requestId: nextMemoryCreateRequestId(),
    phase: 'submitting',
    draft,
    error: ''
  };
  writePendingMemoryCreate(pending);
  return pending;
}
function markPendingMemoryCreateUnknown(requestId: string, error: string): PendingMemoryCreate | null {
  const current = readPendingMemoryCreate();
  if (current === null || current.requestId !== requestId) return current;
  const next: PendingMemoryCreate = { ...current, phase: 'unknown', error };
  writePendingMemoryCreate(next);
  return next;
}
function settlePendingMemoryCreate(requestId: string): boolean {
  const current = readPendingMemoryCreate();
  if (current === null || current.requestId !== requestId) return false;
  clearPendingMemoryCreate();
  return true;
}
function memoryStableFocusTarget(): HTMLElement | null {
  const active = document.activeElement;
  if (
    active instanceof HTMLElement &&
    active.isConnected &&
    active !== document.body &&
    active !== document.documentElement
  ) return active;
  return document.querySelector<HTMLElement>('[data-memory-action="create"]');
}
function focusMemoryStableTarget(): void {
  memoryStableFocusTarget()?.focus();
}

const CREATE_RECEIPT_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PRECOMMIT_CREATE_FAILURE_STATUS: Readonly<Record<string, number>> = {
  memory_connection_invalid: 400,
  memory_engine_unavailable: 503,
  memory_host_unavailable: 503,
  memory_path_unavailable: 503,
  memory_path_collision: 409,
  invalid_request: 400,
  resource_ownership_denied: 403,
  forbidden: 403
};
const INVALID_CREATE_RECEIPT_TEXT =
  '创建回执缺少有效身份字段；结果未确认，输入已保留。请读取列表核对，不会自动重试。';

function isPrecommitCreateFailure(error: unknown): error is ApiError {
  return error instanceof ApiError &&
    PRECOMMIT_CREATE_FAILURE_STATUS[error.reasonCode] === error.status;
}
function unknownCreateFailureText(error: unknown): string {
  const detail = error instanceof Error && error.message.trim() !== ''
    ? `${error.message.trim()} `
    : '';
  return `${detail}结果未知；输入已保留，请读取列表核对，不会自动重试。`;
}
function isValidCreateReceipt(value: unknown): value is MemoryConnectionSummary {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  const connectionId = candidate.connectionId;
  if (typeof connectionId !== 'string' || !CREATE_RECEIPT_UUID.test(connectionId)) return false;
  const resourceRef = candidate.resourceRef;
  if (typeof resourceRef !== 'object' || resourceRef === null || Array.isArray(resourceRef)) return false;
  const reference = resourceRef as Record<string, unknown>;
  return reference.resourceId === connectionId &&
    typeof reference.revision === 'number' &&
    Number.isInteger(reference.revision) &&
    reference.revision >= 1;
}

function statusTone(status: MemoryConnectionSummary['status']): StatusTone {
  if (status === 'ready') return 'complete';
  if (status === 'incomplete') return 'attention';
  if (status === 'data-unavailable') return 'blocked';
  return 'neutral';
}
function statusLabel(status: MemoryConnectionSummary['status']): string {
  if (status === 'ready') return '可用';
  if (status === 'incomplete') return '待补';
  if (status === 'data-unavailable') return '数据不可用';
  if (status === 'archived') return '已归档';
  return '状态未知';
}
function missingLabel(items: readonly string[]): string {
  const labels: Record<string, string> = {
    definition: '定义',
    engine: '引擎',
    data: '数据文件'
  };
  return items.map((item) => labels[item] ?? item).join('、');
}
function ownershipLabel(connection: MemoryConnectionSummary, roles: readonly RoleSummary[]): string {
  const ownership = connection.ownership;
  if (ownership.kind !== 'role') return '共享';
  const role = roles.find((item) => item.roleId === ownership.roleId);
  return `角色：${role?.name ?? ownership.roleId.slice(0, 8)}`;
}
function roleBindings(
  connection: MemoryConnectionSummary,
  roles: readonly RoleSummary[] | undefined,
  rolesLoading: boolean,
  rolesError: string | null | undefined
): string {
  if (rolesError) return '角色绑定未核验';
  if (rolesLoading) return '角色绑定读取中';
  if (roles === undefined) return '角色绑定未核验';
  const count = roles.filter((role) => role.resources.some((ref) => ref.resourceId === connection.connectionId)).length;
  return count === 0 ? '未被角色绑定' : `${count} 个角色绑定`;
}
function memoryLocation(connection: MemoryConnectionSummary): string {
  return `${connection.location.relativeDirectory}/${connection.location.fileName}`;
}
function failureText(error: unknown): string {
  if (error instanceof ApiError && error.status === 409) return '连接已变化，请刷新后核对再重试。';
  if (error instanceof ApiError) return error.message;
  const message = error instanceof Error ? error.message : String(error);
  return `${message} 结果未知；请刷新列表核对实际状态，不会自动重试。`;
}

export function MemoryConnectionsPanel({
  roles,
  rolesLoading = false,
  rolesError = null,
  onChanged
}: MemoryConnectionsPanelProps) {
  const roleList = roles ?? [];
  const [scope, setScope] = useState<'current' | 'archived'>('current');
  const [search, setSearch] = useState('');
  const [connections, setConnections] = useState<readonly MemoryConnectionSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [dialog, setDialog] = useState<MemoryDialog | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  const [createReconciled, setCreateReconciled] = useState(false);
  const [createReconciling, setCreateReconciling] = useState(false);
  const [focusAfterLoad, setFocusAfterLoad] = useState(false);
  const loadRequest = useRef(0);
  const pendingCreate = usePendingMemoryCreate();

  const load = useCallback(async (): Promise<boolean> => {
    const requestId = ++loadRequest.current;
    setLoading(true);
    setError(null);
    try {
      const rows = await chatApi.listMemoryConnections(true);
      if (requestId !== loadRequest.current) return false;
      setConnections(rows);
      return true;
    } catch (loadError) {
      if (requestId === loadRequest.current) setError(failureText(loadError));
      return false;
    } finally {
      if (requestId === loadRequest.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    setCreateReconciled(false);
  }, [pendingCreate?.requestId, pendingCreate?.phase]);

  useEffect(() => {
    if (!focusAfterLoad || loading) return;
    setFocusAfterLoad(false);
    const timer = window.setTimeout(() => focusMemoryStableTarget(), 0);
    return () => window.clearTimeout(timer);
  }, [focusAfterLoad, loading]);

  useEffect(() => {
    void load();
  }, [load, reloadToken]);

  const current = useMemo(() => connections.filter((item) => !item.archived), [connections]);
  const archived = useMemo(() => connections.filter((item) => item.archived), [connections]);
  const scoped = scope === 'archived' ? archived : current;
  const query = search.trim().toLocaleLowerCase();
  const visible = useMemo(
    () =>
      query === ''
        ? scoped
        : scoped.filter((item) =>
            [item.name, item.description, item.engine.name, item.location.relativeDirectory].some((value) =>
              value.toLocaleLowerCase().includes(query)
            )
          ),
    [query, scoped]
  );

  const refresh = () => setReloadToken((value) => value + 1);
  const closeDialog = () => setDialog(null);
  const reconcileCreate = async () => {
    if (pendingCreate?.phase !== 'unknown' || createReconciling) return;
    closeDialog();
    setCreateReconciling(true);
    const ok = await load();
    setCreateReconciling(false);
    if (ok) setCreateReconciled(true);
  };

  return (
    <section className="memory-connections" aria-labelledby="memory-connections-heading">
      <header className="config-section__header">
        <div>
          <h2 id="memory-connections-heading">记忆连接</h2>
          <p>普通 MCP 引擎的托管连接；创建和归档只走本页。打开页面不会启动引擎或读取记忆正文。</p>
        </div>
        <div className="config-page__actions">
          <button type="button" className="quiet-button" onClick={refresh} disabled={loading}>
            <RefreshCw size={14} aria-hidden="true" />
            刷新
          </button>
          <button type="button" className="primary-button" data-memory-action="create" onClick={() => setDialog({ kind: 'create' })}>
            <Plus size={14} aria-hidden="true" />
            新建记忆连接
          </button>
        </div>
      </header>

      <div className="config-toolbar">
        <label className="config-search">
          <Search size={14} aria-hidden="true" />
          <input
            type="search"
            aria-label="搜索记忆连接"
            placeholder="搜索名称、引擎或位置…"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </label>
        <div className="segmented" role="group" aria-label="记忆连接范围">
          <button type="button" aria-pressed={scope === 'current'} onClick={() => setScope('current')}>
            当前 <span>{loading ? '…' : error ? '—' : current.length}</span>
          </button>
          <button type="button" aria-pressed={scope === 'archived'} onClick={() => setScope('archived')}>
            已归档 <span>{loading ? '…' : error ? '—' : archived.length}</span>
          </button>
        </div>
      </div>

      {pendingCreate && dialog?.kind !== 'create' ? (
        <div className="config-notice config-notice--attention" role="status">
          <span>
            {pendingCreate.phase === 'submitting'
              ? '上次创建仍在提交；不会自动重发，请等待结果。'
              : createReconciled
                ? '已读取最新列表；不能按名称推断原创建结果。请人工核对后再决定是否开始新的创建。'
                : '上次创建结果未确认；已保留输入，不会自动重发。请先读取列表核对。'}
          </span>
          {pendingCreate.phase === 'unknown' ? (
            <div className="config-page__actions">
              <button
                type="button"
                className="quiet-button"
                onClick={() => void reconcileCreate()}
                disabled={createReconciling || loading}
              >
                <RefreshCw size={13} aria-hidden="true" />
                {createReconciling ? '核对中…' : createReconciled ? '重新读取列表' : '读取列表核对'}
              </button>
              <button
                type="button"
                className="quiet-button"
                onClick={() => setDialog({ kind: 'create' })}
              >
                查看原创建
              </button>
            </div>
          ) : null}
        </div>
      ) : null}

      {loading ? (
        <LoadingState label="正在读取记忆连接…" />
      ) : error ? (
        <ErrorNotice message={error} onRetry={refresh} />
      ) : visible.length === 0 ? (
        query !== '' ? (
          <EmptyState
            title="没有匹配的记忆连接"
            description={`没有连接匹配 “${search.trim()}”。`}
            action={<button type="button" className="quiet-button" onClick={() => setSearch('')}>清除搜索</button>}
          />
        ) : scope === 'archived' ? (
          <EmptyState title="还没有已归档记忆连接" description="归档只保留索引，数据文件不会被删除。" />
        ) : (
          <EmptyState
            title="还没有记忆连接"
            description="创建后它是一个普通 MCP 连接；角色仍需显式绑定，保存不会启动引擎。"
            action={
              <button type="button" className="primary-button" onClick={() => setDialog({ kind: 'create' })}>
                <Plus size={14} aria-hidden="true" />
                新建记忆连接
              </button>
            }
          />
        )
      ) : (
        <div className="config-table-wrap">
          <table className="config-table memory-connection-table">
            <thead>
              <tr>
                <th scope="col">名称</th>
                <th scope="col">引擎</th>
                <th scope="col">位置</th>
                <th scope="col">所有权</th>
                <th scope="col">状态</th>
                <th scope="col">角色绑定</th>
                <th scope="col"><span className="sr-only">操作</span></th>
              </tr>
            </thead>
            <tbody>
              {visible.map((connection) => (
                <tr key={connection.connectionId}>
                  <td>
                    <div className="config-identity">
                      <span className="config-avatar config-avatar--square" aria-hidden="true">
                        <Brain size={15} />
                      </span>
                      <div>
                        <strong className="config-strong" title={connection.name}>{connection.name}</strong>
                        <span className="config-subline">{connection.description || '未提供说明'}</span>
                      </div>
                    </div>
                  </td>
                  <td><span className="config-mono">{connection.engine.name} {connection.engine.version}</span></td>
                  <td><span className="config-mono memory-connection-location" title={memoryLocation(connection)}>{memoryLocation(connection)}</span></td>
                  <td>{ownershipLabel(connection, roleList)}</td>
                  <td>
                    <StatusBadge tone={statusTone(connection.status)}>{statusLabel(connection.status)}</StatusBadge>
                    {connection.missing.length > 0 ? (
                      <span className="config-subline config-subline--warn">缺少：{missingLabel(connection.missing)}</span>
                    ) : null}
                  </td>
                  <td>{roleBindings(connection, roles, rolesLoading, rolesError)}</td>
                  <td className="config-row-actions">
                    {connection.archived ? (
                      <span className="config-muted">已归档</span>
                    ) : (
                      <button
                        type="button"
                        className="quiet-button"
                        data-memory-action="archive"
                        data-memory-id={connection.connectionId}
                        onClick={() => setDialog({ kind: 'archive', connection })}
                      >
                        <Archive size={13} aria-hidden="true" />
                        归档
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <p className="config-footnote">
        <Brain size={13} aria-hidden="true" />
        「可用」只表示本机引擎、定义和数据文件已就绪，不代表进程已连接或正文已核验。归档与解除角色绑定不会删除数据文件。
      </p>

      {dialog?.kind === 'create' ? (
        <CreateMemoryDialog
          roles={roles}
          rolesLoading={rolesLoading}
          rolesError={rolesError}
          pending={pendingCreate}
          reconciled={createReconciled}
          reconciling={createReconciling}
          onReconcile={() => void reconcileCreate()}
          onClose={closeDialog}
          onCreated={() => {
            closeDialog();
            refresh();
            onChanged?.();
          }}
          fallbackFocus={() => document.querySelector<HTMLElement>('[data-memory-action="create"]')}
        />
      ) : dialog?.kind === 'archive' ? (
        <ArchiveMemoryDialog
          connection={dialog.connection}
          onClose={closeDialog}
          onArchived={() => {
            setLoading(true);
            setFocusAfterLoad(true);
            closeDialog();
            refresh();
            onChanged?.();
          }}
          onReconcile={() => {
            setLoading(true);
            setFocusAfterLoad(true);
            refresh();
          }}
          fallbackFocus={memoryStableFocusTarget}
        />
      ) : null}
    </section>
  );
}

function CreateMemoryDialog({
  roles,
  rolesLoading,
  rolesError,
  pending,
  reconciled,
  reconciling,
  onReconcile,
  onClose,
  onCreated,
  fallbackFocus
}: {
  readonly roles: readonly RoleSummary[] | undefined;
  readonly rolesLoading: boolean;
  readonly rolesError: string | null | undefined;
  readonly pending: PendingMemoryCreate | null;
  readonly reconciled: boolean;
  readonly reconciling: boolean;
  readonly onReconcile: () => void;
  readonly onClose: () => void;
  readonly onCreated: () => void;
  readonly fallbackFocus: () => HTMLElement | null;
}) {
  const rolesUnverified = rolesLoading || rolesError !== null || roles === undefined;
  const roleOptions = (roles ?? []).filter((role) => !role.archived);
  const initial = pending?.draft;
  const [name, setName] = useState(initial?.name ?? '');
  const [description, setDescription] = useState(initial?.description ?? '');
  const [owner, setOwner] = useState(initial?.owner ?? 'shared');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submitting = busy || pending?.phase === 'submitting';
  const unknown = pending?.phase === 'unknown';
  const displayError = unknown ? (reconciled ? null : pending?.error ?? null) : error;

  useEffect(() => {
    if (pending === null) return;
    setName(pending.draft.name);
    setDescription(pending.draft.description);
    setOwner(pending.draft.owner);
  }, [pending?.requestId]);

  const submit = async () => {
    if (submitting || unknown || name.trim() === '' || readPendingMemoryCreate() !== null) return;
    const draft: MemoryCreateDraftState = {
      name: name.trim(),
      description: description.trim(),
      owner
    };
    const started = beginPendingMemoryCreate(draft);
    if (started === null) return;
    setBusy(true);
    setError(null);
    try {
      const receipt: unknown = await chatApi.createMemoryConnection(memoryCreateDraft(draft));
      if (!isValidCreateReceipt(receipt)) {
        markPendingMemoryCreateUnknown(started.requestId, INVALID_CREATE_RECEIPT_TEXT);
        return;
      }
      if (!settlePendingMemoryCreate(started.requestId)) return;
      onCreated();
    } catch (createError) {
      if (isPrecommitCreateFailure(createError)) {
        if (settlePendingMemoryCreate(started.requestId)) setError(createError.message);
      } else {
        markPendingMemoryCreateUnknown(started.requestId, unknownCreateFailureText(createError));
      }
    } finally {
      setBusy(false);
    }
  };

  const startNew = () => {
    if (pending === null) return;
    clearPendingMemoryCreate();
    setError(null);
  };

  return (
    <Dialog
      title="新建记忆连接"
      description="固定使用 server-memory 2.1.1；位置由本机数据目录分配，不能在此编辑命令、环境或凭据。"
      onClose={onClose}
      busy={busy}
      fallbackFocus={fallbackFocus}
      footer={
        submitting ? (
          <>
            <button type="button" className="quiet-button" onClick={onClose} disabled={busy}>取消</button>
            <button type="button" className="primary-button" disabled>正在创建…</button>
          </>
        ) : unknown ? (
          <>
            <button type="button" className="quiet-button" onClick={onClose}>取消</button>
            {reconciled ? (
              <button type="button" className="primary-button" onClick={startNew}>
                开始新的创建
              </button>
            ) : (
              <button
                type="button"
                className="quiet-button"
                onClick={onReconcile}
                disabled={reconciling}
              >
                {reconciling ? '核对中…' : '读取列表核对'}
              </button>
            )}
          </>
        ) : (
          <>
            <button type="button" className="quiet-button" onClick={onClose} disabled={busy}>取消</button>
            <button
              type="button"
              className="primary-button"
              onClick={() => void submit()}
              disabled={busy || name.trim() === ''}
            >
              创建连接
            </button>
          </>
        )
      }
    >
      <div className="config-form">
        <label className="field">
          <span>名称</span>
          <input
            value={name}
            onChange={(event) => setName(event.target.value)}
            maxLength={200}
            autoFocus
            disabled={submitting}
          />
        </label>
        <label className="field">
          <span>说明</span>
          <input
            value={description}
            onChange={(event) => setDescription(event.target.value)}
            maxLength={4000}
            disabled={submitting}
          />
        </label>
        <label className="field">
          <span>所有权</span>
          <select
            value={owner}
            onChange={(event) => setOwner(event.target.value)}
            aria-label="记忆连接所有权"
            disabled={submitting || rolesUnverified}
          >
            <option value="shared">共享</option>
            {roleOptions.map((role) => (
              <option key={role.roleId} value={role.roleId}>{role.name || role.roleId.slice(0, 8)}</option>
            ))}
          </select>
          <small>
            {rolesLoading
              ? '正在读取角色列表，暂只能创建共享连接。'
              : rolesError
                ? '角色列表未核验，暂只能创建共享连接。'
                : roles === undefined
                  ? '角色列表未提供，暂只能创建共享连接。'
                  : '共享表示可由多个角色显式绑定；角色专属只允许该角色绑定。'}
          </small>
        </label>
        <div className="config-facts config-facts--inline config-facts--pair">
          <div><dt>引擎</dt><dd className="config-mono">server-memory 2.1.1</dd></div>
          <div><dt>位置</dt><dd>创建后显示产品数据目录相对摘要</dd></div>
        </div>
        {unknown ? (
          <p className="config-muted-block">
            原提交结果未确认；输入已保留，不存在自动重发。
            {reconciled
              ? '已读取最新列表，但不能按名称推断原结果；确认后可显式开始新的创建。'
              : '请先读取列表核对，核对失败时仍保持未决。'}
          </p>
        ) : submitting ? (
          <p className="config-muted-block">原创建仍在提交；不会自动重发。</p>
        ) : null}
        {displayError ? <p className="form-error" role="alert">{displayError}</p> : null}
      </div>
    </Dialog>
  );
}

function ArchiveMemoryDialog({
  connection,
  onClose,
  onArchived,
  onReconcile,
  fallbackFocus
}: {
  readonly connection: MemoryConnectionSummary;
  readonly onClose: () => void;
  readonly onArchived: () => void;
  readonly onReconcile: () => void;
  readonly fallbackFocus: () => HTMLElement | null;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await chatApi.archiveMemoryConnection(connection.connectionId, connection.resourceRef.revision);
      onArchived();
    } catch (archiveError) {
      setError(failureText(archiveError));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      title="归档记忆连接"
      description={`将归档「${connection.name}」。数据文件和已有角色绑定历史不会删除；本版本不提供恢复或永久删除。`}
      onClose={onClose}
      busy={busy}
      fallbackFocus={fallbackFocus}
      footer={
        <>
          <button type="button" className="quiet-button" onClick={onClose} disabled={busy}>取消</button>
          <button type="button" className="primary-button" onClick={() => void submit()} disabled={busy}>
            {busy ? '正在归档…' : '归档并保留数据'}
          </button>
        </>
      }
    >
      <div className="config-form">
        <dl className="config-facts">
          <div><dt>修订</dt><dd>R{connection.resourceRef.revision}</dd></div>
          <div><dt>位置</dt><dd className="config-mono">{memoryLocation(connection)}</dd></div>
        </dl>
        <p className="config-muted-block">归档只改变索引状态；不会启动引擎，也不会读取或改写图谱正文。</p>
        {error ? <p className="form-error" role="alert">{error}</p> : null}
        {error ? (
          <button
            type="button"
            className="quiet-button"
            onClick={() => {
              onClose();
              onReconcile();
            }}
          >
            关闭并刷新列表核对
          </button>
        ) : null}
      </div>
    </Dialog>
  );
}
