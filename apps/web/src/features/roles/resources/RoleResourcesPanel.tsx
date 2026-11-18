import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUpRight, Edit3, Plus, RefreshCw, Save, Trash2 } from 'lucide-react';

import type {
  CredentialSummary,
  ResourceRef,
  ResourceSummary,
  RoleSummary
} from '../../chat/types.js';
import { ApiError, chatApi } from '../../../shared/api/client.js';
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
  isManageable,
  mergeRoleResources,
  ownershipLabel,
  refKey,
  refsEqual,
  type ResourceDetail,
  type RoleRefConflict
} from './resourceRefs.js';

type ResourceView = 'skills' | 'mcp';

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
  onReloadRole
}: RoleResourcesProps) {
  const kind = view === 'skills' ? 'skill' : 'mcp';
  const key = draftKey('role', role.roleId, 'resources');
  const stored = readDraft<RoleResourcesDraft>(key);
  const [refs, setRefs] = useState<readonly ResourceRef[]>(stored?.refs ?? role.resources);
  const [baseline, setBaseline] = useState<readonly ResourceRef[]>(stored?.baseRefs ?? role.resources);
  const [baseRevision, setBaseRevision] = useState(stored?.baseRevision ?? role.revision);
  const [conflicts, setConflicts] = useState<readonly RoleRefConflict[]>(stored?.conflicts ?? []);
  const [dirty, setDirty] = useState(stored?.dirty ?? false);
  const [details, setDetails] = useState<ReadonlyMap<string, ResourceDetail>>(new Map());
  const [candidateId, setCandidateId] = useState('');
  const [localBusy, setLocalBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const [mcpEditor, setMcpEditor] = useState<{ readonly resource?: ResourceSummary } | null>(null);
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
            { error: readError instanceof Error ? readError.message : String(readError) }
          ] as const;
        }
      })
    ).then((entries) => {
      if (requestId !== detailRequest.current || roleRef.current.roleId !== expectedRole) return;
      const next = new Map<string, ResourceDetail>();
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
      const merged = mergeRoleResources(baseline, refs, latest.resources);
      const nextDirty =
        merged.conflicts.length > 0 || !refsEqual(merged.refs, latest.resources);
      setBaseline(latest.resources);
      setBaseRevision(latest.revision);
      setConflicts(merged.conflicts);
      setRefs(merged.refs);
      setDirty(nextDirty);
      setConflict(false);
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

  const boundForView = refs.filter(
    (ref) => details.get(refKey(ref))?.summary?.kind === kind
  );
  const otherRefs = refs.filter(
    (ref) => details.get(refKey(ref))?.summary?.kind !== kind
  );
  const candidates = useMemo(
    () => resources.filter((resource) => isBindableCandidate(resource, kind, role.roleId)),
    [kind, resources, role.roleId]
  );
  const selectedCandidate = candidates.find(
    (resource) => resource.resourceId === candidateId
  );
  const canAdd =
    selectedCandidate !== undefined &&
    !refs.some((ref) => ref.resourceId === selectedCandidate.resourceId);
  const manageableMcps = useMemo(
    () => resources.filter((resource) => isManageable(resource, 'mcp', role.roleId)),
    [resources, role.roleId]
  );
  const boundMcps = boundForView
    .map((ref) => details.get(refKey(ref))?.summary)
    .filter((resource): resource is ResourceSummary => resource?.kind === 'mcp');

  const add = () => {
    if (!canAdd || selectedCandidate === undefined) return;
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
            {kind === 'skill' ? 'Skill 绑定' : 'MCP 绑定'}
          </h2>
          <p>
            角色绑定固定到精确修订；添加/移除/升级只通过角色 PATCH 保存，不会因为目录出现新版本而自动升级。
            资源定义与角色绑定是两个显式动作。
          </p>
        </div>
      </header>
      {resourcesError ? (
        <ErrorNotice
          message={`资源元数据不可用：${resourcesError}`}
          {...(onReloadResources === undefined ? {} : { onRetry: onReloadResources })}
        />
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

      <div className="resource-binding-toolbar">
        <label className="field">
          <span>添加{kind === 'skill' ? ' Skill' : ' MCP'}候选</span>
          <select
            value={candidateId}
            onChange={(event) => setCandidateId(event.target.value)}
            aria-label={`添加${kind === 'skill' ? 'Skill' : 'MCP'}候选`}
          >
            <option value="">选择共享或当前角色专属资源</option>
            {candidates
              .filter((resource) => !refs.some((ref) => ref.resourceId === resource.resourceId))
              .map((resource) => (
                <option key={resource.resourceId} value={resource.resourceId}>
                  {resource.name || '未命名'} · R{resource.revision} · {ownershipLabel(resource, role.roleId)}
                </option>
              ))}
          </select>
        </label>
        <button type="button" className="primary-button" onClick={add} disabled={!canAdd}>
          <Plus size={14} aria-hidden="true" />
          添加绑定
        </button>
        <button type="button" className="quiet-button" onClick={() => void onReloadResources?.()}>
          <RefreshCw size={14} aria-hidden="true" />
          刷新目录
        </button>
      </div>

      {boundForView.length === 0 ? (
        <p className="config-muted-block" role="status">
          还没有绑定 {kind === 'skill' ? 'Skill' : 'MCP'}。
        </p>
      ) : (
        <ul className="resource-binding-list">
          {boundForView.map((ref) => {
            const detail = details.get(refKey(ref));
            const resource = detail?.summary;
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
                    tone={resource?.archived ? 'neutral' : resource?.runnable ? 'complete' : 'attention'}
                  >
                    {resource?.archived ? '已归档' : resource?.runnable ? '可用' : '待补'}
                  </StatusBadge>
                  {resource?.missing.includes('body') ? <span className="config-warning">缺包</span> : null}
                  {canUpgrade ? (
                    <button type="button" className="quiet-button" onClick={() => upgrade(ref)}>
                      <ArrowUpRight size={13} aria-hidden="true" />
                      升级到 R{candidate.revision}
                    </button>
                  ) : null}
                  {kind === 'mcp' && resource !== undefined && isManageable(resource, 'mcp', role.roleId) ? (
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
              return (
                <li key={refKey(ref)}>
                  <span>{detail?.summary?.name ?? ref.resourceId}</span>
                  <span>R{ref.revision}</span>
                  <span>
                    {detail?.summary
                      ? `${detail.summary.kind} · ${ownershipLabel(detail.summary, role.roleId)}${
                          detail.summary.archived ? ' · 已归档' : ''
                        }${detail.summary.missing.includes('body') ? ' · 缺包' : ''}`
                      : detail?.error ?? '读取中…'}
                  </span>
                </li>
              );
            })}
          </ul>
          <p className="config-muted-block">这些引用不在本区编辑，保存时会原样保留。</p>
        </div>
      ) : null}

      <div className="config-actions">
        <span className="config-char-count" role="status">
          {dirty ? '有未保存资源绑定' : '没有未保存资源绑定'}
        </span>
        <button type="button" className="quiet-button" onClick={reset} disabled={!dirty || busy || conflicts.length > 0}>
          还原未保存修改
        </button>
        <button type="button" className="primary-button" onClick={() => void save()} disabled={!dirty || busy || conflicts.length > 0}>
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
            <button type="button" className="primary-button" onClick={() => setMcpEditor({})}>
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

      <PreparationStatusCard role={role} />

      {mcpEditor !== null ? (
        <McpDefinitionEditor
          role={role}
          {...(mcpEditor.resource === undefined ? {} : { resource: mcpEditor.resource })}
          credentials={credentials}
          onClose={() => setMcpEditor(null)}
          onSaved={() => {
            setMcpEditor(null);
            setNotice('MCP 定义已保存；角色绑定未改变。');
            onReloadResources?.();
          }}
        />
      ) : null}
    </section>
  );
}
