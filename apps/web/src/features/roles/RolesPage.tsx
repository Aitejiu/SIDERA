import { useEffect, useMemo, useState } from 'react';
import {
  Archive,
  Bot,
  Plus,
  RefreshCw,
  Search,
  SlidersHorizontal
} from 'lucide-react';

import type {
  ChatSummary,
  ResolvedExecutionAssignment,
  RoleSummary,
  RuntimeConfigSummary
} from '../chat/types.js';
import { chatApi } from '../../shared/api/client.js';
import { Dialog } from '../../shared/ui/Dialog.js';
import { RowMenu } from '../config/RowMenu.js';
import { missingLabel, modelLabel } from '../config/format.js';
import {
  EmptyState,
  ErrorNotice,
  LoadingState,
  PageHeader,
  StatusBadge,
  type StatusTone
} from '../config/layout.js';

interface RolesPageProps {
  readonly roles: readonly RoleSummary[];
  readonly configs: readonly RuntimeConfigSummary[];
  readonly chats: readonly ChatSummary[];
  readonly chatsLoading?: boolean;
  readonly chatsError?: string | null;
  readonly loading: boolean;
  readonly error: string | null;
  readonly onRetry: () => void;
  readonly onOpenRole: (roleId: string) => void;
  readonly onRolesChanged: () => void;
}

type Resolution = { readonly value?: ResolvedExecutionAssignment; readonly error?: string };

function readiness(role: RoleSummary): { label: string; tone: StatusTone } {
  if (role.archived) return { label: '已归档', tone: 'neutral' };
  if (role.runnable) return { label: '配置完整', tone: 'complete' };
  return { label: '待补配置', tone: 'attention' };
}

export function RolesPage({
  roles,
  configs,
  chats,
  chatsLoading = false,
  chatsError = null,
  loading,
  error,
  onRetry,
  onOpenRole,
  onRolesChanged
}: RolesPageProps) {
  const [search, setSearch] = useState('');
  const [scope, setScope] = useState<'current' | 'archived'>('current');
  const [resolutions, setResolutions] = useState<ReadonlyMap<string, Resolution>>(new Map());
  const [createOpen, setCreateOpen] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const current = useMemo(() => roles.filter((role) => !role.archived), [roles]);
  const archived = useMemo(() => roles.filter((role) => role.archived), [roles]);
  const scoped = scope === 'archived' ? archived : current;
  const query = search.trim().toLocaleLowerCase();
  const visible = useMemo(
    () =>
      query === ''
        ? scoped
        : scoped.filter((role) =>
            [role.name, role.description].some((value) =>
              value.toLocaleLowerCase().includes(query)
            )
          ),
    [query, scoped]
  );
  const narrowed = query !== '';
  const latestChats = useMemo(() => {
    const map = new Map<string, ChatSummary>();
    for (const chat of chats) {
      const current = map.get(chat.roleId);
      if (current === undefined || chat.updatedAt > current.updatedAt) map.set(chat.roleId, chat);
    }
    return map;
  }, [chats]);

  useEffect(() => {
    const active = visible.filter((role) => !role.archived);
    if (active.length === 0) return;
    let cancelled = false;
    setResolutions((previous) => {
      const next = new Map(previous);
      for (const role of active) next.delete(role.roleId);
      return next;
    });
    void Promise.all(
      active.map(async (role) => {
        try {
          const value = await chatApi.resolveRole(role.roleId, role.revision);
          return [role.roleId, { value }] as const;
        } catch (resolutionError) {
          return [
            role.roleId,
            { error: resolutionError instanceof Error ? resolutionError.message : String(resolutionError) }
          ] as const;
        }
      })
    ).then((entries) => {
      if (cancelled) return;
      setResolutions((previous) => {
        const next = new Map(previous);
        for (const [id, resolution] of entries) next.set(id, resolution);
        return next;
      });
    });
    return () => {
      cancelled = true;
    };
  }, [visible]);

  const configName = (id: string | undefined): string =>
    id === undefined
      ? '未关联'
      : configs.find((config) => config.runtimeConfigId === id)?.name || '运行配置未找到';

  const archive = async (role: RoleSummary) => {
    if (!window.confirm(`归档「${role.name || role.roleId}」？已有聊天和记录会保留，目录默认不再显示。`)) return;
    setBusyId(role.roleId);
    setActionError(null);
    try {
      await chatApi.archiveRole(role.roleId, role.revision);
      onRolesChanged();
    } catch (archiveError) {
      setActionError(archiveError instanceof Error ? archiveError.message : String(archiveError));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <section className="config-page roles-directory" aria-labelledby="roles-title">
      <PageHeader
        title="智能体"
        count={scoped.length}
        description="角色是复用配置；目录只显示本机已有的真实角色与配置状态。"
        actions={
          <>
            <button type="button" className="quiet-button" onClick={onRetry} disabled={loading}>
              <RefreshCw size={14} aria-hidden="true" />
              刷新目录
            </button>
            <button type="button" className="primary-button" onClick={() => setCreateOpen(true)}>
              <Plus size={14} aria-hidden="true" />
              新建角色
            </button>
          </>
        }
      />

      <div className="config-toolbar" role="search">
        <label className="config-search">
          <Search size={14} aria-hidden="true" />
          <input
            type="search"
            aria-label="搜索角色"
            placeholder="搜索角色名称或说明…"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </label>
        <div className="segmented" role="group" aria-label="角色范围">
          <button
            type="button"
            aria-pressed={scope === 'current'}
            onClick={() => setScope('current')}
          >
            当前 <span>{current.length}</span>
          </button>
          <button
            type="button"
            aria-pressed={scope === 'archived'}
            onClick={() => setScope('archived')}
          >
            已归档 <span>{archived.length}</span>
          </button>
        </div>
        {narrowed ? (
          <span className="config-result-count" role="status">
            匹配 {visible.length} / {scoped.length}
          </span>
        ) : null}
      </div>

      {actionError ? <ErrorNotice message={actionError} /> : null}
      {loading ? (
        <LoadingState label="正在读取角色目录…" />
      ) : error ? (
        <ErrorNotice message={error} onRetry={onRetry} />
      ) : visible.length === 0 ? (
        narrowed ? (
          <EmptyState
            title="没有匹配的角色"
            description={`没有角色匹配 “${search.trim()}”。可以清除搜索查看当前目录。`}
            action={
              <button type="button" className="quiet-button" onClick={() => setSearch('')}>
                清除搜索
              </button>
            }
          />
        ) : scope === 'archived' ? (
          <EmptyState title="还没有已归档角色" description="归档后的角色会出现在这里。" />
        ) : (
          <EmptyState
            title="还没有角色"
            description="先创建一个角色，再为它选择运行配置。创建不会启动模型。"
            action={
              <button type="button" className="primary-button" onClick={() => setCreateOpen(true)}>
                <Plus size={14} aria-hidden="true" />
                新建角色
              </button>
            }
          />
        )
      ) : (
        <div className="config-table-wrap">
          <table className="config-table roles-directory__table">
            <thead>
              <tr>
                <th scope="col">角色</th>
                <th scope="col">配置状态</th>
                <th scope="col">运行配置</th>
                <th scope="col">有效模型</th>
                <th scope="col">运行</th>
                <th scope="col">使用量</th>
                <th scope="col">最近聊天</th>
                <th scope="col"><span className="sr-only">操作</span></th>
              </tr>
            </thead>
            <tbody>
              {visible.map((role) => {
                const state = readiness(role);
                const resolution = resolutions.get(role.roleId);
                const model =
                  resolution?.value?.settings.model !== undefined
                    ? modelLabel(resolution.value.settings.model)
                    : role.model !== undefined
                      ? modelLabel(role.model)
                      : '未核验';
                return (
                  <tr
                    key={role.roleId}
                    className="config-row-clickable"
                    tabIndex={0}
                    aria-label={`打开 ${role.name || role.roleId}`}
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
                      onOpenRole(role.roleId);
                    }}
                    onKeyDown={(event) => {
                      if (event.target !== event.currentTarget) return;
                      if (event.key !== 'Enter' && event.key !== ' ') return;
                      event.preventDefault();
                      onOpenRole(role.roleId);
                    }}
                  >
                    <td>
                      <div className="config-identity">
                        <span className="config-avatar" aria-hidden="true">
                          {role.name.trim().charAt(0) || '?'}
                        </span>
                        <div>
                          <button
                            type="button"
                            className="config-link"
                            title={role.name || '未命名角色'}
                            onClick={() => onOpenRole(role.roleId)}
                          >
                            {role.name || '未命名角色'}
                          </button>
                          <span className="config-subline" title={role.description || '未提供角色说明'}>
                            {role.description || '未提供角色说明'}
                          </span>
                        </div>
                      </div>
                    </td>
                    <td>
                      <StatusBadge tone={state.tone}>{state.label}</StatusBadge>
                      {role.missing.length > 0 ? (
                        <span className="config-subline">{role.missing.map(missingLabel).join('、')}</span>
                      ) : null}
                    </td>
                    <td>
                      <span className="config-truncate" title={configName(role.runtimeConfigId)}>
                        {configName(role.runtimeConfigId)}
                      </span>
                    </td>
                    <td>
                      <span className="config-truncate" title={model}>
                        {model}
                      </span>
                      {resolution?.value ? (
                        <span className="config-subline">
                          来源 {resolution.value.fieldSources.model ?? '未确认'}
                        </span>
                      ) : resolution?.error ? (
                        <span className="config-subline config-subline--warn">有效值未核验</span>
                      ) : null}
                    </td>
                    <td className="config-nowrap"><span className="config-muted">未提供</span></td>
                    <td className="config-nowrap"><span className="config-muted">未提供</span></td>
                    <td>
                      {latestChats.get(role.roleId) ? (
                        <span className="config-truncate" title={latestChats.get(role.roleId)?.title}>
                          {latestChats.get(role.roleId)?.title}
                        </span>
                      ) : chatsLoading ? (
                        <span className="config-muted">正在读取</span>
                      ) : chatsError ? (
                        <span className="config-muted">聊天未核验</span>
                      ) : (
                        <span className="config-muted">暂无聊天</span>
                      )}
                    </td>
                    <td className="config-row-actions">
                      <RowMenu
                        label={role.name || role.roleId}
                        items={[
                          {
                            label: '打开',
                            onSelect: () => onOpenRole(role.roleId)
                          },
                          ...(role.archived
                            ? []
                            : [
                                {
                                  label: '归档',
                                  icon: <Archive size={13} aria-hidden="true" />,
                                  danger: true,
                                  disabled: busyId === role.roleId,
                                  onSelect: () => void archive(role)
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

      <p className="config-footnote">
        <Bot size={13} aria-hidden="true" />
        角色目录不会探测版本、读取凭据或启动模型。有效模型来自公开 resolve，不代表真实认证或可用性。
        <SlidersHorizontal size={13} aria-hidden="true" />
      </p>

      {createOpen ? (
        <CreateRoleDialog
          onClose={() => setCreateOpen(false)}
          onCreated={(role) => {
            setCreateOpen(false);
            onRolesChanged();
            onOpenRole(role.roleId);
          }}
        />
      ) : null}
    </section>
  );
}

function CreateRoleDialog({
  onClose,
  onCreated
}: {
  readonly onClose: () => void;
  readonly onCreated: (role: RoleSummary) => void;
}) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const role = await chatApi.createRole({
        name: name.trim(),
        description: description.trim()
      });
      onCreated(role);
    } catch (createError) {
      setError(createError instanceof Error ? createError.message : String(createError));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      title="新建角色"
      description="先建立角色身份。保存后再补运行配置、模型和指令；这一步不会启动 Native 或模型。"
      onClose={onClose}
      busy={busy}
      footer={
        <>
          <button type="button" className="quiet-button" onClick={onClose} disabled={busy}>
            取消
          </button>
          <button type="button" className="primary-button" onClick={() => void submit()} disabled={busy || name.trim() === ''}>
            {busy ? '正在创建…' : '创建角色'}
          </button>
        </>
      }
    >
      <div className="config-form">
        <label className="field">
          <span>角色名称</span>
          <input value={name} onChange={(event) => setName(event.target.value)} maxLength={200} autoFocus />
        </label>
        <label className="field">
          <span>说明（可选）</span>
          <textarea
            value={description}
            onChange={(event) => setDescription(event.target.value)}
            rows={3}
            maxLength={4000}
          />
        </label>
        {error ? <p className="form-error" role="alert">{error}</p> : null}
      </div>
    </Dialog>
  );
}
