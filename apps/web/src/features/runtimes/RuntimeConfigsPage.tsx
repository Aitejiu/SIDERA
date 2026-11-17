import { useMemo, useState } from 'react';
import { Plus, RefreshCw, Search, SlidersHorizontal } from 'lucide-react';

import type {
  CredentialSummary,
  RuntimeConfigSummary,
  RuntimeInstallation
} from '../chat/types.js';
import { chatApi } from '../../shared/api/client.js';
import { Dialog } from '../../shared/ui/Dialog.js';
import { missingLabel, modelLabel } from '../config/format.js';
import {
  EmptyState,
  ErrorNotice,
  LoadingState,
  PageHeader,
  StatusBadge
} from '../config/layout.js';
import { runtimeTitle } from './RuntimesPage.js';

interface RuntimeConfigsPageProps {
  readonly configs: readonly RuntimeConfigSummary[];
  readonly runtimes: readonly RuntimeInstallation[];
  readonly credentials: readonly CredentialSummary[];
  readonly credentialsLoading?: boolean;
  readonly credentialsError?: string | null;
  readonly onReloadCredentials?: () => void;
  readonly loading: boolean;
  readonly error: string | null;
  readonly onRetry: () => void;
  readonly onOpenConfig: (runtimeConfigId: string) => void;
  readonly onChanged: () => void;
}

export function RuntimeConfigsPage({
  configs,
  runtimes,
  credentials,
  credentialsLoading = false,
  credentialsError = null,
  onReloadCredentials,
  loading,
  error,
  onRetry,
  onOpenConfig,
  onChanged
}: RuntimeConfigsPageProps) {
  const [search, setSearch] = useState('');
  const [scope, setScope] = useState<'current' | 'archived'>('current');
  const [createOpen, setCreateOpen] = useState(false);

  const current = useMemo(() => configs.filter((config) => !config.archived), [configs]);
  const archived = useMemo(() => configs.filter((config) => config.archived), [configs]);
  const scoped = scope === 'archived' ? archived : current;
  const query = search.trim().toLocaleLowerCase();
  const visible = useMemo(
    () =>
      query === ''
        ? scoped
        : scoped.filter((config) =>
            [config.name, config.description].some((value) =>
              value.toLocaleLowerCase().includes(query)
            )
          ),
    [query, scoped]
  );

  const runtimeName = (runtimeId: string | undefined): string => {
    const runtime = runtimes.find((item) => item.runtimeId === runtimeId);
    return runtime ? runtimeTitle(runtime) : runtimeId === undefined ? '未关联' : 'Runtime 未找到';
  };

  const credentialSummary = (config: RuntimeConfigSummary): string => {
    if (config.credentialIds.length === 0) return '未引用';
    if (credentialsLoading) return `${config.credentialIds.length} 个（正在读取凭据）`;
    if (credentialsError) return `${config.credentialIds.length} 个（凭据未核验）`;
    const known = config.credentialIds
      .map((id) => credentials.find((credential) => credential.credentialId === id))
      .filter((credential): credential is CredentialSummary => credential !== undefined);
    const inactive = known.filter((credential) => credential.status !== 'active').length;
    const missing = config.credentialIds.length - known.length;
    const parts = [`${config.credentialIds.length} 个`];
    if (inactive > 0) parts.push(`${inactive} 个不可用`);
    if (missing > 0) parts.push(`${missing} 个记录缺失`);
    return parts.join(' · ');
  };

  return (
    <section className="config-page" aria-labelledby="runtime-configs-title">
      <PageHeader
        title="运行配置"
        count={scoped.length}
        description="运行配置组合 Runtime、凭据引用与模型/思考。允许保存不完整草稿。"
        actions={
          <>
            <button type="button" className="quiet-button" onClick={onRetry} disabled={loading}>
              <RefreshCw size={14} aria-hidden="true" />
              刷新列表
            </button>
            <button type="button" className="primary-button" onClick={() => setCreateOpen(true)}>
              <Plus size={14} aria-hidden="true" />
              新建运行配置
            </button>
          </>
        }
      />
      <div className="config-toolbar">
        <label className="config-search">
          <Search size={14} aria-hidden="true" />
          <input
            type="search"
            aria-label="搜索运行配置"
            placeholder="搜索运行配置名称或说明…"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </label>
        <div className="segmented" role="group" aria-label="运行配置范围">
          <button type="button" aria-pressed={scope === 'current'} onClick={() => setScope('current')}>
            当前 <span>{current.length}</span>
          </button>
          <button type="button" aria-pressed={scope === 'archived'} onClick={() => setScope('archived')}>
            已归档 <span>{archived.length}</span>
          </button>
        </div>
        {query !== '' ? (
          <span className="config-result-count" role="status">匹配 {visible.length} / {scoped.length}</span>
        ) : null}
      </div>

      {credentialsError ? (
        <ErrorNotice
          message={`凭据 metadata 不可用：${credentialsError}`}
          {...(onReloadCredentials === undefined ? {} : { onRetry: onReloadCredentials })}
        />
      ) : null}
      {loading ? (
        <LoadingState label="正在读取运行配置…" />
      ) : error ? (
        <ErrorNotice message={error} onRetry={onRetry} />
      ) : visible.length === 0 ? (
        query !== '' ? (
          <EmptyState
            title="没有匹配的运行配置"
            description={`没有运行配置匹配 “${search.trim()}”。`}
            action={
              <button type="button" className="quiet-button" onClick={() => setSearch('')}>清除搜索</button>
            }
          />
        ) : scope === 'archived' ? (
          <EmptyState title="还没有已归档运行配置" description="归档后的运行配置会出现在这里。" />
        ) : (
          <EmptyState
            title="还没有运行配置"
            description="先新建一个配置草稿，再选择 Runtime、凭据和模型。保存不会启动模型。"
            action={
              <button type="button" className="primary-button" onClick={() => setCreateOpen(true)}>
                <Plus size={14} aria-hidden="true" />
                新建运行配置
              </button>
            }
          />
        )
      ) : (
        <div className="config-table-wrap">
          <table className="config-table">
            <thead>
              <tr>
                <th scope="col">运行配置</th>
                <th scope="col">Runtime</th>
                <th scope="col">模型</th>
                <th scope="col">凭据</th>
                <th scope="col">状态</th>
                <th scope="col">最近更新</th>
              </tr>
            </thead>
            <tbody>
              {visible.map((config) => (
                <tr key={config.runtimeConfigId}>
                  <td>
                    <div className="config-identity">
                      <span className="config-avatar config-avatar--square" aria-hidden="true">
                        <SlidersHorizontal size={15} />
                      </span>
                      <div>
                        <button
                          type="button"
                          className="config-link"
                          title={config.name || '未命名运行配置'}
                          onClick={() => onOpenConfig(config.runtimeConfigId)}
                        >
                          {config.name || '未命名运行配置'}
                        </button>
                        <span className="config-subline">{config.description || '未提供说明'}</span>
                      </div>
                    </div>
                  </td>
                  <td>
                    <span className="config-truncate" title={runtimeName(config.runtimeId)}>
                      {runtimeName(config.runtimeId)}
                    </span>
                  </td>
                  <td>
                    <span className="config-truncate">
                      {modelLabel(config.model ?? config.nativeDefaults?.model)}
                    </span>
                    {config.model === undefined && config.nativeDefaults?.model !== undefined ? (
                      <span className="config-subline">原生默认值</span>
                    ) : null}
                  </td>
                  <td>{credentialSummary(config)}</td>
                  <td>
                    <StatusBadge tone={config.archived ? 'neutral' : config.runnable ? 'complete' : 'attention'}>
                      {config.archived ? '已归档' : config.runnable ? '配置完整' : '待补配置'}
                    </StatusBadge>
                    {config.missing.length > 0 ? (
                      <span className="config-subline">{config.missing.map(missingLabel).join('、')}</span>
                    ) : null}
                  </td>
                  <td><time dateTime={config.updatedAt}>{new Date(config.updatedAt).toLocaleDateString()}</time></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {createOpen ? (
        <CreateConfigDialog
          onClose={() => setCreateOpen(false)}
          onCreated={(config) => {
            setCreateOpen(false);
            onChanged();
            onOpenConfig(config.runtimeConfigId);
          }}
        />
      ) : null}
    </section>
  );
}

function CreateConfigDialog({
  onClose,
  onCreated
}: {
  readonly onClose: () => void;
  readonly onCreated: (config: RuntimeConfigSummary) => void;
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
      const config = await chatApi.createRuntimeConfig({
        name: name.trim(),
        description: description.trim()
      });
      onCreated(config);
    } catch (createError) {
      setError(createError instanceof Error ? createError.message : String(createError));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      title="新建运行配置"
      description="先建立配置草稿。Runtime、凭据、模型和思考可以稍后补齐；保存不会读取秘密或调用模型。"
      onClose={onClose}
      busy={busy}
      footer={
        <>
          <button type="button" className="quiet-button" onClick={onClose} disabled={busy}>取消</button>
          <button type="button" className="primary-button" onClick={() => void submit()} disabled={busy || name.trim() === ''}>
            {busy ? '正在创建…' : '创建运行配置'}
          </button>
        </>
      }
    >
      <div className="config-form">
        <label className="field">
          <span>名称</span>
          <input value={name} onChange={(event) => setName(event.target.value)} maxLength={200} autoFocus />
        </label>
        <label className="field">
          <span>说明（可选）</span>
          <textarea value={description} onChange={(event) => setDescription(event.target.value)} rows={3} maxLength={4000} />
        </label>
        {error ? <p className="form-error" role="alert">{error}</p> : null}
      </div>
    </Dialog>
  );
}
