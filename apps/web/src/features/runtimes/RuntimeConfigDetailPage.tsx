import { useCallback, useEffect, useRef, useState } from 'react';
import { Archive, ArrowLeft, AlertTriangle, RefreshCw } from 'lucide-react';

import type {
  CredentialSummary,
  ModelSelection,
  RuntimeConfigSummary,
  RuntimeInstallation,
  ThinkingSelection
} from '../chat/types.js';
import { chatApi } from '../../shared/api/client.js';
import { StudioSelect } from '../../shared/ui/StudioSelect.js';
import {
  bumpObjectEditVersion,
  clearDraft,
  draftKey,
  readDraft,
  writeDraft
} from '../../app/objectDrafts.js';
import { beginObjectSave, completeObjectSave, useObjectSaving } from '../../app/objectSave.js';
import { missingLabel, modelLabel, sourceLabel, statusLabel } from '../config/format.js';
import { ErrorNotice, LoadingState, SettingsCard, SettingsRow, StatusBadge } from '../config/layout.js';
import { ModelInspectionCard } from '../config/ModelInspectionCard.js';
import { runtimeTitle } from './RuntimesPage.js';
import {
  filterCredentialsForProvider,
  formatInstallationFriendlyLabel,
  groupRuntimesByKind
} from './runtimeCatalog.js';

type Field = 'name' | 'description' | 'runtimeId' | 'model' | 'thinking' | 'credentialIds';

interface ConfigDraft {
  readonly name: string;
  readonly description: string;
  readonly runtimeSelection: string;
  readonly modelOverride: boolean;
  readonly providerId: string;
  readonly modelId: string;
  readonly variant: string;
  readonly thinkingOverride: boolean;
  readonly thinkingVariant: string;
  readonly credentialIds: readonly string[];
  readonly dirty: readonly Field[];
}

interface RuntimeConfigDetailPageProps {
  readonly runtimeConfigId: string;
  readonly configs: readonly RuntimeConfigSummary[];
  readonly runtimes: readonly RuntimeInstallation[];
  readonly runtimePreferences?: Readonly<Record<string, string>>;
  readonly credentials: readonly CredentialSummary[];
  readonly credentialsLoading?: boolean;
  readonly credentialsError?: string | null;
  readonly onReloadCredentials?: () => void;
  readonly onBack: () => void;
  readonly onOpenRuntime: (runtimeId: string) => void;
  readonly onOpenConnection: () => void;
  readonly onChanged: (config: RuntimeConfigSummary) => void;
  readonly onObjectTitle: (title: string) => void;
}

function formFromConfig(config: RuntimeConfigSummary) {
  return {
    name: config.name,
    description: config.description,
    runtimeSelection: config.runtimeId ?? '',
    modelOverride: config.model !== undefined,
    providerId: config.model?.providerId ?? '',
    modelId: config.model?.modelId ?? '',
    variant: config.model?.variant ?? '',
    thinkingOverride: config.thinking !== undefined,
    thinkingVariant: config.thinking?.variant ?? '',
    credentialIds: [...config.credentialIds]
  };
}

function modelOf(form: {
  readonly modelOverride: boolean;
  readonly providerId: string;
  readonly modelId: string;
  readonly variant: string;
}): ModelSelection | undefined {
  if (!form.modelOverride) return undefined;
  const providerId = form.providerId.trim();
  const modelId = form.modelId.trim();
  if (providerId === '' || modelId === '') return undefined;
  const variant = form.variant.trim();
  return { providerId, modelId, ...(variant === '' ? {} : { variant }) };
}

function thinkingOf(form: {
  readonly thinkingOverride: boolean;
  readonly thinkingVariant: string;
}): ThinkingSelection | undefined {
  return form.thinkingOverride && form.thinkingVariant.trim() !== ''
    ? { variant: form.thinkingVariant.trim() }
    : undefined;
}

function resolveEffectiveConfigProviderId(
  isOverride: boolean,
  draftProviderText: string,
  cfg: RuntimeConfigSummary | null
): string | undefined {
  const raw = isOverride ? draftProviderText : cfg?.nativeDefaults?.model?.providerId;
  const normalized = raw?.trim().toLowerCase();
  return normalized === undefined || normalized === '' ? undefined : normalized;
}

function filterCompatibleCredentialIds(
  ids: readonly string[],
  effectiveProv: string | undefined,
  allCreds: readonly CredentialSummary[]
): string[] {
  if (effectiveProv === undefined) return [...ids];
  return ids.filter((id) => {
    const found = allCreds.find((c) => c.credentialId === id);
    const credProvider = found?.providerId?.trim().toLowerCase();
    return !credProvider || credProvider === effectiveProv;
  });
}

export function RuntimeConfigDetailPage({
  runtimeConfigId,
  configs,
  runtimes,
  runtimePreferences = {},
  credentials,
  credentialsLoading = false,
  credentialsError = null,
  onReloadCredentials,
  onBack,
  onOpenRuntime,
  onOpenConnection,
  onChanged,
  onObjectTitle
}: RuntimeConfigDetailPageProps) {
  const [config, setConfig] = useState<RuntimeConfigSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const key = draftKey('runtime-config', runtimeConfigId, 'settings');
  const stored = readDraft<ConfigDraft>(key);
  const [name, setName] = useState(stored?.name ?? '');
  const [description, setDescription] = useState(stored?.description ?? '');
  const [runtimeSelection, setRuntimeSelection] = useState(stored?.runtimeSelection ?? '');
  const [modelOverride, setModelOverride] = useState(stored?.modelOverride ?? false);
  const [providerId, setProviderId] = useState(stored?.providerId ?? '');
  const [modelId, setModelId] = useState(stored?.modelId ?? '');
  const [variant, setVariant] = useState(stored?.variant ?? '');
  const [thinkingOverride, setThinkingOverride] = useState(stored?.thinkingOverride ?? false);
  const [thinkingVariant, setThinkingVariant] = useState(stored?.thinkingVariant ?? '');
  const [credentialIds, setCredentialIds] = useState<readonly string[]>(stored?.credentialIds ?? []);
  const [dirty, setDirty] = useState<ReadonlySet<Field>>(new Set(stored?.dirty ?? []));
  const [localBusy, setLocalBusy] = useState(false);
  const request = useRef(0);
  const [archiveBusy, setArchiveBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const saving = useObjectSaving(key);
  const busy = localBusy || saving;

  const load = useCallback(async () => {
    const requestId = ++request.current;
    setLoading(true);
    setLoadError(null);
    try {
      const next = await chatApi.getRuntimeConfig(runtimeConfigId);
      if (requestId !== request.current || next.runtimeConfigId !== runtimeConfigId) return;
      setConfig(next);
      onObjectTitle(next.name || '未命名运行配置');
      const draft = readDraft<ConfigDraft>(key);
      if (!draft) {
        const form = formFromConfig(next);
        setName(form.name);
        setDescription(form.description);
        setRuntimeSelection(form.runtimeSelection);
        setModelOverride(form.modelOverride);
        setProviderId(form.providerId);
        setModelId(form.modelId);
        setVariant(form.variant);
        setThinkingOverride(form.thinkingOverride);
        setThinkingVariant(form.thinkingVariant);
        setCredentialIds(form.credentialIds);
        setDirty(new Set());
      } else if (!draft.dirty.includes('credentialIds')) {
        setCredentialIds([...next.credentialIds]);
      }
    } catch (loadFailure) {
      if (requestId !== request.current) return;
      setConfig(null);
      setLoadError(loadFailure instanceof Error ? loadFailure.message : String(loadFailure));
    } finally {
      if (requestId === request.current) setLoading(false);
    }
  }, [key, onObjectTitle, runtimeConfigId]);

  useEffect(() => {
    setConfig(null);
    setLoadError(null);
    void load();
    return () => {
      request.current += 1;
    };
  }, [load]);
  useEffect(() => {
    const latest = configs.find((candidate) => candidate.runtimeConfigId === runtimeConfigId);
    if (!latest || (config !== null && latest.revision <= config.revision)) return;
    setConfig(latest);
    const existingDraft = readDraft<ConfigDraft>(key);
    if (existingDraft === undefined) {
      const form = formFromConfig(latest);
      setName(form.name);
      setDescription(form.description);
      setRuntimeSelection(form.runtimeSelection);
      setModelOverride(form.modelOverride);
      setProviderId(form.providerId);
      setModelId(form.modelId);
      setVariant(form.variant);
      setThinkingOverride(form.thinkingOverride);
      setThinkingVariant(form.thinkingVariant);
      setCredentialIds(form.credentialIds);
      setDirty(new Set());
    } else if (!existingDraft.dirty.includes('credentialIds')) {
      setCredentialIds([...latest.credentialIds]);
    }
  }, [config?.revision, configs, key, runtimeConfigId]);


  const saveDraft = (nextDirty: ReadonlySet<Field>, values: Omit<ConfigDraft, 'dirty'>) => {
    if (nextDirty.size === 0) clearDraft(key);
    else writeDraft(key, { ...values, dirty: Array.from(nextDirty) } satisfies ConfigDraft);
  };

  const draftValues = {
    name,
    description,
    runtimeSelection,
    modelOverride,
    providerId,
    modelId,
    variant,
    thinkingOverride,
    thinkingVariant,
    credentialIds
  };
  const latest = useRef(draftValues);
  latest.current = draftValues;

  const update = (
    field: Field,
    apply: () => void,
    patch: Partial<Omit<ConfigDraft, 'dirty'>>
  ) => {
    bumpObjectEditVersion(key);
    apply();
    const nextDirty = new Set(dirty).add(field);
    setDirty(nextDirty);
    saveDraft(nextDirty, { ...draftValues, ...patch });
  };

  const toggleCredential = (credentialId: string, checked: boolean) => {
    const baseIds = dirty.has('credentialIds')
      ? credentialIds
      : filterCompatibleCredentialIds(
          config?.credentialIds ?? credentialIds,
          resolveEffectiveConfigProviderId(modelOverride, providerId, config),
          credentials
        );
    const nextIds = checked
      ? [...baseIds.filter((id) => id !== credentialId), credentialId]
      : baseIds.filter((id) => id !== credentialId);
    update('credentialIds', () => setCredentialIds(nextIds), { credentialIds: nextIds });
  };

  const save = async () => {
    if (!config || busy || dirty.size === 0) return;
    const model = modelOverride ? modelOf({ modelOverride, providerId, modelId, variant }) : null;
    const thinking = thinkingOverride
      ? thinkingOf({ thinkingOverride, thinkingVariant })
      : null;
    if (modelOverride && model === undefined) {
      setError('模型覆盖需要填写 providerId 与 modelId；或取消覆盖。');
      return;
    }
    if (thinkingOverride && thinking === undefined) {
      setError('思考覆盖需要填写 variant；或取消覆盖。');
      return;
    }
    const patch: Record<string, unknown> = {};
    if (dirty.has('name')) patch.name = name;
    if (dirty.has('description')) patch.description = description;
    if (dirty.has('runtimeId')) patch.runtimeId = runtimeSelection === '' ? null : runtimeSelection;
    if (dirty.has('model')) patch.model = model ?? null;
    if (dirty.has('thinking')) patch.thinking = thinking ?? null;

    if (dirty.has('model') || dirty.has('credentialIds')) {
      // Authoritative credential baseline: never let a stale unedited draft overwrite a newer saved revision.
      const baseCredentialIds = dirty.has('credentialIds') ? credentialIds : config.credentialIds;
      const finalEffectiveProv = dirty.has('model')
        ? resolveEffectiveConfigProviderId(modelOverride, providerId, config)
        : resolveEffectiveConfigProviderId(
            Boolean(config.model),
            config.model?.providerId ?? '',
            config
          );

      // Fail closed when credential metadata is still loading or failed to load and any referenced
      // credential cannot yet be verified against the effective provider.
      const hasUnresolvedCredentialMeta =
        finalEffectiveProv !== undefined &&
        baseCredentialIds.some((id) => !credentials.some((c) => c.credentialId === id));
      if (hasUnresolvedCredentialMeta && (credentialsLoading || credentialsError !== null)) {
        setError(
          '凭据元数据正在加载或读取失败，暂时无法核对供应商兼容性；请稍候或刷新凭据列表后再保存。'
        );
        if (credentialsError !== null) onReloadCredentials?.();
        return;
      }

      const sanitizedIds = filterCompatibleCredentialIds(
        baseCredentialIds,
        finalEffectiveProv,
        credentials
      );
      const actuallyPruned = sanitizedIds.length < baseCredentialIds.length;
      if (dirty.has('credentialIds') && sanitizedIds.length !== credentialIds.length) {
        setCredentialIds(sanitizedIds);
      }
      if (dirty.has('credentialIds') || actuallyPruned) {
        patch.credentialIds = sanitizedIds;
      }
    }
    if (Object.keys(patch).length === 0) return;

    const token = beginObjectSave(key);
    if (token === null) {
      setError('保存正在进行中，请稍候。');
      return;
    }
    let settled = false;
    setLocalBusy(true);
    setError(null);
    setNotice(null);
    try {
      const next = await chatApi.updateRuntimeConfig(
        config.runtimeConfigId,
        config.revision,
        patch as never
      );
      if (next.runtimeConfigId !== runtimeConfigId) return;
      setConfig(next);
      onChanged(next);
      onObjectTitle(next.name || '未命名运行配置');
      const settlement = completeObjectSave(token);
      settled = true;
      if (!settlement.editedSince) {
        const form = formFromConfig(next);
        setName(form.name);
        setDescription(form.description);
        setRuntimeSelection(form.runtimeSelection);
        setModelOverride(form.modelOverride);
        setProviderId(form.providerId);
        setModelId(form.modelId);
        setVariant(form.variant);
        setThinkingOverride(form.thinkingOverride);
        setThinkingVariant(form.thinkingVariant);
        setCredentialIds(form.credentialIds);
        setDirty(new Set());
        clearDraft(key);
        setNotice(`已保存修订 ${next.revision}。`);
      } else {
        const current = formFromConfig(next);
        const now = latest.current;
        const nextDirty = new Set<Field>();
        if (now.name !== current.name) nextDirty.add('name');
        if (now.description !== current.description) nextDirty.add('description');
        if (now.runtimeSelection !== current.runtimeSelection) nextDirty.add('runtimeId');
        const currentModel = current.modelOverride ? modelOf(current) : undefined;
        const draftModel = now.modelOverride ? modelOf(now) : undefined;
        if (JSON.stringify(currentModel) !== JSON.stringify(draftModel)) nextDirty.add('model');
        const currentThinking = current.thinkingOverride ? current.thinkingVariant : undefined;
        const draftThinking = now.thinkingOverride ? now.thinkingVariant.trim() || undefined : undefined;
        if (currentThinking !== draftThinking) nextDirty.add('thinking');
        if (JSON.stringify(current.credentialIds) !== JSON.stringify(now.credentialIds)) {
          nextDirty.add('credentialIds');
        }
        setDirty(nextDirty);
        setNotice(`已保存提交时的修订 ${next.revision}；你之后的编辑仍保留，未提交。`);
      }
    } catch (saveError) {
      if (!settled) completeObjectSave(token);
      setError(saveError instanceof Error ? saveError.message : String(saveError));
    } finally {
      setLocalBusy(false);
    }
  };

  const reload = async () => {
    const draft = readDraft<ConfigDraft>(key);
    if (!draft && dirty.size > 0) {
      const form = {
        name,
        description,
        runtimeSelection,
        modelOverride,
        providerId,
        modelId,
        variant,
        thinkingOverride,
        thinkingVariant,
        credentialIds
      };
      writeDraft(key, { ...form, dirty: Array.from(dirty) } satisfies ConfigDraft);
    }
    await load();
    setNotice('已读取当前修订；你的未保存输入仍保留，请核对后再保存。');
  };

  const archive = async () => {
    if (!config || archiveBusy) return;
    if (!window.confirm(`归档「${config.name || config.runtimeConfigId}」？已有角色引用不会自动改写。`)) return;
    setArchiveBusy(true);
    setError(null);
    try {
      const next = await chatApi.archiveRuntimeConfig(config.runtimeConfigId, config.revision);
      setConfig(next);
      onChanged(next);
      setNotice('已归档。');
    } catch (archiveError) {
      setError(archiveError instanceof Error ? archiveError.message : String(archiveError));
    } finally {
      setArchiveBusy(false);
    }
  };

  if (loading) {
    return <section className="config-page"><LoadingState label="正在读取运行配置…" /></section>;
  }
  if (loadError || config === null) {
    return (
      <section className="config-page">
        <button type="button" className="config-back" onClick={onBack}>
          <ArrowLeft size={14} aria-hidden="true" />
          返回运行配置
        </button>
        <ErrorNotice message={loadError ?? '找不到这个运行配置。'} onRetry={() => void load()} retryLabel="重新读取" />
      </section>
    );
  }

  const selectedRuntime = runtimes.find((runtime) => runtime.runtimeId === runtimeSelection);
  const inspectionModel = modelOverride
    ? modelOf({ modelOverride, providerId, modelId, variant })
    : (config.model ?? config.nativeDefaults?.model);
  const inspectionThinking = thinkingOverride
    ? thinkingOf({ thinkingOverride, thinkingVariant })?.variant
    : config.thinking?.variant ?? config.nativeDefaults?.thinking?.variant;
  const inspectionKey = [
    selectedRuntime?.runtimeId ?? '',
    inspectionModel?.providerId ?? '',
    inspectionModel?.modelId ?? '',
    inspectionModel?.variant ?? '',
    inspectionThinking ?? ''
  ].join('|');
  const missingCredentials = credentialIds.filter(
    (id) => !credentials.some((credential) => credential.credentialId === id)
  );

  return (
    <section className="config-page" aria-labelledby="runtime-config-title">
      <div className="config-breadcrumb">
        <button type="button" className="config-link" onClick={onBack}>运行配置</button>
        <span aria-hidden="true">/</span>
        <span>{config.name || '未命名运行配置'}</span>
      </div>

      <header className="config-detail-header">
        <span className="config-detail-avatar config-detail-avatar--square" aria-hidden="true">C</span>
        <div className="config-detail-identity">
          <div className="config-detail-titleline">
            <h1 id="runtime-config-title">{config.name || '未命名运行配置'}</h1>
            <StatusBadge tone={config.archived ? 'neutral' : config.runnable ? 'complete' : 'attention'}>
              {config.archived ? '已归档' : config.runnable ? '配置完整' : '待补配置'}
            </StatusBadge>
          </div>
          <p>{config.description || '未提供说明'}</p>
          <div className="config-detail-meta">
            <span>修订 {config.revision}</span>
            <span>更新 {new Date(config.updatedAt).toLocaleString()}</span>
            <span>{config.credentialIds.length} 个凭据引用</span>
          </div>
        </div>
        <div className="config-detail-actions">
          <button type="button" className="quiet-button" onClick={() => void load()} disabled={loading}>
            <RefreshCw size={14} aria-hidden="true" />
            刷新
          </button>
          {!config.archived ? (
            <button type="button" className="quiet-button" onClick={() => void archive()} disabled={archiveBusy}>
              <Archive size={14} aria-hidden="true" />
              {archiveBusy ? '正在归档…' : '归档'}
            </button>
          ) : null}
        </div>
      </header>

      <div className="settings-layout">
        <div className="settings-layout__main">
          {error ? <ErrorNotice message={error} /> : null}
          {notice ? <p className="config-success" role="status">{notice}</p> : null}

          <SettingsCard title="身份" description="只影响这个运行配置。">
            <SettingsRow label="名称" hint="最多 200 字符">
              <input
                aria-label="名称"
                value={name}
                maxLength={200}
                onChange={(event) => {
                  const next = event.target.value;
                  update('name', () => setName(next), { name: next });
                }}
              />
            </SettingsRow>
            <SettingsRow label="说明" hint="最多 4,000 字符">
              <textarea
                aria-label="说明"
                value={description}
                maxLength={4000}
                rows={3}
                onChange={(event) => {
                  const next = event.target.value;
                  update('description', () => setDescription(next), { description: next });
                }}
              />
            </SettingsRow>
          </SettingsCard>

          <SettingsCard title="安装与运行时" description="引用已登记 Runtime；保存不会探测版本或启动 Native。">
            <SettingsRow label="Runtime" hint="允许先保存不完整草稿">
              <StudioSelect
                ariaLabel="运行配置 Runtime"
                placeholder="未选择"
                value={runtimeSelection}
                searchable
                options={[
                  { value: '', label: '未选择' },
                  ...groupRuntimesByKind(runtimes, runtimePreferences).flatMap((group) =>
                    group.installations.map((runtime) => ({
                      value: runtime.runtimeId,
                      label: formatInstallationFriendlyLabel(runtime),
                      group: group.displayName,
                      description:
                        runtime.runtimeId === group.preferred.runtimeId ? '首选版本' : undefined
                    }))
                  )
                ]}
                onChange={(next) => {
                  update('runtimeId', () => setRuntimeSelection(next), { runtimeSelection: next });
                }}
              />
            </SettingsRow>
            {selectedRuntime ? (
              <SettingsRow label="已登记安装">
                <div className="config-inline">
                  <span className="config-truncate">
                    {formatInstallationFriendlyLabel(selectedRuntime)}
                  </span>
                  <button type="button" className="quiet-button" onClick={() => onOpenRuntime(selectedRuntime.runtimeId)}>
                    打开运行时
                  </button>
                </div>
              </SettingsRow>
            ) : null}
            {config.missing.length > 0 ? (
              <div className="config-notice config-notice--attention" role="status">
                <AlertTriangle size={15} aria-hidden="true" />
                <span>当前已保存修订仍需补齐：{config.missing.map(missingLabel).join('、')}</span>
              </div>
            ) : null}
          </SettingsCard>

          <SettingsCard title="模型与思考" description="配置自有值；未提供时由原生默认值兜底。覆盖与跟随分别保存。">
            <SettingsRow label="模型">
              <label className="config-check">
                <input
                  type="checkbox"
                  checked={modelOverride}
                  onChange={(event) => {
                    const next = event.target.checked;
                    if (dirty.has('credentialIds')) {
                      const nextEffectiveProv = resolveEffectiveConfigProviderId(
                        next,
                        providerId,
                        config
                      );
                      const compatibleIds = filterCompatibleCredentialIds(
                        credentialIds,
                        nextEffectiveProv,
                        credentials
                      );
                      if (compatibleIds.length !== credentialIds.length) {
                        bumpObjectEditVersion(key);
                        setModelOverride(next);
                        setCredentialIds(compatibleIds);
                        const nextDirty = new Set(dirty).add('model');
                        setDirty(nextDirty);
                        saveDraft(nextDirty, {
                          ...draftValues,
                          modelOverride: next,
                          credentialIds: compatibleIds
                        });
                        return;
                      }
                    }
                    update('model', () => setModelOverride(next), { modelOverride: next });
                  }}
                />
                <span>显式写入模型</span>
              </label>
            </SettingsRow>
            {modelOverride ? (
              <div className="config-form config-form--grid">
                <label className="field">
                  <span>Provider</span>
                  <input value={providerId} onChange={(event) => {
                    const next = event.target.value;
                    if (dirty.has('credentialIds')) {
                      const nextEffectiveProv = resolveEffectiveConfigProviderId(
                        true,
                        next,
                        config
                      );
                      const compatibleIds = filterCompatibleCredentialIds(
                        credentialIds,
                        nextEffectiveProv,
                        credentials
                      );
                      if (compatibleIds.length !== credentialIds.length) {
                        bumpObjectEditVersion(key);
                        setProviderId(next);
                        setCredentialIds(compatibleIds);
                        const nextDirty = new Set(dirty).add('model');
                        setDirty(nextDirty);
                        saveDraft(nextDirty, {
                          ...draftValues,
                          providerId: next,
                          credentialIds: compatibleIds
                        });
                        return;
                      }
                    }
                    update('model', () => setProviderId(next), { providerId: next });
                  }} placeholder="例如 opencode-go" spellCheck={false} />
                </label>
                <label className="field">
                  <span>Model</span>
                  <input value={modelId} onChange={(event) => {
                    const next = event.target.value;
                    update('model', () => setModelId(next), { modelId: next });
                  }} placeholder="例如 deepseek-v4.1-flash" spellCheck={false} />
                </label>
                <label className="field">
                  <span>Variant（可选）</span>
                  <input value={variant} onChange={(event) => {
                    const next = event.target.value;
                    update('model', () => setVariant(next), { variant: next });
                  }} placeholder="例如 max" spellCheck={false} />
                </label>
              </div>
            ) : null}
            <SettingsRow label="思考">
              <label className="config-check">
                <input
                  type="checkbox"
                  checked={thinkingOverride}
                  onChange={(event) => {
                    const next = event.target.checked;
                    update('thinking', () => setThinkingOverride(next), { thinkingOverride: next });
                  }}
                />
                <span>显式写入 thinking variant</span>
              </label>
            </SettingsRow>
            {thinkingOverride ? (
              <div className="config-form config-form--grid">
                <label className="field">
                  <span>Thinking variant</span>
                  <input value={thinkingVariant} onChange={(event) => {
                    const next = event.target.value;
                    update('thinking', () => setThinkingVariant(next), { thinkingVariant: next });
                  }} placeholder="例如 max" spellCheck={false} />
                </label>
              </div>
            ) : null}
            <SettingsRow label="原生默认值">
              <div className="config-readonly">
                <span>{modelLabel(config.nativeDefaults?.model)}</span>
                <span>{config.nativeDefaults?.thinking?.variant ?? '思考未提供'}</span>
                <small>只读；由 Runtime/原生元数据提供，不能在本页伪造。</small>
              </div>
            </SettingsRow>
          </SettingsCard>

          <SettingsCard
            title="凭据引用"
            description="只引用已有凭据 metadata；不会在这里读取、显示或替换秘密。"
            actions={
              <button type="button" className="quiet-button" onClick={onOpenConnection}>
                管理连接
              </button>
            }
          >
            {credentialsError ? (
              <ErrorNotice
                message={`凭据 metadata 不可用：${credentialsError}`}
                {...(onReloadCredentials === undefined ? {} : { onRetry: onReloadCredentials })}
              />
            ) : credentialsLoading ? (
              <p className="config-muted-block" role="status">正在读取凭据 metadata…</p>
            ) : credentials.length === 0 ? (
              <p className="config-muted-block" role="status">还没有可引用的凭据。连接页可手工新建；Native 账号导入当前不支持。</p>
            ) : (
              (() => {
                const effectiveProvider = modelOverride
                  ? providerId.trim() || undefined
                  : config.nativeDefaults?.model?.providerId;
                const normalizedEffective = effectiveProvider?.toLowerCase();
                const baseCredentialIdsForView = dirty.has('credentialIds')
                  ? credentialIds
                  : config.credentialIds;
                const displayedCredentialIds = filterCompatibleCredentialIds(
                  baseCredentialIdsForView,
                  normalizedEffective,
                  credentials
                );
                const nonMcp = credentials.filter((credential) => credential.usage !== 'mcp');
                const providerFilter = filterCredentialsForProvider(
                  nonMcp.filter((c) => c.source !== 'native_account'),
                  effectiveProvider
                );
                const visibleActiveIds = new Set(
                  providerFilter.visible.map((c) => c.credentialId)
                );
                const listedCredentials = [
                  ...providerFilter.visible,
                  ...nonMcp.filter(
                    (credential) =>
                      !visibleActiveIds.has(credential.credentialId) &&
                      (displayedCredentialIds.includes(credential.credentialId) ||
                        credential.status !== 'active' ||
                        credential.source === 'native_account') &&
                      (!normalizedEffective ||
                        !credential.providerId ||
                        credential.providerId.trim().toLowerCase() === normalizedEffective ||
                        displayedCredentialIds.includes(credential.credentialId))
                  )
                ];
                return (
                  <>
                    <ul className="credential-choice-list">
                      {listedCredentials.map((credential) => {
                        const checked = displayedCredentialIds.includes(credential.credentialId);
                        const unavailable =
                          credential.status !== 'active' || credential.source === 'native_account';
                        const providerMismatch =
                          normalizedEffective !== undefined &&
                          credential.providerId !== undefined &&
                          credential.providerId.trim() !== '' &&
                          credential.providerId.trim().toLowerCase() !== normalizedEffective;
                        return (
                          <li key={credential.credentialId}>
                            <label className="config-check">
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={(event) =>
                                  toggleCredential(credential.credentialId, event.target.checked)
                                }
                              />
                              <span>
                                <strong>{credential.alias}</strong>
                                <small>
                                  {sourceLabel(credential.source)} · V{credential.version} ·{' '}
                                  {credential.providerId ? credential.providerId : '未限定供应商'} ·{' '}
                                  {statusLabel(credential.status)}
                                  {unavailable ? ' · 不可用于执行' : ''}
                                </small>
                              </span>
                            </label>
                            {providerMismatch ? (
                              <span className="config-warning">
                                供应商不匹配（{credential.providerId} ≠ {effectiveProvider}）：建议取消勾选或换用兼容密钥。
                              </span>
                            ) : null}
                            {credential.status === 'revoked' ? (
                              <span className="config-warning">
                                已撤销：执行前需换用或重新写入凭据。
                              </span>
                            ) : null}
                            {credential.failureCode ? (
                              <span className="config-warning">
                                失败原因：{credential.failureCode}
                              </span>
                            ) : null}
                          </li>
                        );
                      })}
                    </ul>
                    {providerFilter.hiddenCount > 0 && effectiveProvider !== undefined ? (
                      <p className="config-footnote" role="status" style={{ marginTop: 8 }}>
                        已按 {effectiveProvider} 过滤，共隐藏 {providerFilter.hiddenCount}{' '}
                        个其它供应商密钥。
                      </p>
                    ) : null}
                  </>
                );
              })()
            )}
            {!credentialsLoading && !credentialsError && missingCredentials.length > 0 ? (
              <div className="config-notice config-notice--attention" role="status">
                <AlertTriangle size={15} aria-hidden="true" />
                <span>{missingCredentials.length} 个引用在凭据列表中不存在；保存会保留这些引用，不会自动换成其他 Key。</span>
              </div>
            ) : null}
          </SettingsCard>

          <ModelInspectionCard
            key={inspectionKey}
            runtimeId={selectedRuntime?.runtimeId}
            scopeId={config.runtimeConfigId}
            credentials={credentials.filter((credential) => credential.status === 'active')}
            initialModel={inspectionModel}
            initialThinking={inspectionThinking}
          />
          <p className="config-footnote">
            检查只会读取所选模型元数据；保存配置不调用模型，也不校验认证成功。
          </p>

          <div className="config-actions config-actions--sticky">
            <span className="config-dirty-note" role="status">
              {dirty.size === 0 ? '没有未保存修改' : `未保存字段：${Array.from(dirty).map(fieldLabel).join('、')}`}
            </span>
            <button
              type="button"
              className="quiet-button"
              onClick={() => {
                const form = formFromConfig(config);
                setName(form.name);
                setDescription(form.description);
                setRuntimeSelection(form.runtimeSelection);
                setModelOverride(form.modelOverride);
                setProviderId(form.providerId);
                setModelId(form.modelId);
                setVariant(form.variant);
                setThinkingOverride(form.thinkingOverride);
                setThinkingVariant(form.thinkingVariant);
                setCredentialIds(form.credentialIds);
                setDirty(new Set());
                clearDraft(key);
                setError(null);
              }}
              disabled={busy || dirty.size === 0}
            >
              放弃未保存修改
            </button>
            <button type="button" className="primary-button" onClick={() => void save()} disabled={busy || dirty.size === 0}>
              {busy ? '正在保存…' : '保存运行配置'}
            </button>
          </div>
        </div>

        <aside className="settings-layout__aside" aria-label="运行配置摘要">
          <h2 className="config-section__title">已保存摘要</h2>
          <dl className="config-facts">
            <div><dt>配置状态</dt><dd>{config.archived ? '已归档' : config.runnable ? '配置完整' : '待补配置'}</dd></div>
            <div><dt>Runtime</dt><dd>{selectedRuntime ? runtimeTitle(selectedRuntime) : '未选择'}</dd></div>
            <div><dt>模型</dt><dd>{modelLabel(config.model ?? config.nativeDefaults?.model)}</dd></div>
            <div><dt>模型来源</dt><dd>{config.model ? '运行配置' : config.nativeDefaults?.model ? '原生默认值' : '未提供'}</dd></div>
            <div><dt>思考</dt><dd>{config.thinking?.variant ?? config.nativeDefaults?.thinking?.variant ?? '未提供'}</dd></div>
            <div><dt>凭据</dt><dd>{config.credentialIds.length} 个引用</dd></div>
            <div><dt>更新</dt><dd>{new Date(config.updatedAt).toLocaleString()}</dd></div>
          </dl>
          {config.missing.length > 0 ? (
            <div className="config-missing" role="status">
              <strong>仍需补齐</strong>
              <span>{config.missing.map(missingLabel).join('、')}</span>
            </div>
          ) : null}
          <button type="button" className="quiet-button" onClick={() => void reload()}>
            <RefreshCw size={13} aria-hidden="true" />
            重新读取当前修订
          </button>
          <p className="config-footnote">
            保存时只提交已修改字段：null 表示清除/跟随，省略表示保留；不会静默改写其他字段。
          </p>
        </aside>
      </div>
    </section>
  );
}

function fieldLabel(field: Field): string {
  const labels: Record<Field, string> = {
    name: '名称',
    description: '说明',
    runtimeId: 'Runtime',
    model: '模型',
    thinking: '思考',
    credentialIds: '凭据引用'
  };
  return labels[field];
}
