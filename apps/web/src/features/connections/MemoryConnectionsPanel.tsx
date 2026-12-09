import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Archive, Brain, Plus, RefreshCw, Search } from 'lucide-react';

import type {
  MemoryConnectionDraft,
  MemoryConnectionSummary,
  RoleSummary,
  RuntimeConfigSummary,
  RuntimeInstallation
} from '../chat/types.js';
import { clearDraft, draftKey, readDraft, writeDraft } from '../../app/objectDrafts.js';
import { ApiError, chatApi } from '../../shared/api/client.js';
import { Dialog } from '../../shared/ui/Dialog.js';
import { StudioSelect } from '../../shared/ui/StudioSelect.js';
import { ActorAvatar } from '../roles/ActorAvatar.js';
import {
  MountToAgentsPicker,
  mountFailureMessage,
  mountResourceToRoles
} from '../roles/MountToAgentsPicker.js';
import { MemoryItemsDialog } from './MemoryItemsDialog.js';
import {
  formatRuntimeVersion,
  runtimeDisplayName
} from '../runtimes/runtimeCatalog.js';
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
  readonly configs?: readonly RuntimeConfigSummary[];
  readonly runtimes?: readonly RuntimeInstallation[];
  readonly createRequest?: number;
  readonly refreshRequest?: number;
  readonly onChanged?: () => void;
  readonly onRolesChanged?: () => void;
}

type MemoryDialog =
  | { readonly kind: 'create' }
  | { readonly kind: 'archive'; readonly connection: MemoryConnectionSummary };

interface MemoryCreateDraftState {
  readonly name: string;
  readonly description: string;
  readonly owner: string;
}
type MemoryCreatePhase = 'submitting' | 'unknown' | 'failed';
interface PendingMemoryCreate {
  readonly requestId: string;
  readonly phase: MemoryCreatePhase;
  readonly draft: MemoryCreateDraftState;
  readonly error: string;
}
interface MemoryCreateTerminal {
  readonly requestId: string;
  readonly summary: MemoryConnectionSummary;
}
const MEMORY_CREATE_KEY = draftKey('memory-connection', 'create', 'pending');
const MEMORY_CREATE_TERMINAL_KEY = draftKey('memory-connection', 'create', 'terminal');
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
function readMemoryCreateTerminal(): MemoryCreateTerminal | null {
  return readDraft<MemoryCreateTerminal>(MEMORY_CREATE_TERMINAL_KEY) ?? null;
}
function writeMemoryCreateTerminal(terminal: MemoryCreateTerminal): void {
  writeDraft(MEMORY_CREATE_TERMINAL_KEY, terminal);
  emitMemoryCreate();
}
function clearMemoryCreateTerminal(requestId: string): void {
  const current = readMemoryCreateTerminal();
  if (current === null || current.requestId !== requestId) return;
  clearDraft(MEMORY_CREATE_TERMINAL_KEY);
  emitMemoryCreate();
}
function useMemoryCreateTerminal(): MemoryCreateTerminal | null {
  return useSyncExternalStore(
    subscribeMemoryCreate,
    readMemoryCreateTerminal,
    readMemoryCreateTerminal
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
  const current = readPendingMemoryCreate();
  if (current !== null && current.phase !== 'failed') return null;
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
function markPendingMemoryCreateFailed(requestId: string, error: string): PendingMemoryCreate | null {
  const current = readPendingMemoryCreate();
  if (current === null || current.requestId !== requestId) return current;
  const next: PendingMemoryCreate = { ...current, phase: 'failed', error };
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

interface PendingArchive {
  readonly connectionId: string;
  readonly attemptId: string;
  readonly expectedRevision: number;
  readonly name: string;
  readonly error: string;
}
type PendingArchiveMap = Readonly<Record<string, PendingArchive>>;
const MEMORY_ARCHIVE_KEY = draftKey('memory-connection', 'archive', 'pending');
const EMPTY_PENDING_ARCHIVES: PendingArchiveMap = Object.freeze({});
const memoryArchiveListeners = new Set<() => void>();
let archiveAttemptSequence = 0;

function readPendingArchives(): PendingArchiveMap {
  return readDraft<PendingArchiveMap>(MEMORY_ARCHIVE_KEY) ?? EMPTY_PENDING_ARCHIVES;
}
function emitMemoryArchive(): void {
  for (const listener of memoryArchiveListeners) listener();
}
function writePendingArchives(pending: PendingArchiveMap): void {
  if (Object.keys(pending).length === 0) clearDraft(MEMORY_ARCHIVE_KEY);
  else writeDraft(MEMORY_ARCHIVE_KEY, pending);
  emitMemoryArchive();
}
function subscribeMemoryArchive(listener: () => void): () => void {
  memoryArchiveListeners.add(listener);
  return () => {
    memoryArchiveListeners.delete(listener);
  };
}
function usePendingArchives(): PendingArchiveMap {
  return useSyncExternalStore(
    subscribeMemoryArchive,
    readPendingArchives,
    readPendingArchives
  );
}
function nextArchiveAttemptId(): string {
  archiveAttemptSequence += 1;
  return `archive-attempt-${Date.now()}-${archiveAttemptSequence}`;
}
function markPendingArchiveUnknown(connection: MemoryConnectionSummary, attemptId: string, expectedRevision: number, error: string): void {
  writePendingArchives({
    ...readPendingArchives(),
    [connection.connectionId]: {
      connectionId: connection.connectionId,
      attemptId,
      expectedRevision,
      name: connection.name,
      error
    }
  });
}
function clearPendingArchive(connectionId: string, attemptId?: string): boolean {
  const current = readPendingArchives();
  const entry = current[connectionId];
  if (entry === undefined) return false;
  if (attemptId !== undefined && entry.attemptId !== attemptId) return false;
  const next = { ...current };
  delete next[connectionId];
  writePendingArchives(next);
  return true;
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
function unknownArchiveFailureText(error: unknown): string {
  const detail = error instanceof Error && error.message.trim() !== ''
    ? `${error.message.trim()} `
    : '';
  return `${detail}归档结果未确认；不会自动重发。请读取列表核对。`;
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
  return `智能体：${role?.name ?? ownership.roleId.slice(0, 8)}`;
}
function roleBindings(
  connection: MemoryConnectionSummary,
  roles: readonly RoleSummary[] | undefined,
  rolesLoading: boolean,
  rolesError: string | null | undefined
): string {
  if (rolesError) return '智能体绑定未核验';
  if (rolesLoading) return '智能体绑定读取中';
  if (roles === undefined) return '智能体绑定未核验';
  const count = roles.filter((role) => role.resources.some((ref) => ref.resourceId === connection.connectionId)).length;
  return count === 0 ? '未绑定智能体' : `${count} 个智能体绑定`;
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
  configs = [],
  runtimes = [],
  createRequest = 0,
  refreshRequest = 0,
  onChanged,
  onRolesChanged
}: MemoryConnectionsPanelProps) {
  const roleList = roles ?? [];
  const [scope, setScope] = useState<'current' | 'archived'>('current');
  const [search, setSearch] = useState('');
  const [connections, setConnections] = useState<readonly MemoryConnectionSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [dialog, setDialog] = useState<MemoryDialog | null>(null);
  const [viewing, setViewing] = useState<MemoryConnectionSummary | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  const [createReconciled, setCreateReconciled] = useState(false);
  const [createReconciling, setCreateReconciling] = useState(false);
  const [focusAfterLoad, setFocusAfterLoad] = useState(false);
  const [archiveReconciling, setArchiveReconciling] = useState(false);
  const [archiveNotice, setArchiveNotice] = useState<string | null>(null);
  const [mountWarning, setMountWarning] = useState<string | null>(null);
  const loadRequest = useRef(0);
  const pendingCreate = usePendingMemoryCreate();
  const createTerminal = useMemoryCreateTerminal();
  const pendingArchives = usePendingArchives();
  const initialCreateRequest = useRef(createRequest);
  const initialRefreshRequest = useRef(refreshRequest);

  const load = useCallback(async (): Promise<readonly MemoryConnectionSummary[] | null> => {
    const requestId = ++loadRequest.current;
    setLoading(true);
    setError(null);
    try {
      const rows = await chatApi.listMemoryConnections(true);
      if (requestId !== loadRequest.current) return null;
      setConnections(rows);
      return rows;
    } catch (loadError) {
      if (requestId === loadRequest.current) setError(failureText(loadError));
      return null;
    } finally {
      if (requestId === loadRequest.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    setCreateReconciled(false);
  }, [pendingCreate?.requestId, pendingCreate?.phase]);

  useEffect(() => {
    if (createTerminal === null) return;
    const active = readPendingMemoryCreate();
    if (active === null || active.requestId === createTerminal.requestId) {
      setDialog((current) => (current?.kind === 'create' ? null : current));
    }
    setReloadToken((value) => value + 1);
    clearMemoryCreateTerminal(createTerminal.requestId);
  }, [createTerminal?.requestId]);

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

  useEffect(() => {
    if (createRequest === initialCreateRequest.current) return;
    initialCreateRequest.current = createRequest;
    if (createRequest > 0) setDialog({ kind: 'create' });
  }, [createRequest]);

  useEffect(() => {
    if (refreshRequest === initialRefreshRequest.current) return;
    initialRefreshRequest.current = refreshRequest;
    if (refreshRequest > 0) setReloadToken((value) => value + 1);
  }, [refreshRequest]);
  const closeDialog = () => setDialog(null);
  const reconcileCreate = async () => {
    if (pendingCreate?.phase !== 'unknown' || createReconciling) return;
    closeDialog();
    setCreateReconciling(true);
    const rows = await load();
    setCreateReconciling(false);
    if (rows !== null) setCreateReconciled(true);
  };
  const pendingArchiveEntries = Object.values(pendingArchives);
  const reconcileArchives = async () => {
    if (archiveReconciling) return;
    const entries = Object.values(readPendingArchives());
    if (entries.length === 0) return;
    setArchiveReconciling(true);
    setLoading(true);
    setFocusAfterLoad(true);
    const rows = await load();
    setArchiveReconciling(false);
    if (rows === null) {
      setArchiveNotice('列表读取失败；归档结果仍未确认，不会自动重发。');
      return;
    }
    let archived = 0;
    let selectable = 0;
    let missing = 0;
    for (const entry of entries) {
      const current = readPendingArchives()[entry.connectionId];
      if (current === undefined || current.attemptId !== entry.attemptId) continue;
      const row = rows.find((item) => item.connectionId === entry.connectionId);
      if (row === undefined) {
        missing += 1;
        continue;
      }
      clearPendingArchive(entry.connectionId, entry.attemptId);
      if (row.archived) archived += 1;
      else selectable += 1;
    }
    const parts: string[] = [];
    if (archived > 0) parts.push(`${archived} 个已归档`);
    if (selectable > 0) parts.push(`${selectable} 个尚未归档，可用当前修订重新选择`);
    if (missing > 0) parts.push(`${missing} 个未在列表中找到，仍未确认`);
    setArchiveNotice(parts.join('；'));
    if (archived + selectable > 0) onChanged?.();
  };

  return (
    <section className="memory-connections" aria-label="记忆连接">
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
              : pendingCreate.phase === 'failed'
                ? '上次创建未通过校验；原输入已保留，可打开修改后重试。'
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
          ) : pendingCreate.phase === 'failed' ? (
            <div className="config-page__actions">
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

      {pendingArchiveEntries.length > 0 && dialog?.kind !== 'archive' ? (
        <div className="config-notice config-notice--attention" role="status">
          <span>
            上次归档结果未确认：{pendingArchiveEntries[0]?.name}
            {pendingArchiveEntries.length > 1 ? ` 等 ${pendingArchiveEntries.length} 个` : ''}。
            请读取列表核对；不会自动重发。
          </span>
          <div className="config-page__actions">
            <button
              type="button"
              className="quiet-button"
              onClick={() => void reconcileArchives()}
              disabled={archiveReconciling || loading}
            >
              <RefreshCw size={13} aria-hidden="true" />
              {archiveReconciling ? '核对中…' : '读取列表核对'}
            </button>
          </div>
        </div>
      ) : null}
      {archiveNotice ? (
        <p className="config-muted-block" role="status">{archiveNotice}</p>
      ) : null}
      {mountWarning !== null ? (
        <div className="config-notice config-notice--attention" role="alert">
          <span>{mountWarning}</span>
          <button
            type="button"
            className="quiet-button"
            onClick={() => setMountWarning(null)}
          >
            关闭
          </button>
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
            description="创建后它是一个普通 MCP 连接；智能体仍需显式挂载，保存不会启动引擎。"
            action={
              <button type="button" className="primary-button" onClick={() => setDialog({ kind: 'create' })}>
                <Plus size={14} aria-hidden="true" />
                新建记忆连接
              </button>
            }
          />
        )
      ) : (
        <div className="connections-memory-list" role="list" aria-label="记忆连接列表">
          {visible.map((connection) => (
            <div key={connection.connectionId} className="connections-memory-row" role="listitem">
              <div className="memory-row-identity">
                <span className="config-avatar config-avatar--square" aria-hidden="true">
                  <Brain size={15} />
                </span>
                <div>
                  <strong className="config-strong" title={connection.name}>{connection.name}</strong>
                  <span className="config-subline">{connection.description || '未提供说明'}</span>
                  <span className="config-subline">{ownershipLabel(connection, roleList)}</span>
                  <span className="config-subline config-mono">
                    {connection.engine.name} {connection.engine.version}
                  </span>
                </div>
              </div>
              <code className="memory-row-location" title={memoryLocation(connection)}>
                {memoryLocation(connection)}
              </code>
              <div className="memory-row-status">
                <StatusBadge tone={statusTone(connection.status)}>{statusLabel(connection.status)}</StatusBadge>
                {connection.missing.length > 0 ? (
                  <span className="config-subline config-subline--warn">缺少：{missingLabel(connection.missing)}</span>
                ) : null}
              </div>
              <div className="memory-row-bindings">
                {roleBindings(connection, roles, rolesLoading, rolesError)}
              </div>
              <div className="memory-row-actions">
                <button
                  type="button"
                  className="quiet-button"
                  data-memory-action="view"
                  data-memory-id={connection.connectionId}
                  onClick={() => setViewing(connection)}
                >
                  查看记忆
                </button>
                {connection.archived ? (
                  <span className="config-muted">已归档</span>
                ) : pendingArchives[connection.connectionId] !== undefined ? (
                  <button
                    type="button"
                    className="quiet-button"
                    data-memory-action="archive-reconcile"
                    data-memory-id={connection.connectionId}
                    onClick={() => setDialog({ kind: 'archive', connection })}
                  >
                    <RefreshCw size={13} aria-hidden="true" />
                    核对归档
                  </button>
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
              </div>
            </div>
          ))}
        </div>
      )}

      <p className="config-footnote">
        <Brain size={13} aria-hidden="true" />
        「可用」只表示本机引擎、定义和数据文件已就绪，不代表进程已连接或正文已核验。归档与解除智能体绑定不会删除数据文件。
      </p>

      {viewing !== null ? (
        <MemoryItemsDialog
          connection={viewing}
          onClose={() => setViewing(null)}
          onChanged={() => {
            onChanged?.();
            setReloadToken((value) => value + 1);
          }}
        />
      ) : null}

      {dialog?.kind === 'create' ? (
        <CreateMemoryDialog
          roles={roles}
          rolesLoading={rolesLoading}
          rolesError={rolesError}
          configs={configs}
          runtimes={runtimes}
          pending={pendingCreate}
          reconciled={createReconciled}
          reconciling={createReconciling}
          onReconcile={() => void reconcileCreate()}
          onClose={closeDialog}
          onCreated={(warning) => {
            if (warning !== null && warning !== undefined) setMountWarning(warning);
            onChanged?.();
          }}
          onRolesChanged={onRolesChanged}
          fallbackFocus={() => document.querySelector<HTMLElement>('[data-memory-action="create"]')}
        />
      ) : dialog?.kind === 'archive' ? (
        <ArchiveMemoryDialog
          connection={dialog.connection}
          pending={pendingArchives[dialog.connection.connectionId]}
          onClose={closeDialog}
          onArchived={(attemptId) => {
            clearPendingArchive(dialog.connection.connectionId, attemptId);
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
          onReconcileUnknown={() => {
            closeDialog();
            void reconcileArchives();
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
  configs = [],
  runtimes = [],
  pending,
  reconciled,
  reconciling,
  onReconcile,
  onClose,
  onCreated,
  onRolesChanged,
  fallbackFocus
}: {
  readonly roles: readonly RoleSummary[] | undefined;
  readonly rolesLoading: boolean;
  readonly rolesError: string | null | undefined;
  readonly configs?: readonly RuntimeConfigSummary[];
  readonly runtimes?: readonly RuntimeInstallation[];
  readonly pending: PendingMemoryCreate | null;
  readonly reconciled: boolean;
  readonly reconciling: boolean;
  readonly onReconcile: () => void;
  readonly onClose: () => void;
  readonly onCreated: (mountWarning?: string | null) => void;
  readonly onRolesChanged?: () => void;
  readonly fallbackFocus: () => HTMLElement | null;
}) {
  const rolesUnverified = rolesLoading || rolesError !== null || roles === undefined;
  const roleOptions = (roles ?? []).filter((role) => !role.archived);
  const configById = new Map(configs.map((config) => [config.runtimeConfigId, config]));
  const runtimeById = new Map(runtimes.map((runtime) => [runtime.runtimeId, runtime]));
  const runtimeLabelForRole = (role: RoleSummary): string | undefined => {
    const config = role.runtimeConfigId ? configById.get(role.runtimeConfigId) : undefined;
    const runtime = config?.runtimeId ? runtimeById.get(config.runtimeId) : undefined;
    return runtime
      ? `${runtimeDisplayName(runtime.kind, runtime.brand)} · ${formatRuntimeVersion(runtime.version)}`
      : undefined;
  };
  const initial = pending?.draft;
  const [name, setName] = useState(initial?.name ?? '');
  const [description, setDescription] = useState(initial?.description ?? '');
  const [owner, setOwner] = useState(initial?.owner ?? 'shared');
  const [mountRoleIds, setMountRoleIds] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const submitting = busy || pending?.phase === 'submitting';
  const unknown = pending?.phase === 'unknown';
  const failed = pending?.phase === 'failed';
  const displayError = unknown
    ? (reconciled ? null : pending?.error ?? null)
    : failed
      ? pending?.error ?? null
      : null;

  useEffect(() => {
    if (pending === null) return;
    setName(pending.draft.name);
    setDescription(pending.draft.description);
    setOwner(pending.draft.owner);
  }, [pending?.requestId]);

  const submit = async () => {
    const currentPending = readPendingMemoryCreate();
    if (
      submitting ||
      unknown ||
      name.trim() === '' ||
      (currentPending !== null && currentPending.phase !== 'failed')
    ) return;
    const draft: MemoryCreateDraftState = {
      name: name.trim(),
      description: description.trim(),
      owner
    };
    const started = beginPendingMemoryCreate(draft);
    if (started === null) return;
    setBusy(true);
    try {
      const receipt: unknown = await chatApi.createMemoryConnection(memoryCreateDraft(draft));
      if (!isValidCreateReceipt(receipt)) {
        markPendingMemoryCreateUnknown(started.requestId, INVALID_CREATE_RECEIPT_TEXT);
        return;
      }
      // Settle the authoritative 201 first so any post-create mount warning can
      // never turn a successful connection into the unknown-creation state.
      writeMemoryCreateTerminal({ requestId: started.requestId, summary: receipt });
      settlePendingMemoryCreate(started.requestId);
      let warning: string | null = null;
      if (receipt.status === 'ready') {
        const mountTargets =
          draft.owner === 'shared' ? [...mountRoleIds] : [draft.owner];
        if (mountTargets.length > 0) {
          try {
            const mounted = await mountResourceToRoles(
              {
                resourceId: receipt.connectionId,
                revision: receipt.resourceRef.revision
              },
              mountTargets,
              roles ?? []
            );
            warning = mountFailureMessage(mounted);
            onRolesChanged?.();
          } catch (mountFailure) {
            warning = `记忆已创建，但智能体挂载未完成：${
              mountFailure instanceof Error ? mountFailure.message : String(mountFailure)
            }。可稍后在智能体中重新挂载。`;
          }
        }
      }
      onCreated(warning);
    } catch (createError) {
      if (isPrecommitCreateFailure(createError)) {
        markPendingMemoryCreateFailed(started.requestId, createError.message);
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
  };

  return (
    <Dialog
      title="新建记忆连接"
      description="创建一个保存在本机数据目录的长期记忆库；挂载后智能体可跨对话读写记忆，你也可随时打开查看或手动补充。"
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
        <div className="field">
          <span>所有权</span>
          <StudioSelect
            ariaLabel="记忆连接所有权"
            value={owner}
            searchable
            disabled={submitting || rolesUnverified}
            options={[
              { value: 'shared', label: '共享', description: '多个智能体可显式挂载' },
              ...roleOptions.map((role) => ({
                value: role.roleId,
                label: role.name || role.roleId.slice(0, 8),
                description: runtimeLabelForRole(role),
                icon: <ActorAvatar name={role.name} avatar={role.avatar} size={16} />
              }))
            ]}
            onChange={(nextOwner) => setOwner(nextOwner)}
          />
          <small>
            {rolesLoading
              ? '正在读取智能体列表，暂只能创建共享连接。'
              : rolesError
                ? '智能体列表未核验，暂只能创建共享连接。'
                : roles === undefined
                  ? '智能体列表未提供，暂只能创建共享连接。'
                  : '共享表示可由多个智能体显式挂载；智能体专属仅允许该智能体绑定。'}
          </small>
        </div>
        {owner === 'shared' ? (
          rolesUnverified ? null : (
            <MountToAgentsPicker
              roles={roleOptions}
              selected={mountRoleIds}
              onChange={setMountRoleIds}
              disabled={submitting || unknown}
            />
          )
        ) : (
          <p className="config-muted-block">创建后将自动挂载到该专属智能体。</p>
        )}
        <div className="config-facts config-facts--inline config-facts--pair">
          <div><dt>引擎</dt><dd className="config-mono">server-memory 2.1.1</dd></div>
          <div><dt>位置</dt><dd>自动保存在本机应用数据目录</dd></div>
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
        ) : failed ? (
          <p className="config-muted-block">上次提交未通过校验；原输入已保留，可修改后重试。</p>
        ) : null}
        {displayError ? <p className="form-error" role="alert">{displayError}</p> : null}
      </div>
    </Dialog>
  );
}

function ArchiveMemoryDialog({
  connection,
  pending,
  onClose,
  onArchived,
  onReconcile,
  onReconcileUnknown,
  fallbackFocus
}: {
  readonly connection: MemoryConnectionSummary;
  readonly pending: PendingArchive | undefined;
  readonly onClose: () => void;
  readonly onArchived: (attemptId: string) => void;
  readonly onReconcile: () => void;
  readonly onReconcileUnknown: () => void;
  readonly fallbackFocus: () => HTMLElement | null;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [attemptId] = useState(nextArchiveAttemptId);
  const unknown = pending !== undefined;
  const expectedRevision = pending?.expectedRevision ?? connection.resourceRef.revision;
  const displayError = unknown ? pending?.error ?? null : error;
  const submit = async () => {
    if (busy || unknown) return;
    setBusy(true);
    setError(null);
    try {
      await chatApi.archiveMemoryConnection(connection.connectionId, expectedRevision);
      onArchived(attemptId);
    } catch (archiveError) {
      if (archiveError instanceof ApiError && archiveError.status === 409) {
        setError(failureText(archiveError));
      } else {
        markPendingArchiveUnknown(connection, attemptId, expectedRevision, unknownArchiveFailureText(archiveError));
        setError(null);
      }
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      title={unknown ? '核对归档结果' : '归档记忆连接'}
      description={unknown
        ? `「${connection.name}」的上次归档结果未确认；连接已锁定，不会自动重发。`
        : `将归档「${connection.name}」。数据文件和已有智能体绑定历史不会删除；本版本不提供恢复或永久删除。`}
      onClose={onClose}
      busy={busy}
      fallbackFocus={fallbackFocus}
      footer={
        unknown ? (
          <>
            <button type="button" className="quiet-button" onClick={onClose}>关闭</button>
            <button
              type="button"
              className="quiet-button"
              onClick={onReconcileUnknown}
              disabled={busy}
            >
              <RefreshCw size={13} aria-hidden="true" />
              读取列表核对
            </button>
          </>
        ) : (
          <>
            <button type="button" className="quiet-button" onClick={onClose} disabled={busy}>取消</button>
            <button type="button" className="primary-button" onClick={() => void submit()} disabled={busy}>
              {busy ? '正在归档…' : '归档并保留数据'}
            </button>
          </>
        )
      }
    >
      <div className="config-form">
        <dl className="config-facts">
          <div><dt>修订</dt><dd>R{expectedRevision}</dd></div>
          <div><dt>位置</dt><dd className="config-mono">{memoryLocation(connection)}</dd></div>
        </dl>
        <p className="config-muted-block">
          {unknown
            ? '归档结果未确认；该连接不会在核对前再次归档。请先读取列表核对。'
            : '归档只改变索引状态；不会启动引擎，也不会读取或改写图谱正文。'}
        </p>
        {displayError ? <p className="form-error" role="alert">{displayError}</p> : null}
        {!unknown && error ? (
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
