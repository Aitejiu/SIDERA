import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  Boxes,
  Download,
  FileText,
  Plus,
  RefreshCw,
  Search,
  UserPlus
} from 'lucide-react';

import type {
  DiscoveredHostSkill,
  ResourceSummary,
  RoleSummary,
  SkillPackageManifest
} from '../chat/types.js';
import { chatApi } from '../../shared/api/client.js';
import {
  StudioContextMenu,
  useContextMenuTrigger,
  type StudioContextMenuAnchor,
  type StudioContextMenuItem
} from '../../shared/ui/StudioContextMenu.js';
import {
  EmptyState,
  ErrorNotice,
  LoadingState,
  PageHeader,
  StatusBadge
} from '../config/layout.js';
import { SkillCreateDialog } from './SkillCreateDialog.js';
import { HostSkillsImportDialog } from '../roles/HostSkillsImportDialog.js';
import {
  AssignResourceToAgentsDialog,
  mountedRolesPhrase,
  rolesMountedOnResources,
  unmountResourcesFromRoles
} from '../roles/AssignResourceToAgentsDialog.js';
import { UsedByAgentsPill } from '../roles/UsedByAgentsPill.js';
import { formatBytes, formatSkillSourceLabel } from './packageFiles.js';

interface SkillsPageProps {
  readonly resources: readonly ResourceSummary[];
  readonly roles: readonly RoleSummary[];
  readonly loading: boolean;
  readonly error: string | null;
  readonly onRetry: () => void;
  readonly onOpenSkill: (resourceId: string) => void;
  readonly onChanged: () => void;
}

function isSkillPackage(value: ResourceSummary['package']): value is SkillPackageManifest {
  return value !== undefined && 'packageHash' in value;
}

function skillSources(skill: ResourceSummary): readonly string[] {
  const raw = skill.configuration.sources;
  if (!Array.isArray(raw)) return [];
  return [
    ...new Set(
      raw
        .filter((item): item is string => typeof item === 'string')
        .map(formatSkillSourceLabel)
    )
  ];
}

function fileSummary(skill: ResourceSummary): string {
  if (!isSkillPackage(skill.package)) return '文件包待补充';
  return `${skill.package.files.length} 个文件 · ${formatBytes(skill.package.totalBytes)}`;
}

function clickableTarget(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    target.closest('button, a, input, select, textarea, label, [role="menu"]') !== null
  );
}

function readSkillsUrlState(): { readonly search: string; readonly scope: 'current' | 'archived' } {
  if (!isSkillsPathname(window.location.pathname)) {
    return { search: '', scope: 'current' };
  }
  const params = new URLSearchParams(window.location.search);
  return {
    search: params.get('q') ?? '',
    scope: params.get('scope') === 'archived' ? 'archived' : 'current'
  };
}

function isSkillsPathname(pathname: string): boolean {
  return pathname === '/skills' || pathname === '/skills/';
}

function skillsUrlFor(scope: 'current' | 'archived', search: string): string {
  const params = new URLSearchParams(window.location.search);
  if (scope === 'archived') params.set('scope', 'archived');
  else params.delete('scope');
  if (search.trim() === '') params.delete('q');
  else params.set('q', search);
  const query = params.toString();
  return query === '' ? '/skills' : `/skills?${query}`;
}

export function SkillsPage({
  resources,
  roles,
  loading,
  error,
  onRetry,
  onOpenSkill,
  onChanged
}: SkillsPageProps) {
  const [search, setSearch] = useState(() => readSkillsUrlState().search);
  const [scope, setScope] = useState<'current' | 'archived'>(() => readSkillsUrlState().scope);
  const [createOpen, setCreateOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [mountWarning, setMountWarning] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [batchBusy, setBatchBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [assignTargets, setAssignTargets] = useState<readonly ResourceSummary[] | null>(null);
  const [hostUpdates, setHostUpdates] = useState<ReadonlyMap<string, string>>(new Map());
  const [syncingHostId, setSyncingHostId] = useState<string | null>(null);
  const [skillMenu, setSkillMenu] = useState<{
    readonly skill: ResourceSummary;
    readonly anchor: StudioContextMenuAnchor;
  } | null>(null);
  const openSkillMenu = useCallback(
    (skill: ResourceSummary, anchor: StudioContextMenuAnchor) => {
      setSkillMenu({ skill, anchor });
    },
    []
  );
  const bindSkillMenu = useContextMenuTrigger(openSkillMenu);

  const skills = useMemo(
    () => resources.filter((resource) => resource.kind === 'skill'),
    [resources]
  );
  const current = useMemo(() => skills.filter((skill) => !skill.archived), [skills]);
  const archived = useMemo(() => skills.filter((skill) => skill.archived), [skills]);
  const scoped = scope === 'archived' ? archived : current;
  const query = search.trim().toLocaleLowerCase();
  const visible = useMemo(
    () =>
      query === ''
        ? scoped
        : scoped.filter((skill) =>
            [skill.name, skill.description].some((value) =>
              value.toLocaleLowerCase().includes(query)
            )
          ),
    [query, scoped]
  );
  const selectedSkills = useMemo(
    () => scoped.filter((skill) => selected.has(skill.resourceId)),
    [scoped, selected]
  );
  const scopeRef = useRef(scope);
  scopeRef.current = scope;

  useEffect(() => {
    if (!isSkillsPathname(window.location.pathname)) return;
    const next = skillsUrlFor(scope, search);
    const current = `${window.location.pathname}${window.location.search}`;
    if (next !== current) {
      window.history.replaceState(window.history.state, '', next);
    }
  }, [scope, search]);

  useEffect(() => {
    const sync = () => {
      if (!isSkillsPathname(window.location.pathname)) return;
      const next = readSkillsUrlState();
      if (scopeRef.current !== next.scope) {
        setSelected(new Set());
        scopeRef.current = next.scope;
      }
      setScope(next.scope);
      setSearch(next.search);
    };
    window.addEventListener('popstate', sync);
    window.addEventListener('sidera:navigate', sync);
    return () => {
      window.removeEventListener('popstate', sync);
      window.removeEventListener('sidera:navigate', sync);
    };
  }, []);

  useEffect(() => {
    let active = true;
    void chatApi
      .listHostDiscoveredSkills()
      .then((rows: readonly DiscoveredHostSkill[]) => {
        if (!active) return;
        const updates = new Map<string, string>();
        for (const row of rows) {
          if (
            row.existingResourceId !== undefined &&
            row.status === 'update_available' &&
            row.importable
          ) {
            updates.set(row.existingResourceId, row.key);
          }
        }
        setHostUpdates(updates);
      })
      .catch(() => {
        if (active) setHostUpdates(new Map());
      });
    return () => {
      active = false;
    };
  }, [resources]);

  const archive = async (skill: ResourceSummary) => {
    const mounted = rolesMountedOnResources([skill.resourceId], roles);
    const mountedNote =
      mounted.length > 0
        ? `该技能当前正被 ${mounted.length} 个智能体（${mountedRolesPhrase(mounted)}）挂载，归档后将自动从这些智能体解除挂载。`
        : '';
    if (!window.confirm(`归档「${skill.name || '未命名技能'}」？${mountedNote}历史修订和文件包会保留。`)) {
      return;
    }
    setBusyId(skill.resourceId);
    setActionError(null);
    setNotice(null);
    let unmountWarning: string | null = null;
    try {
      await chatApi.archiveResource(skill.resourceId, skill.revision);
    } catch (archiveError) {
      setActionError(archiveError instanceof Error ? archiveError.message : String(archiveError));
      setBusyId(null);
      return;
    }
    if (mounted.length > 0) {
      try {
        await unmountResourcesFromRoles([skill.resourceId], roles);
      } catch (unmountError) {
        unmountWarning =
          unmountError instanceof Error ? unmountError.message : String(unmountError);
      }
    }
    setSelected((currentSelection) => {
      const next = new Set(currentSelection);
      next.delete(skill.resourceId);
      return next;
    });
    onChanged();
    if (unmountWarning !== null) {
      setActionError(`技能已归档，但自动解除智能体挂载失败：${unmountWarning}`);
    }
    setBusyId(null);
  };

  const archiveSelected = async () => {
    if (batchBusy || selectedSkills.length === 0) return;
    const targetIds = selectedSkills.map((skill) => skill.resourceId);
    const mounted = rolesMountedOnResources(targetIds, roles);
    const mountedNote =
      mounted.length > 0
        ? `其中技能正被 ${mounted.length} 个智能体（${mountedRolesPhrase(mounted)}）挂载，归档后将自动从这些智能体解除挂载。`
        : '';
    if (
      !window.confirm(
        `归档选中的 ${selectedSkills.length} 个技能？${mountedNote}历史修订和文件包会保留。`
      )
    ) {
      return;
    }
    setBatchBusy(true);
    setActionError(null);
    setNotice(null);
    const failures: string[] = [];
    const archivedIds: string[] = [];
    let unmountFailure: string | null = null;
    for (const skill of selectedSkills) {
      try {
        await chatApi.archiveResource(skill.resourceId, skill.revision);
        archivedIds.push(skill.resourceId);
      } catch (archiveError) {
        failures.push(
          `${skill.name || skill.resourceId}：${
            archiveError instanceof Error ? archiveError.message : String(archiveError)
          }`
        );
      }
    }
    if (archivedIds.length > 0 && mounted.length > 0) {
      try {
        await unmountResourcesFromRoles(archivedIds, roles);
      } catch (unmountError) {
        unmountFailure =
          unmountError instanceof Error ? unmountError.message : String(unmountError);
      }
    }
    setBatchBusy(false);
    setSelected(new Set());
    if (failures.length > 0) {
      setActionError(
        `部分技能归档失败（${failures.length} 项）。${failures.join('；')}${
          unmountFailure === null ? '' : `；解除智能体挂载失败：${unmountFailure}`
        }`
      );
    } else if (unmountFailure !== null) {
      setActionError(`技能已归档，但解除智能体挂载未完全成功：${unmountFailure}`);
    } else {
      setNotice(`已归档 ${selectedSkills.length} 个技能。`);
    }
    onChanged();
  };

  const syncFromHost = async (skill: ResourceSummary) => {
    const key = hostUpdates.get(skill.resourceId);
    if (key === undefined || syncingHostId !== null) return;
    setSyncingHostId(skill.resourceId);
    setActionError(null);
    setNotice(null);
    try {
      await chatApi.importHostSkills({ keys: [key] });
      setNotice(`已从本机同步「${skill.name || '未命名技能'}」的最新内容。`);
      onChanged();
    } catch (syncError) {
      setActionError(syncError instanceof Error ? syncError.message : String(syncError));
    } finally {
      setSyncingHostId(null);
    }
  };

  const toggleSelected = (resourceId: string) => {
    setSelected((currentSelection) => {
      const next = new Set(currentSelection);
      if (next.has(resourceId)) next.delete(resourceId);
      else next.add(resourceId);
      return next;
    });
  };

  return (
    <section className="config-page skills-directory" aria-labelledby="skills-title">
      <PageHeader
        title="技能库"
        count={current.length}
        description="把可复用的技能文件包挂载给智能体；编辑与导入只写入本地资源，不会执行脚本。"
        actions={
          <>
            <button type="button" className="quiet-button" onClick={onRetry} disabled={loading}>
              <RefreshCw size={14} aria-hidden="true" />
              刷新
            </button>
            <button
              type="button"
              className="secondary-button"
              onClick={() => setImportOpen(true)}
            >
              <Download size={14} aria-hidden="true" />
              从本机导入技能
            </button>
            <button type="button" className="primary-button" onClick={() => setCreateOpen(true)}>
              <Plus size={14} aria-hidden="true" />
              新建技能
            </button>
          </>
        }
      />

      {mountWarning !== null ? (
        <div className="config-notice config-notice--attention" role="alert">
          <span>{mountWarning}</span>
          <button type="button" className="quiet-button" onClick={() => setMountWarning(null)}>
            关闭
          </button>
        </div>
      ) : null}

      <div className="config-toolbar skills-toolbar" role="search">
        <label className="config-search">
          <Search size={14} aria-hidden="true" />
          <input
            type="search"
            aria-label="搜索技能"
            placeholder="搜索技能名称或说明…"
            value={search}
            autoComplete="off"
            onChange={(event) => setSearch(event.target.value)}
          />
        </label>
        <div className="segmented" role="tablist" aria-label="技能范围">
          <button
            type="button"
            role="tab"
            aria-selected={scope === 'current'}
            onClick={() => {
              setScope('current');
              setSelected(new Set());
            }}
          >
            当前 <span>{current.length}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={scope === 'archived'}
            onClick={() => {
              setScope('archived');
              setSelected(new Set());
            }}
          >
            已归档 <span>{archived.length}</span>
          </button>
        </div>
        {query !== '' ? (
          <span className="config-result-count" role="status">
            匹配 {visible.length} / {scoped.length}
          </span>
        ) : null}
      </div>

      {notice !== null ? (
        <p className="config-success" role="status">
          {notice}
        </p>
      ) : null}
      {actionError !== null ? <ErrorNotice message={actionError} /> : null}

      {selectedSkills.length > 0 ? (
        <div className="skills-batch-bar" role="status">
          <span>已选 {selectedSkills.length} 项</span>
          {scope === 'current' ? (
            <button
              type="button"
              className="quiet-button"
              onClick={() => setAssignTargets(selectedSkills)}
              disabled={batchBusy}
            >
              <UserPlus size={13} aria-hidden="true" />
              批量分配给智能体
            </button>
          ) : null}
          {scope === 'current' ? (
            <button
              type="button"
              className="quiet-button"
              onClick={() => void archiveSelected()}
              disabled={batchBusy}
            >
              <Archive size={13} aria-hidden="true" />
              {batchBusy ? '正在归档…' : '批量归档'}
            </button>
          ) : null}
          <button
            type="button"
            className="quiet-button"
            onClick={() => setSelected(new Set())}
            disabled={batchBusy}
          >
            取消选择
          </button>
        </div>
      ) : null}

      {loading ? (
        <LoadingState label="正在读取技能目录…" />
      ) : error ? (
        <ErrorNotice message={error} onRetry={onRetry} />
      ) : visible.length === 0 ? (
        query !== '' ? (
          <EmptyState
            title="没有匹配的技能"
            description={`没有技能匹配 “${search.trim()}”。可以清除搜索查看当前目录。`}
            action={
              <button type="button" className="quiet-button" onClick={() => setSearch('')}>
                清除搜索
              </button>
            }
          />
        ) : scope === 'archived' ? (
          <EmptyState title="还没有已归档技能" description="归档后的技能会出现在这里。" />
        ) : (
          <EmptyState
            title="还没有技能"
            description="创建第一个技能，或从本机目录导入完整文件包。"
            action={
              <div className="config-page__actions">
                <button type="button" className="primary-button" onClick={() => setCreateOpen(true)}>
                  <Plus size={14} aria-hidden="true" />
                  创建第一个技能
                </button>
                <button type="button" className="quiet-button" onClick={() => setImportOpen(true)}>
                  <Download size={14} aria-hidden="true" />
                  导入第一个技能
                </button>
              </div>
            }
          />
        )
      ) : (
        <div className="skills-list" role="list" aria-label="技能列表">
          {visible.map((skill) => {
            const labels = skillSources(skill);
            const hostKey = hostUpdates.get(skill.resourceId);
            const menuHandlers = bindSkillMenu(skill);
            return (
              <div
                key={skill.resourceId}
                role="listitem"
                className="skills-list__row"
                tabIndex={0}
                aria-label={`打开 ${skill.name || '未命名技能'}`}
                onContextMenu={menuHandlers.onContextMenu}
                onTouchStart={menuHandlers.onTouchStart}
                onTouchMove={menuHandlers.onTouchMove}
                onTouchEnd={menuHandlers.onTouchEnd}
                onTouchCancel={menuHandlers.onTouchCancel}
                onClick={(event) => {
                  if (
                    event.button !== 0 ||
                    event.metaKey ||
                    event.ctrlKey ||
                    event.shiftKey ||
                    event.altKey ||
                    window.getSelection()?.toString() ||
                    clickableTarget(event.target)
                  ) {
                    return;
                  }
                  onOpenSkill(skill.resourceId);
                }}
                onKeyDown={(event) => {
                  menuHandlers.onKeyDown(event);
                  if (event.defaultPrevented) return;
                  if (event.target !== event.currentTarget) return;
                  if (event.key !== 'Enter' && event.key !== ' ') return;
                  event.preventDefault();
                  onOpenSkill(skill.resourceId);
                }}
              >
                <label
                  className="skills-list__check"
                  onClick={(event) => event.stopPropagation()}
                >
                  <input
                    type="checkbox"
                    aria-label={`选择 ${skill.name || '未命名技能'}`}
                    checked={selected.has(skill.resourceId)}
                    onChange={() => toggleSelected(skill.resourceId)}
                  />
                </label>
                <div className="skills-list__identity">
                  <span className="skills-list__icon" aria-hidden="true">
                    <Boxes size={15} />
                  </span>
                  <div className="skills-list__name-block">
                    <button
                      type="button"
                      className="config-link skills-list__name"
                      title={skill.name || '未命名技能'}
                      onClick={() => onOpenSkill(skill.resourceId)}
                    >
                      {skill.name || '未命名技能'}
                    </button>
                    <span className="skills-list__badges">
                      {labels.length > 0 ? (
                        labels.map((label) => (
                          <span key={label} className="skill-source-badge">
                            {label}
                          </span>
                        ))
                      ) : (
                        <span className="skill-source-badge">本地创建</span>
                      )}
                      {skill.missing.includes('body') ? (
                        <StatusBadge tone="attention">待补充内容</StatusBadge>
                      ) : null}
                      {skill.archived ? <StatusBadge tone="neutral">已归档</StatusBadge> : null}
                      {hostKey !== undefined && !skill.archived ? (
                        <button
                          type="button"
                          className="skill-host-sync"
                          disabled={syncingHostId !== null}
                          onClick={(event) => {
                            event.stopPropagation();
                            void syncFromHost(skill);
                          }}
                        >
                          <RefreshCw size={11} aria-hidden="true" />
                          {syncingHostId === skill.resourceId ? '正在同步…' : '可从本机同步'}
                        </button>
                      ) : null}
                    </span>
                  </div>
                </div>
                <p className="skills-list__desc" title={skill.description || '没有简介'}>
                  {skill.description || '没有简介'}
                </p>
                <span className="skills-list__files">{fileSummary(skill)}</span>
                <div className="skills-list__used" onClick={(event) => event.stopPropagation()}>
                  <UsedByAgentsPill
                    resource={skill}
                    roles={roles}
                    {...(skill.archived ? {} : { onAssign: () => setAssignTargets([skill]) })}
                  />
                </div>
              </div>
            );
          })}
        </div>
      )}

      {importOpen ? (
        <HostSkillsImportDialog
          onClose={() => setImportOpen(false)}
          onImported={(result) => {
            setImportOpen(false);
            if (result.counts !== undefined) {
              setNotice(
                `已完成：新增 ${result.counts.created} · 更新 ${result.counts.updated} · ${
                  result.counts.upToDate > 0
                    ? `已最新/同名合并 ${result.counts.upToDate}`
                    : `已最新 ${result.counts.upToDate}`
                }`
              );
            } else {
              setNotice(`已导入 ${result.imported.length} 个技能。`);
            }
            onChanged();
          }}
        />
      ) : null}

      {createOpen ? (
        <SkillCreateDialog
          roles={roles}
          onClose={() => setCreateOpen(false)}
          onCreated={(skill, warning) => {
            setCreateOpen(false);
            onChanged();
            if (warning !== null && warning !== undefined) {
              setMountWarning(warning);
            } else {
              onOpenSkill(skill.resourceId);
            }
          }}
        />
      ) : null}

      {assignTargets !== null ? (
        <AssignResourceToAgentsDialog
          resources={assignTargets}
          roles={roles}
          onClose={() => setAssignTargets(null)}
          onAssigned={() => {
            onChanged();
          }}
        />
      ) : null}

      <StudioContextMenu
        open={skillMenu !== null}
        anchor={skillMenu?.anchor ?? null}
        ariaLabel={
          skillMenu !== null ? `${skillMenu.skill.name || '未命名技能'} 的技能操作` : '技能操作'
        }
        items={
          skillMenu === null
            ? []
            : (() => {
                const skill = skillMenu.skill;
                const hostKey = hostUpdates.get(skill.resourceId);
                const items: StudioContextMenuItem[] = [];
                if (!skill.archived) {
                  items.push({
                    key: 'assign-skill',
                    label: '挂载到智能体…',
                    icon: <UserPlus size={13} aria-hidden="true" />,
                    onSelect: () => setAssignTargets([skill])
                  });
                }
                items.push({
                  key: 'open-skill',
                  label: '查看 / 编辑详情',
                  icon: <FileText size={13} aria-hidden="true" />,
                  onSelect: () => onOpenSkill(skill.resourceId)
                });
                if (hostKey !== undefined && !skill.archived) {
                  items.push({
                    key: 'sync-host-skill',
                    label: syncingHostId === skill.resourceId ? '正在同步…' : '从本机同步最新',
                    icon: <RefreshCw size={13} aria-hidden="true" />,
                    disabled: syncingHostId !== null,
                    onSelect: () => void syncFromHost(skill)
                  });
                }
                if (!skill.archived) {
                  items.push({
                    key: 'archive-skill',
                    label: busyId === skill.resourceId ? '正在归档…' : '归档',
                    icon: <Archive size={13} aria-hidden="true" />,
                    danger: true,
                    dividerBefore: true,
                    disabled: busyId !== null,
                    onSelect: () => void archive(skill)
                  });
                }
                return items;
              })()
        }
        onClose={() => setSkillMenu(null)}
      />
    </section>
  );
}
