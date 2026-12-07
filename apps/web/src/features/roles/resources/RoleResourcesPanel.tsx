import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUpRight, Edit3, Plus, RefreshCw, Save, Trash2 } from 'lucide-react';

import type {
  CredentialSummary,
  MemoryConnectionSummary,
  ResourceRef,
  ResourceSummary,
  RoleSummary
} from '../../chat/types.js';
import { ApiError, chatApi } from '../../../shared/api/client.js';
import { StudioSelect } from '../../../shared/ui/StudioSelect.js';
import {
  bumpObjectEditVersion,
  clearDraft,
  draftKey,
  readDraft,
  writeDraft
} from '../../../app/objectDrafts.js';
import {
  beginObjectSave,
  completeObjectSave,
  useObjectSaving
} from '../../../app/objectSave.js';
import { ErrorNotice, StatusBadge } from '../../config/layout.js';
import { McpDefinitionEditor } from './McpDefinitionEditor.js';
import { PreparationStatusCard } from './PreparationStatusCard.js';
import {
  isBindableCandidate,
  isBindableMemoryConnection,
  isManagedMemoryResource,
  isManageable,
  mergeRoleResources,
  ownershipLabel,
  refKey,
  refsEqual,
  type ResourceDetail,
  type RoleRefConflict
} from './resourceRefs.js';

type ResourceView = 'skills' | 'mcp' | 'memory';

interface RoleResourceDetail extends ResourceDetail {
  readonly errorStatus?: number;
}

function memoryStatusTone(
  status: MemoryConnectionSummary['status'] | undefined,
  loading: boolean,
  error: boolean
): 'complete' | 'attention' | 'blocked' | 'neutral' {
  if (error) return 'attention';
  if (loading) return 'neutral';
  if (status === 'ready') return 'complete';
  if (status === 'incomplete') return 'attention';
  if (status === 'data-unavailable') return 'blocked';
  if (status === 'archived') return 'neutral';
  return 'attention';
}
function memoryStatusLabel(status: MemoryConnectionSummary['status'] | undefined, loading: boolean, error: boolean): string {
  if (error) return '状态不可用';
  if (loading) return '状态读取中';
  if (status === 'ready') return '可用';
  if (status === 'incomplete') return '待补';
  if (status === 'data-unavailable') return '数据不可用';
  if (status === 'archived') return '已归档';
  return '未解析';
}
function resourceKindLabel(kind: ResourceSummary['kind']): string {
  if (kind === 'mcp') return 'MCP';
  if (kind === 'skill') return 'Skill';
  if (kind === 'integration') return '集成';
  if (kind === 'memory') return '旧 memory 元数据';
  return '资源';
}

interface RoleResourcesProps {
  readonly view: ResourceView;
  readonly role: RoleSummary;
  readonly resources: readonly ResourceSummary[];
  readonly resourcesError: string | null;
  readonly onReloadResources?: () => void;
  readonly credentials: readonly CredentialSummary[];
  readonly credentialsLoading?: boolean;
  readonly credentialsError?: string | null;
  readonly onRoleChanged: (role: RoleSummary) => void;
  readonly onReloadRole: () => void | Promise<RoleSummary | null>;
  readonly onOpenMemoryConnections?: () => void;
  readonly unavailableReason?: string;
  readonly infoNotice?: string;
}

interface RoleResourcesDraft {
  readonly refs: readonly ResourceRef[];
  readonly dirty: boolean;
  readonly baseRefs?: readonly ResourceRef[];
  readonly baseRevision?: number;
  readonly conflicts?: readonly RoleRefConflict[];
}

export function RoleResourcesPanel({
  view,
  role,
  resources,
  resourcesError,
  onReloadResources,
  credentials,
  credentialsLoading = false,
  credentialsError = null,
  onRoleChanged,
  onReloadRole,
  onOpenMemoryConnections,
  unavailableReason,
  infoNotice
}: RoleResourcesProps) {
  const kind = view === 'skills' ? 'skill' : 'mcp';
  const memoryView = view === 'memory';
  const matchesView = (resource: ResourceSummary | undefined): boolean =>
    memoryView
      ? resource !== undefined && isManagedMemoryResource(resource)
      : resource?.kind === kind && (kind !== 'mcp' || !isManagedMemoryResource(resource));
  const key = draftKey('role', role.roleId, 'resources');
  const stored = readDraft<RoleResourcesDraft>(key);
  const [refs, setRefs] = useState<readonly ResourceRef[]>(stored?.refs ?? role.resources);
  const [baseline, setBaseline] = useState<readonly ResourceRef[]>(stored?.baseRefs ?? role.resources);
  const [baseRevision, setBaseRevision] = useState(stored?.baseRevision ?? role.revision);
  const [conflicts, setConflicts] = useState<readonly RoleRefConflict[]>(stored?.conflicts ?? []);
  const [dirty, setDirty] = useState(stored?.dirty ?? false);
  const [details, setDetails] = useState<ReadonlyMap<string, RoleResourceDetail>>(new Map());
  const [candidateId, setCandidateId] = useState('');
  const [localBusy, setLocalBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const [mcpEditor, setMcpEditor] = useState<{ readonly resource?: ResourceSummary } | null>(null);
  const [memoryConnections, setMemoryConnections] = useState<readonly MemoryConnectionSummary[]>([]);
  const [memoryStatusLoading, setMemoryStatusLoading] = useState(false);
  const [memoryStatusError, setMemoryStatusError] = useState<string | null>(null);
  const [memoryReloadToken, setMemoryReloadToken] = useState(0);
  const latestRefs = useRef(refs);
  latestRefs.current = refs;
  const detailRequest = useRef(0);
  const saving = useObjectSaving(key);
  const busy = localBusy || saving;
  const refSignature = refs.map(refKey).sort().join('|');
  const roleRef = useRef(role);
  roleRef.current = role;

  useEffect(() => {
    if (readDraft(key) !== undefined) return;
    setRefs(role.resources);
    setBaseline(role.resources);
    setBaseRevision(role.revision);
    setConflicts([]);
    setDirty(false);
  }, [key, role.revision]);

  useEffect(() => {
    const requestId = ++detailRequest.current;
    const expectedRole = role.roleId;
    if (refs.length === 0) {
      setDetails(new Map());
      return;
    }
    setDetails(new Map());
    void Promise.all(
      refs.map(async (ref) => {
        try {
          const summary = await chatApi.getResource(ref.resourceId, ref.revision);
          return [refKey(ref), { summary }] as const;
        } catch (readError) {
          return [
            refKey(ref),
            {
              error: readError instanceof Error ? readError.message : String(readError),
              ...(readError instanceof ApiError ? { errorStatus: readError.status } : {})
            }
          ] as const;
        }
      })
    ).then((entries) => {
      if (requestId !== detailRequest.current || roleRef.current.roleId !== expectedRole) return;
      const next = new Map<string, RoleResourceDetail>();
      for (const [key, value] of entries) next.set(key, value);
      setDetails(next);
    });
  }, [refs.length === 0 ? '' : refSignature, role.roleId]);

  const updateRefs = (next: readonly ResourceRef[]) => {
    bumpObjectEditVersion(key);
    const nextDirty = !refsEqual(next, baseline) || conflicts.length > 0 || saving;
    setRefs(next);
    setDirty(nextDirty);
    setError(null);
    setNotice(null);
    if (nextDirty) {
      writeDraft(key, {
        refs: next,
        dirty: true,
        baseRefs: baseline,
        baseRevision,
        ...(conflicts.length === 0 ? {} : { conflicts })
      } satisfies RoleResourcesDraft);
    } else {
      clearDraft(key);
    }
  };

  const applyLatestRole = (
    latest: RoleSummary,
    options: { readonly markConflict: boolean }
  ): ReturnType<typeof mergeRoleResources> => {
    const merged = mergeRoleResources(baseline, refs, latest.resources);
    const nextDirty =
      merged.conflicts.length > 0 || !refsEqual(merged.refs, latest.resources);
    setBaseline(latest.resources);
    setBaseRevision(latest.revision);
    setRefs(merged.refs);
    setDirty(nextDirty);
    setConflicts(merged.conflicts);
    setConflict(options.markConflict && merged.conflicts.length > 0);
    if (nextDirty) {
      writeDraft(key, {
        refs: merged.refs,
        dirty: true,
        baseRefs: latest.resources,
        baseRevision: latest.revision,
        ...(merged.conflicts.length === 0 ? {} : { conflicts: merged.conflicts })
      } satisfies RoleResourcesDraft);
    } else {
      clearDraft(key);
    }
    return merged;
  };

  const saveAndBindMcp = async (resource: ResourceSummary) => {
    if (conflicts.length > 0) {
      throw new Error('请先在能力页处理未解决的资源冲突后再绑定。');
    }
    if (busy) {
      throw new Error('资源绑定保存正在进行中，请稍候再重试绑定。');
    }
    if (role.archived) {
      throw new Error('当前智能体已归档，无法绑定 MCP。');
    }
    if (unavailableReason !== undefined) {
      throw new Error(unavailableReason);
    }
    const token = beginObjectSave(key);
    if (token === null) {
      throw new Error('资源绑定保存正在进行中，请稍候再重试绑定。');
    }
    const nextRefs = [
      ...refs.filter((ref) => ref.resourceId !== resource.resourceId),
      { resourceId: resource.resourceId, revision: resource.revision }
    ];
    setLocalBusy(true);
    setError(null);
    setNotice(null);
    try {
      const next = await chatApi.updateRole(role.roleId, baseRevision, {
        resources: nextRefs
      } as never);
      const settlement = completeObjectSave(token);
      if (!settlement.current) {
        throw new Error('资源绑定保存已失效；请重新核对后再次绑定。');
      }
      setRefs(next.resources);
      setBaseline(next.resources);
      setBaseRevision(next.revision);
      setConflicts([]);
      setDirty(false);
      clearDraft(key);
      onRoleChanged(next);
      setNotice('MCP 定义已保存并绑定到当前智能体。');
    } catch (bindError) {
      completeObjectSave(token);
      if (
        bindError instanceof ApiError &&
        bindError.reasonCode === 'revision_conflict'
      ) {
        setConflict(true);
        let latest: RoleSummary;
        try {
          latest = await chatApi.getRole(role.roleId);
        } catch (readError) {
          const message =
            readError instanceof Error ? readError.message : String(readError);
          setError(`角色修订冲突；读取最新角色失败：${message}`);
          throw readError;
        }
        if (latest.roleId !== role.roleId) {
          const message = '角色修订冲突；读取到的不是同一角色，请关闭弹窗后重试。';
          setError(message);
          throw new Error(message);
        }
        const merged = applyLatestRole(latest, { markConflict: true });
        onRoleChanged(latest);
        if (merged.conflicts.length > 0) {
          const message = `角色修订冲突已刷新到 ${latest.revision}；仍有资源冲突，请关闭弹窗后在能力页解决。`;
          setError(message);
          throw new Error(message);
        }
        const message = `角色修订冲突已刷新到 ${latest.revision}；MCP 定义已保存为修订 ${resource.revision}，请点击「重试绑定到当前智能体」。`;
        setNotice(message);
        throw new Error(message);
      }
      const message = bindError instanceof Error ? bindError.message : String(bindError);
      setError(message);
      throw bindError;
    } finally {
      setLocalBusy(false);
    }
  };

  const save = async () => {
    if (busy || !dirty) return;
    if (conflicts.length > 0) {
      setError('存在同一资源的外部修订冲突；请先放弃冲突项并采用最新角色事实，保存已暂停。');
      return;
    }
    const token = beginObjectSave(key);
    if (token === null) {
      setError('资源绑定保存正在进行中，请稍候。');
      return;
    }
    const submitted = refs;
    setLocalBusy(true);
    setError(null);
    setNotice(null);
    setConflict(false);
    try {
      const next = await chatApi.updateRole(role.roleId, baseRevision, {
        resources: submitted
      });
      const settlement = completeObjectSave(token);
      if (!settlement.current) return;
      setBaseline(next.resources);
      setBaseRevision(next.revision);
      setConflicts([]);
      onRoleChanged(next);
      if (!settlement.editedSince) {
        setRefs(next.resources);
        setDirty(false);
        clearDraft(key);
        setNotice(`已保存资源绑定，角色修订 ${next.revision}。`);
      } else {
        setDirty(true);
        // A remounted/current editor may own a newer draft; never replace it
        // with the snapshot this ACK submitted.
        const currentDraft = readDraft<RoleResourcesDraft>(key);
        writeDraft(key, {
          refs: currentDraft?.refs ?? latestRefs.current,
          dirty: true,
          baseRefs: next.resources,
          baseRevision: next.revision
        } satisfies RoleResourcesDraft);
        setNotice(`已保存提交时的资源绑定（角色修订 ${next.revision}）；之后的修改仍保留。`);
      }
    } catch (saveError) {
      const settlement = completeObjectSave(token);
      if (!settlement.current) {
        setLocalBusy(false);
        return;
      }
      const message = saveError instanceof Error ? saveError.message : String(saveError);
      setError(message);
      if (saveError instanceof ApiError && saveError.reasonCode === 'revision_conflict') {
        setConflict(true);
      }
      if (settlement.editedSince) {
        // Keep a newer shared draft; only attach the local error.
        const currentDraft = readDraft<RoleResourcesDraft>(key);
        if (currentDraft === undefined) {
          writeDraft(key, {
            refs: latestRefs.current,
            dirty: true,
            baseRefs: baseline,
            baseRevision
          } satisfies RoleResourcesDraft);
        }
      }
    } finally {
      setLocalBusy(false);
    }
  };

  const reloadLatest = async () => {
    if (busy) return;
    setLocalBusy(true);
    setError(null);
    setNotice(null);
    try {
      const latest = await onReloadRole();
      if (!latest || latest.roleId !== role.roleId) {
        setError('未能读取同一角色的最新修订；保留当前草稿，未自动写入。');
        return;
      }
      const merged = applyLatestRole(latest, { markConflict: false });
      if (merged.conflicts.length > 0) {
        setError(`资源冲突：${merged.conflicts.map((item) => item.resourceId.slice(0, 8)).join('、')}；已保留本地冲突意图，未自动写入。`);
      } else {
        setNotice(`已核对最新角色修订 ${latest.revision}；未触碰的绑定保留最新事实。`);
      }
    } catch (readError) {
      setError(readError instanceof Error ? readError.message : String(readError));
    } finally {
      setLocalBusy(false);
    }
  };

  const adoptLatest = () => {
    const ids = new Set(conflicts.map((item) => item.resourceId));
    const next = [
      ...refs.filter((ref) => !ids.has(ref.resourceId)),
      ...baseline.filter((ref) => ids.has(ref.resourceId))
    ];
    setRefs(next);
    setConflicts([]);
    setConflict(false);
    const nextDirty = !refsEqual(next, baseline);
    setDirty(nextDirty);
    setError(null);
    setNotice('已放弃冲突项并采用最新角色绑定；其它本地修改仍保留。');
    if (nextDirty) {
      writeDraft(key, {
        refs: next,
        dirty: true,
        baseRefs: baseline,
        baseRevision
      } satisfies RoleResourcesDraft);
    } else {
      clearDraft(key);
    }
  };

  useEffect(() => {
    if (!memoryView) return;
    let active = true;
    setMemoryStatusLoading(true);
    setMemoryStatusError(null);
    void chatApi.listMemoryConnections(true)
      .then((rows) => { if (active) setMemoryConnections(rows); })
      .catch((error) => { if (active) setMemoryStatusError(error instanceof Error ? error.message : String(error)); })
      .finally(() => { if (active) setMemoryStatusLoading(false); });
    return () => { active = false; };
  }, [memoryView, memoryReloadToken]);

  const readyMemoryIds = new Set(
    memoryStatusError === null && !memoryStatusLoading
      ? memoryConnections
          .filter((connection) => !connection.archived && connection.status === 'ready')
          .map((connection) => connection.connectionId)
      : []
  );
  const boundForView = refs.filter((ref) => matchesView(details.get(refKey(ref))?.summary));
  const otherRefs = refs.filter((ref) => !matchesView(details.get(refKey(ref))?.summary));
  const unresolvedOrdinal = new Map<string, number>();
  for (const ref of otherRefs) {
    if (details.get(refKey(ref))?.summary === undefined) {
      unresolvedOrdinal.set(refKey(ref), unresolvedOrdinal.size + 1);
    }
  }
  const candidates = useMemo(
    () => resources.filter((resource) =>
      memoryView
        ? isBindableMemoryConnection(resource, role.roleId) && readyMemoryIds.has(resource.resourceId)
        : isBindableCandidate(resource, kind, role.roleId) &&
          (kind !== 'mcp' || !isManagedMemoryResource(resource))
    ),
    [kind, memoryConnections, memoryStatusError, memoryStatusLoading, memoryView, resources, role.roleId]
  );
  const selectedCandidate = candidates.find(
    (resource) => resource.resourceId === candidateId
  );
  const hasAdditions = refs.some(
    (ref) => !baseline.some((base) => refKey(base) === refKey(ref))
  );
  const canAdd =
    unavailableReason === undefined &&
    selectedCandidate !== undefined &&
    !refs.some((ref) => ref.resourceId === selectedCandidate.resourceId);
  const manageableMcps = useMemo(
    () => resources.filter((resource) =>
      isManageable(resource, 'mcp', role.roleId) && !isManagedMemoryResource(resource)
    ),
    [resources, role.roleId]
  );
  const boundMcps = memoryView
    ? []
    : boundForView
        .map((ref) => details.get(refKey(ref))?.summary)
        .filter((resource): resource is ResourceSummary =>
          resource?.kind === 'mcp' && !isManagedMemoryResource(resource)
        );

  const add = () => {
    if (unavailableReason !== undefined || !canAdd || selectedCandidate === undefined) return;
    updateRefs([...refs, { resourceId: selectedCandidate.resourceId, revision: selectedCandidate.revision }]);
    setCandidateId('');
  };

  const upgrade = (ref: ResourceRef) => {
    const candidate = candidates
      .filter((resource) => resource.resourceId === ref.resourceId)
      .sort((left, right) => right.revision - left.revision)[0];
    if (candidate === undefined || candidate.revision <= ref.revision) return;
    updateRefs(
      refs.map((item) =>
        item.resourceId === ref.resourceId && item.revision === ref.revision
          ? { resourceId: ref.resourceId, revision: candidate.revision }
          : item
      )
    );
  };

  const remove = (ref: ResourceRef) => {
    updateRefs(refs.filter((item) => refKey(item) !== refKey(ref)));
  };

  const reset = () => {
    setRefs(role.resources);
    setDirty(false);
    setError(null);
    setConflict(false);
    setNotice(null);
    clearDraft(key);
  };

  const uniqueMcps = new Map<string, ResourceSummary>();
  for (const resource of [...manageableMcps, ...boundMcps]) {
    uniqueMcps.set(refKey(resource), resource);
  }

  return (
    <section className="role-resources" aria-labelledby="role-resources-heading">
      <header className="config-section__header">
        <div>
          <h2 id="role-resources-heading">
            {memoryView ? '记忆绑定' : kind === 'skill' ? 'Skill 绑定' : 'MCP 绑定'}
          </h2>
          <p>
            {memoryView
              ? '只显示可绑定的托管记忆；绑定只在你保存时写入，不会启动引擎或读取记忆正文。'
              : '角色绑定固定到精确修订；添加、移除或升级只在你保存时写入，不会因为目录出现新版本而自动升级。资源定义与角色绑定是两个显式动作。'}
          </p>
        </div>
      </header>
      {resourcesError ? (
        <ErrorNotice
          message={`资源元数据不可用：${resourcesError}`}
          {...(onReloadResources === undefined ? {} : { onRetry: onReloadResources })}
        />
      ) : null}
      {unavailableReason === undefined && infoNotice !== undefined ? (
        <div className="config-notice" role="status">
          <span>{infoNotice}</span>
        </div>
      ) : null}
      {memoryView && memoryStatusError ? (
        <ErrorNotice message={`记忆连接状态不可用：${memoryStatusError}；已有绑定仍可移除，但不能新增。`} />
      ) : memoryView && memoryStatusLoading ? (
        <p className="config-loading" role="status">正在核对记忆连接可用状态…</p>
      ) : null}
      {conflict ? (
        <ErrorNotice
          message={error ?? '角色修订冲突。'}
          onRetry={() => void reloadLatest()}
          retryLabel="读取最新角色"
        />
      ) : null}
      {conflicts.length > 0 ? (
        <div className="resource-conflict">
          <ErrorNotice
            message={`资源冲突：${conflicts.map((item) => item.resourceId.slice(0, 8)).join('、')}；同一资源在外部已有不同修订，当前草稿未自动写入。`}
          />
          <button type="button" className="quiet-button" onClick={adoptLatest}>
            放弃冲突项并采用最新
          </button>
        </div>
      ) : null}
      {error !== null && !conflict && conflicts.length === 0 ? (
        <ErrorNotice message={error} />
      ) : null}
      {notice ? <p className="config-success" role="status">{notice}</p> : null}
      {unavailableReason !== undefined ? (
        <div className="config-notice config-notice--attention" role="status">
          <span>{unavailableReason} 既有绑定仍可查看和移除；本页不允许新增或升级。</span>
        </div>
      ) : null}

      {unavailableReason === undefined ? (
      <div className="resource-binding-toolbar">
        <div className="field">
          <span>添加{memoryView ? '记忆' : kind === 'skill' ? ' Skill' : ' MCP'}候选</span>
          <StudioSelect
            ariaLabel={`添加${memoryView ? '记忆' : kind === 'skill' ? 'Skill' : 'MCP'}候选`}
            placeholder="选择共享或当前角色专属资源"
            value={candidateId}
            searchable
            options={[
              { value: '', label: '选择共享或当前角色专属资源' },
              ...candidates
                .filter(
                  (resource) => !refs.some((ref) => ref.resourceId === resource.resourceId)
                )
                .map((resource) => ({
                  value: resource.resourceId,
                  label: `${resource.name || '未命名'} · R${resource.revision}`,
                  description: ownershipLabel(resource, role.roleId)
                }))
            ]}
            onChange={(resourceId) => setCandidateId(resourceId)}
          />
        </div>
        <button type="button" className="secondary-button" onClick={add} disabled={!canAdd}>
          <Plus size={14} aria-hidden="true" />
          添加绑定
        </button>
        <button
          type="button"
          className="quiet-button"
          onClick={() => {
            void onReloadResources?.();
            if (memoryView) setMemoryReloadToken((value) => value + 1);
          }}
        >
          <RefreshCw size={14} aria-hidden="true" />
          {memoryView ? '刷新目录与状态' : '刷新目录'}
        </button>
      </div>
      ) : null}

      {boundForView.length === 0 ? (
        <p className="config-muted-block" role="status">
          还没有绑定{memoryView ? '记忆连接' : kind === 'skill' ? ' Skill' : ' MCP'}。
        </p>
      ) : (
        <ul className="resource-binding-list">
          {boundForView.map((ref) => {
            const detail = details.get(refKey(ref));
            const resource = detail?.summary;
            const memory = memoryView
              ? memoryConnections.find((item) => item.connectionId === ref.resourceId)
              : undefined;
            const candidate = candidates
              .filter((item) => item.resourceId === ref.resourceId)
              .sort((left, right) => right.revision - left.revision)[0];
            const canUpgrade = candidate !== undefined && candidate.revision > ref.revision;
            return (
              <li key={refKey(ref)}>
                <div className="resource-list__identity">
                  <strong>{resource?.name ?? '读取中…'}</strong>
                  <span>{resource?.description || '未提供说明'}</span>
                  <span className="config-subline">
                    {ownershipLabel(resource, role.roleId)} · R{ref.revision}
                  </span>
                </div>
                <div className="resource-list__meta">
                  <StatusBadge
                    tone={memoryView
                      ? memoryStatusTone(memory?.status, memoryStatusLoading, memoryStatusError !== null)
                      : resource?.archived ? 'neutral' : resource?.runnable ? 'complete' : 'attention'}
                  >
                    {memoryView
                      ? memoryStatusLabel(memory?.status, memoryStatusLoading, memoryStatusError !== null)
                      : resource?.archived ? '已归档' : resource?.runnable ? '可用' : '待补'}
                  </StatusBadge>
                  {resource?.missing.includes('body') ? <span className="config-warning">缺包</span> : null}
                  {canUpgrade && unavailableReason === undefined ? (
                    <button type="button" className="quiet-button" onClick={() => upgrade(ref)}>
                      <ArrowUpRight size={13} aria-hidden="true" />
                      升级到 R{candidate.revision}
                    </button>
                  ) : null}
                  {kind === 'mcp' && !memoryView && resource !== undefined &&
                  isManageable(resource, 'mcp', role.roleId) && !isManagedMemoryResource(resource) ? (
                    <button type="button" className="quiet-button" onClick={() => setMcpEditor({ resource })}>
                      <Edit3 size={13} aria-hidden="true" />
                      编辑定义
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="icon-button"
                    aria-label={`移除 ${resource?.name ?? ref.resourceId}`}
                    onClick={() => remove(ref)}
                  >
                    <Trash2 size={14} aria-hidden="true" />
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {otherRefs.length > 0 ? (
        <div className="resource-binding-other">
          <strong>保留其它/未解析引用 {otherRefs.length} 个</strong>
          <ul className="resource-list">
            {otherRefs.map((ref) => {
              const detail = details.get(refKey(ref));
              const ordinal = unresolvedOrdinal.get(refKey(ref)) ?? 0;
              const label = detail?.summary?.name
                ?? (detail === undefined ? `读取中的引用 ${ordinal}` : `未解析引用 ${ordinal}`);
              const removable = detail !== undefined && (
                (detail.summary !== undefined && detail.summary.missing.includes('body')) ||
                (detail.summary === undefined && detail.errorStatus === 404)
              );
              return (
                <li key={refKey(ref)}>
                  <div className="resource-list__identity">
                    <strong>{label}</strong>
                    <span>
                      {detail?.summary
                        ? `${resourceKindLabel(detail.summary.kind)}${
                            isManagedMemoryResource(detail.summary) ? ' · 托管记忆' : ''
                          } · ${ownershipLabel(detail.summary, role.roleId)}${
                            detail.summary.archived ? ' · 已归档' : ''
                          }${detail.summary.missing.includes('body') ? ' · 缺包' : ''}`
                        : detail?.error ?? '读取中…'}
                    </span>
                  </div>
                  <div className="resource-list__meta">
                    <span>R{ref.revision}</span>
                    {removable ? (
                      <button
                        type="button"
                        className="icon-button"
                        aria-label={`移除 ${label}`}
                        onClick={() => remove(ref)}
                      >
                        <Trash2 size={14} aria-hidden="true" />
                      </button>
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ul>
          <p className="config-muted-block">已解析引用只读；已确认失效/未解析的引用可显式移除；其余保存时原样保留。</p>
        </div>
      ) : null}

      <div className="config-actions">
        <span className="config-char-count" role="status">
          {dirty ? '有未保存资源绑定' : '没有未保存资源绑定'}
        </span>
        <button type="button" className="quiet-button" onClick={reset} disabled={!dirty || busy || conflicts.length > 0}>
          还原未保存修改
        </button>
        <button
          type="button"
          className="secondary-button"
          onClick={() => void save()}
          disabled={!dirty || busy || conflicts.length > 0 || (unavailableReason !== undefined && hasAdditions)}
          title={unavailableReason !== undefined && hasAdditions ? unavailableReason : undefined}
        >
          <Save size={14} aria-hidden="true" />
          {busy ? '正在保存…' : '保存资源绑定'}
        </button>
      </div>

      {view === 'mcp' ? (
        <section className="mcp-definition-list" aria-labelledby="mcp-definition-heading">
          <header className="config-section__header">
            <div>
              <h2 id="mcp-definition-heading">MCP 定义</h2>
              <p>定义正文只在明确编辑时读取；保存不会启动、连接或测试 MCP，也不会自动改变上方角色绑定。</p>
            </div>
            <button type="button" className="quiet-button" onClick={() => setMcpEditor({})}>
              <Plus size={14} aria-hidden="true" />
              新建 MCP
            </button>
          </header>
          {credentialsError ? (
            <ErrorNotice message={`凭据 metadata 不可用：${credentialsError}`} />
          ) : credentialsLoading ? (
            <p className="config-loading" role="status">正在读取 MCP 凭据候选…</p>
          ) : null}
          {uniqueMcps.size === 0 ? (
            <p className="config-muted-block">还没有可管理的 MCP 定义。</p>
          ) : (
            <ul className="resource-list">
              {[...uniqueMcps.values()].map((resource) => (
                <li key={refKey(resource)}>
                  <div className="resource-list__identity">
                    <strong>{resource.name || '未命名 MCP'}</strong>
                    <span>{resource.description || '未提供说明'}</span>
                  </div>
                  <div className="resource-list__meta">
                    <StatusBadge tone={resource.missing.includes('body') ? 'blocked' : 'complete'}>
                      {resource.missing.includes('body') ? '缺定义' : '已定义'}
                    </StatusBadge>
                    <span>{ownershipLabel(resource, role.roleId)}</span>
                    <span>R{resource.revision}</span>
                    {isManageable(resource, 'mcp', role.roleId) ? (
                      <button type="button" className="quiet-button" onClick={() => setMcpEditor({ resource })}>
                        <Edit3 size={13} aria-hidden="true" />
                        编辑定义
                      </button>
                    ) : null}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      ) : null}

      {memoryView ? (
        <div className="memory-management-link">
          <span>记忆连接的新建、归档和可用状态在「连接」页管理。</span>
          {onOpenMemoryConnections ? (
            <button type="button" className="quiet-button" onClick={onOpenMemoryConnections}>
              打开记忆连接
            </button>
          ) : null}
        </div>
      ) : null}

      <details className="preparation-diagnostic">
        <summary>底层运行快照诊断（高级）</summary>
        <PreparationStatusCard role={role} />
      </details>

      {mcpEditor !== null ? (
        <McpDefinitionEditor
          role={role}
          {...(mcpEditor.resource === undefined ? {} : { resource: mcpEditor.resource })}
          credentials={credentials}
          onClose={() => setMcpEditor(null)}
          onDefinitionSaved={() => onReloadResources?.()}
          onSaveAndBind={saveAndBindMcp}
          onSaved={(_resource, bound) => {
            setMcpEditor(null);
            setNotice(
              bound
                ? 'MCP 定义已保存并绑定到当前智能体。'
                : 'MCP 定义已保存；角色绑定未改变。'
            );
          }}
        />
      ) : null}
    </section>
  );
}
