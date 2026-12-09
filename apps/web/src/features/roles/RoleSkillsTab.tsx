import { useEffect, useMemo, useState } from 'react';
import { BookOpen, Download, FileText, Plus, Search, Upload } from 'lucide-react';

import type {
  ResourceRef,
  ResourceSummary,
  RoleSummary,
  RuntimeInstallation,
  SkillPackageRead
} from '../chat/types.js';
import { chatApi } from '../../shared/api/client.js';
import { Dialog } from '../../shared/ui/Dialog.js';
import { ErrorNotice, StatusBadge } from '../config/layout.js';
import { isManageable } from './resources/resourceRefs.js';
import { HostSkillsImportDialog } from './HostSkillsImportDialog.js';
import { SkillCreateDialog } from '../skills/SkillCreateDialog.js';

interface RoleSkillsTabProps {
  readonly role: RoleSummary;
  readonly runtime?: RuntimeInstallation;
  readonly resources: readonly ResourceSummary[];
  readonly roles?: readonly RoleSummary[];
  readonly resourcesError: string | null;
  readonly onReloadResources?: () => void;
  readonly onRoleChanged: (role: RoleSummary) => void;
  readonly onOpenSkillsPage?: () => void;
  readonly onRolesChanged?: () => void;
  readonly setResourceEnabled: (ref: ResourceRef, enabled: boolean) => void;
}

function skillFormats(resource: ResourceSummary): number {
  const manifest = resource.package;
  if (manifest !== undefined && 'files' in manifest) return manifest.files.length;
  return 0;
}

export function RoleSkillsTab({
  role,
  runtime,
  resources,
  roles = [],
  resourcesError,
  onReloadResources,
  onRoleChanged,
  onOpenSkillsPage: _onOpenSkillsPage,
  onRolesChanged,
  setResourceEnabled
}: RoleSkillsTabProps) {
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<'all' | 'enabled'>('all');
  const [importOpen, setImportOpen] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [mountWarning, setMountWarning] = useState<string | null>(null);
  const [previewResource, setPreviewResource] = useState<ResourceSummary | null>(null);

  const resourcesCap = runtime?.capabilities.resources;
  const appendRefused = resourcesCap?.constraints?.appendSystemPromptRefused === true;
  const inlineFallback =
    resourcesCap?.status === 'supported' &&
    !appendRefused &&
    resourcesCap.constraints?.mcpServerCredentialsRefused === true;
  const unavailableReason =
    resourcesCap?.status !== 'supported'
      ? `${runtime?.kind ?? '当前'} 适配器未实现托管技能投递；仍可查看说明并切换运行环境后再挂载。`
      : appendRefused
        ? '当前运行环境不允许追加系统提示词，无法按需加载技能规范。可切换至 OpenCode / Codex / Claude Code / Pi。'
        : undefined;

  const query = search.trim().toLowerCase();
  const allSkills = useMemo(
    () =>
      resources
        .filter(
          (resource) =>
            isManageable(resource, 'skill', role.roleId) &&
            resource.configuration?.workbenchPreset !== 'memory-connection-v1'
        )
        .sort((left, right) => {
          const leftBound = role.resources.some((ref) => ref.resourceId === left.resourceId);
          const rightBound = role.resources.some((ref) => ref.resourceId === right.resourceId);
          if (leftBound !== rightBound) return leftBound ? -1 : 1;
          return left.name.localeCompare(right.name);
        }),
    [resources, role.resources, role.roleId]
  );
  const enabledCount = useMemo(
    () =>
      allSkills.filter((resource) =>
        role.resources.some((ref) => ref.resourceId === resource.resourceId)
      ).length,
    [allSkills, role.resources]
  );
  const visible = useMemo(() => {
    const scoped =
      filter === 'enabled'
        ? allSkills.filter((resource) =>
            role.resources.some((ref) => ref.resourceId === resource.resourceId)
          )
        : allSkills;
    if (query === '') return scoped;
    return scoped.filter((resource) =>
      `${resource.name} ${resource.description}`.toLowerCase().includes(query)
    );
  }, [allSkills, filter, query, role.resources]);

  const boundByResource = new Map<string, ResourceRef>();
  for (const ref of role.resources) boundByResource.set(ref.resourceId, ref);

  return (
    <div className="role-tab role-skills">
      {unavailableReason ? (
        <div className="config-notice config-notice--attention" role="status">
          <span>{unavailableReason}</span>
        </div>
      ) : inlineFallback ? (
        <div className="config-notice" role="status">
          <span>当前运行环境将自动以内联指令方式加载技能规范，挂载开关仍可正常使用。</span>
        </div>
      ) : null}

      {mountWarning !== null ? (
        <div className="config-notice config-notice--attention" role="alert">
          <span>{mountWarning}</span>
          <button type="button" className="quiet-button" onClick={() => setMountWarning(null)}>
            关闭
          </button>
        </div>
      ) : null}

      <div className="role-tab__toolbar">
        <div className="segmented role-skills__filter" role="group" aria-label="技能筛选">
          <button
            type="button"
            aria-pressed={filter === 'all'}
            onClick={() => setFilter('all')}
          >
            全部 <span className="tabular-nums">{allSkills.length}</span>
          </button>
          <button
            type="button"
            aria-pressed={filter === 'enabled'}
            onClick={() => setFilter('enabled')}
          >
            已启用 <span className="tabular-nums">{enabledCount}</span>
          </button>
        </div>
        <label className="config-search">
          <Search size={14} aria-hidden="true" />
          <input
            type="search"
            aria-label="搜索技能"
            placeholder="搜索技能名称或说明…"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </label>
        <button
          type="button"
          className="secondary-button"
          onClick={() => setImportOpen(true)}
        >
          <Upload size={14} aria-hidden="true" />
          从本机导入技能
        </button>
        <button
          type="button"
          className="quiet-button"
          onClick={() => setCreateOpen(true)}
        >
          <Plus size={14} aria-hidden="true" />
          新建技能
        </button>
      </div>

      {resourcesError ? (
        <ErrorNotice
          message={`资源元数据不可用：${resourcesError}`}
          {...(onReloadResources === undefined ? {} : { onRetry: onReloadResources })}
        />
      ) : null}

      {visible.length === 0 ? (
        <div className="role-tab__empty" role="status">
          <BookOpen size={22} strokeWidth={1.4} aria-hidden="true" />
          <strong>{query === '' ? '还没有可用的技能' : '没有匹配的技能'}</strong>
          <p>
            {query === ''
              ? '从本机导入已有技能，或直接在这里新建一个。'
              : `没有技能匹配 “${search.trim()}”。`}
          </p>
          {query === '' ? (
            <div className="role-tab__empty-actions">
              <button type="button" className="primary-button" onClick={() => setCreateOpen(true)}>
                <Plus size={14} aria-hidden="true" />
                创建第一个技能
              </button>
              <button type="button" className="quiet-button" onClick={() => setImportOpen(true)}>
                <Upload size={14} aria-hidden="true" />
                从本机导入技能
              </button>
            </div>
          ) : null}
        </div>
      ) : (
        <ul className="skill-switch-list">
          {visible.map((resource) => {
            const bound = boundByResource.get(resource.resourceId);
            const enabled = bound !== undefined;
            return (
              <li key={resource.resourceId} className="skill-switch-row">
                <button
                  type="button"
                  className="skill-switch-row__name"
                  onClick={() => setPreviewResource(resource)}
                  title={`查看 ${resource.name} 的 SKILL.md`}
                >
                  <span className="skill-switch-row__icon" aria-hidden="true">
                    <BookOpen size={15} />
                  </span>
                  <span className="skill-switch-row__body">
                    <span className="skill-switch-row__title">
                      <strong>{resource.name}</strong>
                      {resource.missing.includes('body') ? (
                        <StatusBadge tone="attention">待补充内容</StatusBadge>
                      ) : null}
                    </span>
                    <span className="skill-switch-row__desc">
                      {resource.description || '没有提供技能说明。'}
                    </span>
                    <span className="skill-switch-row__meta">
                      <FileText size={12} aria-hidden="true" />
                      {skillFormats(resource)} 个文件
                      {resource.ownership?.kind === 'role' ? (
                        <span>· 角色专属</span>
                      ) : null}
                    </span>
                  </span>
                </button>
                <button
                  type="button"
                  role="switch"
                  aria-checked={enabled}
                  aria-label={`${enabled ? '卸载' : '挂载'}技能 ${resource.name}`}
                  className={`switch${enabled ? ' is-on' : ''}`}
                  disabled={unavailableReason !== undefined}
                  onClick={() =>
                    setResourceEnabled(
                      { resourceId: resource.resourceId, revision: resource.revision },
                      !enabled
                    )
                  }
                >
                  <span className="switch__thumb" aria-hidden="true" />
                </button>
              </li>
            );
          })}
        </ul>
      )}

      <p className="config-footnote">
        <Download size={13} aria-hidden="true" />
        开关立即保存并指向该技能的最新修订；不需要再点底部保存。
      </p>

      {createOpen ? (
        <SkillCreateDialog
          roles={roles}
          defaultMountRoleIds={[role.roleId]}
          onRolesChanged={onRolesChanged}
          onClose={() => setCreateOpen(false)}
          onCreated={(_skill, warning) => {
            setCreateOpen(false);
            onReloadResources?.();
            onRolesChanged?.();
            void chatApi.getRole(role.roleId).then(onRoleChanged).catch(() => undefined);
            if (warning !== null && warning !== undefined) setMountWarning(warning);
          }}
        />
      ) : null}

      {importOpen ? (
        <HostSkillsImportDialog
          roleId={role.roleId}
          onClose={() => setImportOpen(false)}
          onImported={(result) => {
            setImportOpen(false);
            if (result.role !== undefined) onRoleChanged(result.role);
            onReloadResources?.();
          }}
        />
      ) : null}

      {previewResource !== null ? (
        <SkillMarkdownDialog
          role={role}
          resource={previewResource}
          onClose={() => setPreviewResource(null)}
          onSaved={() => {
            setPreviewResource(null);
            onReloadResources?.();
          }}
        />
      ) : null}
    </div>
  );
}

function SkillMarkdownDialog({
  role,
  resource,
  onClose,
  onSaved
}: {
  readonly role: RoleSummary;
  readonly resource: ResourceSummary;
  readonly onClose: () => void;
  readonly onSaved: () => void;
}) {
  const [read, setRead] = useState<SkillPackageRead | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [content, setContent] = useState('');
  const [busy, setBusy] = useState(false);

  const roleIdForRead =
    resource.ownership?.kind === 'role' ? resource.ownership.roleId : undefined;

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    void chatApi
      .getSkillPackage(resource.resourceId, resource.revision, roleIdForRead)
      .then((packageRead) => {
        if (!active) return;
        setRead(packageRead);
        const root = packageRead.files.find((file) => file.path === 'SKILL.md');
        setContent(root?.content ?? '');
      })
      .catch((readError) => {
        if (!active) return;
        setError(readError instanceof Error ? readError.message : String(readError));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [resource.resourceId, resource.revision, roleIdForRead]);

  const save = async () => {
    if (busy || read === null) return;
    setBusy(true);
    setError(null);
    try {
      const files = read.files.map((file) =>
        file.path === 'SKILL.md' ? { ...file, content } : file
      );
      await chatApi.saveSkillPackage(resource.resourceId, resource.revision, {
        ...(roleIdForRead === undefined ? {} : { roleId: roleIdForRead }),
        package: { format: 'sidera-skill-v1', files }
      });
      onSaved();
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : String(saveError));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      title={resource.name}
      description={`${role.name} 使用的技能规范。保存会新增技能修订，已挂载的智能体可重新打开开关绑定最新修订。`}
      onClose={busy ? () => undefined : onClose}
      busy={busy}
      className="skill-markdown-dialog"
      footer={
        <>
          <button type="button" className="quiet-button" onClick={onClose} disabled={busy}>
            关闭
          </button>
          <button
            type="button"
            className="primary-button"
            onClick={() => void save()}
            disabled={busy || read === null}
          >
            {busy ? '正在保存…' : '保存 SKILL.md'}
          </button>
        </>
      }
    >
      {loading ? (
        <p className="config-loading" role="status">正在读取技能包…</p>
      ) : error ? (
        <ErrorNotice message={error} />
      ) : (
        <>
          <div className="skill-markdown-dialog__files">
            {read?.files.map((file) => (
              <span
                key={file.path}
                className={`skill-markdown-dialog__file${file.path === 'SKILL.md' ? ' is-active' : ''}`}
              >
                {file.path}
              </span>
            ))}
          </div>
          <label className="field">
            <span>SKILL.md</span>
            <textarea
              value={content}
              spellCheck={false}
              rows={18}
              onChange={(event) => setContent(event.target.value)}
              aria-label="SKILL.md 内容"
            />
          </label>
        </>
      )}
    </Dialog>
  );
}
