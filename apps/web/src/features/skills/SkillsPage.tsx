import { useMemo, useState } from 'react';
import { Boxes, Download, Plus, RefreshCw, Search } from 'lucide-react';

import type {
  ResourceSummary,
  RoleSummary,
  SkillPackageManifest
} from '../chat/types.js';
import { chatApi } from '../../shared/api/client.js';
import { RowMenu } from '../config/RowMenu.js';
import {
  EmptyState,
  ErrorNotice,
  LoadingState,
  PageHeader,
  StatusBadge,
  type StatusTone
} from '../config/layout.js';
import { SkillCreateDialog } from './SkillCreateDialog.js';
import { HostSkillsImportDialog } from '../roles/HostSkillsImportDialog.js';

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

function skillStatus(skill: ResourceSummary): { readonly label: string; readonly tone: StatusTone } {
  if (skill.archived) return { label: '已归档', tone: 'neutral' };
  if (skill.missing.includes('body')) return { label: '缺包', tone: 'blocked' };
  if (skill.runnable) return { label: '完整', tone: 'complete' };
  return { label: '待补', tone: 'attention' };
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
  const [search, setSearch] = useState('');
  const [scope, setScope] = useState<'current' | 'archived'>('current');
  const [createOpen, setCreateOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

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

  const ownershipLabel = (skill: ResourceSummary): string => {
    const ownership = skill.ownership;
    if (ownership?.kind === 'role') {
      const role = roles.find((item) => item.roleId === ownership.roleId);
      return role === undefined
        ? `角色 ${ownership.roleId.slice(0, 8)}…（记录缺失）`
        : `角色 · ${role.name || '未命名角色'}`;
    }
    return '共享库';
  };

  const archive = async (skill: ResourceSummary) => {
    if (!window.confirm(`归档「${skill.name || '未命名 Skill'}」？历史修订和包会保留。`)) return;
    setBusyId(skill.resourceId);
    setActionError(null);
    try {
      await chatApi.archiveResource(skill.resourceId, skill.revision);
      onChanged();
    } catch (archiveError) {
      setActionError(archiveError instanceof Error ? archiveError.message : String(archiveError));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <section className="config-page skills-directory" aria-labelledby="skills-title">
      <PageHeader
        title="技能库"
        count={scoped.length}
        description="管理可挂载给智能体的本地技能包（含 SKILL.md、参考资料与脚本），支持直接新建或从目录导入。"
        actions={
          <>
            <button type="button" className="quiet-button" onClick={onRetry} disabled={loading}>
              <RefreshCw size={14} aria-hidden="true" />
              刷新目录
            </button>
            <button type="button" className="secondary-button" onClick={() => setImportOpen(true)}>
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
        <div className="segmented" role="group" aria-label="Skill 范围">
          <button type="button" aria-pressed={scope === 'current'} onClick={() => setScope('current')}>
            当前 <span>{current.length}</span>
          </button>
          <button type="button" aria-pressed={scope === 'archived'} onClick={() => setScope('archived')}>
            已归档 <span>{archived.length}</span>
          </button>
        </div>
        {query !== '' ? (
          <span className="config-result-count" role="status">
            匹配 {visible.length} / {scoped.length}
          </span>
        ) : null}
      </div>

      {actionError ? <ErrorNotice message={actionError} /> : null}
      {loading ? (
        <LoadingState label="正在读取 Skill 目录…" />
      ) : error ? (
        <ErrorNotice message={error} onRetry={onRetry} />
      ) : visible.length === 0 ? (
        query !== '' ? (
          <EmptyState
            title="没有匹配的 Skill"
            description={`没有 Skill 匹配 “${search.trim()}”。可以清除搜索查看当前目录。`}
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
            description="使用上方的「新建技能」手工创建 SKILL.md 草稿，或从本机目录导入完整文件包。保存不会执行脚本。"
          />
        )
      ) : (
        <div className="config-table-wrap">
          <table className="config-table skills-table">
            <thead>
              <tr>
                <th scope="col">Skill</th>
                <th scope="col">归属</th>
                <th scope="col">状态</th>
                <th scope="col">文件</th>
                <th scope="col">修订</th>
                <th scope="col">最近更新</th>
                <th scope="col"><span className="sr-only">操作</span></th>
              </tr>
            </thead>
            <tbody>
              {visible.map((skill) => {
                const status = skillStatus(skill);
                return (
                  <tr
                    key={skill.resourceId}
                    className="config-row-clickable"
                    tabIndex={0}
                    aria-label={`打开 ${skill.name || skill.resourceId}`}
                    onClick={(event) => {
                      if (
                        event.button !== 0 ||
                        event.metaKey ||
                        event.ctrlKey ||
                        event.shiftKey ||
                        event.altKey ||
                        window.getSelection()?.toString() ||
                        (event.target instanceof Element &&
                          event.target.closest('button, a, input, select, textarea, [role="menu"]'))
                      ) {
                        return;
                      }
                      onOpenSkill(skill.resourceId);
                    }}
                    onKeyDown={(event) => {
                      if (event.target !== event.currentTarget) return;
                      if (event.key !== 'Enter' && event.key !== ' ') return;
                      event.preventDefault();
                      onOpenSkill(skill.resourceId);
                    }}
                  >
                    <td>
                      <div className="config-identity">
                        <span className="config-avatar config-avatar--square" aria-hidden="true">
                          <Boxes size={15} />
                        </span>
                        <div>
                          <button
                            type="button"
                            className="config-link"
                            title={skill.name || '未命名 Skill'}
                            onClick={() => onOpenSkill(skill.resourceId)}
                          >
                            {skill.name || '未命名 Skill'}
                          </button>
                          <span className="config-subline" title={skill.description || '未提供说明'}>
                            {skill.description || '未提供说明'}
                          </span>
                        </div>
                      </div>
                    </td>
                    <td className="config-nowrap">{ownershipLabel(skill)}</td>
                    <td>
                      <StatusBadge tone={status.tone}>{status.label}</StatusBadge>
                    </td>
                    <td>{isSkillPackage(skill.package) ? skill.package.files.length : '—'}</td>
                    <td>{skill.revision}</td>
                    <td><time dateTime={skill.updatedAt}>{new Date(skill.updatedAt).toLocaleDateString()}</time></td>
                    <td>
                      <RowMenu
                        label={skill.name || '未命名 Skill'}
                        items={[
                          { label: '打开', onSelect: () => onOpenSkill(skill.resourceId) },
                          ...(skill.archived
                            ? []
                            : [
                                {
                                  label: busyId === skill.resourceId ? '正在归档…' : '归档',
                                  danger: true,
                                  disabled: busyId !== null,
                                  onSelect: () => void archive(skill)
                                }
                              ])
                        ]}
                      />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {importOpen ? (
        <HostSkillsImportDialog
          onClose={() => setImportOpen(false)}
          onImported={() => {
            setImportOpen(false);
            onChanged();
          }}
        />
      ) : null}

      {createOpen ? (
        <SkillCreateDialog
          roles={roles}
          onClose={() => setCreateOpen(false)}
          onCreated={(skill) => {
            setCreateOpen(false);
            onChanged();
            onOpenSkill(skill.resourceId);
          }}
        />
      ) : null}
    </section>
  );
}
