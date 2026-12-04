import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, RefreshCw } from 'lucide-react';

import type {
  CredentialSummary,
  ModelSelection,
  ResolvedExecutionAssignment,
  RoleSummary,
  RuntimeConfigSummary,
  RuntimeInstallation,
  ThinkingSelection
} from '../chat/types.js';
import { chatApi, listAllInputs } from '../../shared/api/client.js';
import {
  bumpObjectEditVersion,
  clearDraft,
  draftKey,
  readDraft,
  writeDraft
} from '../../app/objectDrafts.js';
import { beginObjectSave, completeObjectSave, useObjectSaving } from '../../app/objectSave.js';
import { missingLabel, modelLabel } from '../config/format.js';
import { ErrorNotice, SettingsCard, SettingsRow, StatusBadge } from '../config/layout.js';
import { ModelInspectionCard } from '../config/ModelInspectionCard.js';
import {
  classifyInstallationOrigin,
  filterCredentialsForProvider,
  formatRuntimeVersion,
  groupRuntimesByKind,
  runtimeDisplayName,
  summarizeRuntimeCapabilities
} from '../runtimes/runtimeCatalog.js';

type Field = 'name' | 'description' | 'runtimeConfigId' | 'model' | 'thinking';

interface RoleSettingsDraft {
  readonly name: string;
  readonly description: string;
  readonly configSelection: string;
  readonly modelOverride: boolean;
  readonly providerId: string;
  readonly modelId: string;
  readonly variant: string;
  readonly thinkingOverride: boolean;
  readonly thinkingVariant: string;
  readonly dirty: readonly Field[];
}

interface RoleSettingsProps {
  readonly role: RoleSummary;
  readonly roles?: readonly RoleSummary[];
  readonly configs: readonly RuntimeConfigSummary[];
  readonly runtimes: readonly RuntimeInstallation[];
  readonly runtimePreferences?: Readonly<Record<string, string>>;
  readonly credentials: readonly CredentialSummary[];
  readonly onChanged: (role: RoleSummary) => void;
  readonly onConfigChanged?: (config: RuntimeConfigSummary) => void;
  readonly onOpenConnections?: () => void;
}

type RoleIdleStatus = 'checking' | 'idle' | 'busy' | 'unconfirmed';

const NON_TERMINAL_EXECUTION_STATES = new Set(['preparing', 'running', 'waiting', 'unknown']);
const NON_TERMINAL_INPUT_STATUSES = new Set([
  'pending',
  'preparing',
  'accepted',
  'waiting',
  'running',
  'unknown'
]);

async function checkRoleIdleLive(roleId: string): Promise<'idle' | 'busy' | 'unconfirmed'> {
  try {
    const allChats = await chatApi.listChats(true);
    const roleChats = allChats.filter((chat) => chat.roleId === roleId);
    for (const chat of roleChats) {
      if (
        chat.currentInputId !== undefined ||
        (chat.currentExecutionState !== undefined &&
          NON_TERMINAL_EXECUTION_STATES.has(chat.currentExecutionState)) ||
        (chat.currentExecutionId !== undefined &&
          chat.currentExecutionState !== 'succeeded' &&
          chat.currentExecutionState !== 'failed' &&
          chat.currentExecutionState !== 'interrupted')
      ) {
        return 'busy';
      }
    }
    const inputLists = await Promise.all(
      roleChats.map((chat) => listAllInputs(chat.chatId))
    );
    for (const inputs of inputLists) {
      if (inputs.some((input) => NON_TERMINAL_INPUT_STATUSES.has(input.status))) {
        return 'busy';
      }
    }
    return 'idle';
  } catch {
    return 'unconfirmed';
  }
}

function formFromRole(role: RoleSummary) {
  return {
    name: role.name,
    description: role.description,
    configSelection: role.runtimeConfigId ?? '',
    modelOverride: role.model !== undefined,
    providerId: role.model?.providerId ?? '',
    modelId: role.model?.modelId ?? '',
    variant: role.model?.variant ?? '',
    thinkingOverride: role.thinking !== undefined,
    thinkingVariant: role.thinking?.variant ?? ''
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
  if (!form.thinkingOverride) return undefined;
  const variant = form.thinkingVariant.trim();
  return variant === '' ? undefined : { variant };
}

export function RoleSettings({
  role,
  roles = [],
  configs,
  runtimes,
  runtimePreferences = {},
  credentials,
  onChanged,
  onConfigChanged,
  onOpenConnections
}: RoleSettingsProps) {
  const key = draftKey('role', role.roleId, 'settings');
  const stored = readDraft<RoleSettingsDraft>(key);
  const initial = stored ?? { ...formFromRole(role), dirty: [] };
  const [name, setName] = useState(initial.name);
  const [description, setDescription] = useState(initial.description);
  const [configSelection, setConfigSelection] = useState(initial.configSelection);
  const [modelOverride, setModelOverride] = useState(initial.modelOverride);
  const [providerId, setProviderId] = useState(initial.providerId);
  const [modelId, setModelId] = useState(initial.modelId);
  const [variant, setVariant] = useState(initial.variant);
  const [thinkingOverride, setThinkingOverride] = useState(initial.thinkingOverride);
  const [thinkingVariant, setThinkingVariant] = useState(initial.thinkingVariant);
  const [dirty, setDirty] = useState<ReadonlySet<Field>>(new Set(initial.dirty));
  const [localBusy, setLocalBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [configNoticeFor, setConfigNoticeFor] = useState<string | null>(null);
  const [resolution, setResolution] = useState<ResolvedExecutionAssignment | null>(null);
  const [resolveError, setResolveError] = useState<string | null>(null);
  const [resolveLoading, setResolveLoading] = useState(false);
  const [switchPreferredBusy, setSwitchPreferredBusy] = useState(false);
  const [idleStatus, setIdleStatus] = useState<RoleIdleStatus>('checking');
  const idleCheckSeqRef = useRef(0);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      idleCheckSeqRef.current += 1;
    };
  }, []);
  const saving = useObjectSaving(key);
  const busy = localBusy || switchPreferredBusy || saving;

  const form = {
    name,
    description,
    configSelection,
    modelOverride,
    providerId,
    modelId,
    variant,
    thinkingOverride,
    thinkingVariant
  };
  const latest = useRef(form);
  latest.current = form;
  const dirtyList = Array.from(dirty);

  const saveDraft = (nextDirty: ReadonlySet<Field>, values = form) => {
    const list = Array.from(nextDirty);
    if (list.length === 0) clearDraft(key);
    else
      writeDraft(key, {
        ...values,
        dirty: list
      } satisfies RoleSettingsDraft);
  };

  useEffect(() => {
    if (readDraft<RoleSettingsDraft>(key) !== undefined || dirty.size > 0) return;
    const next = formFromRole(role);
    setName(next.name);
    setDescription(next.description);
    setConfigSelection(next.configSelection);
    setModelOverride(next.modelOverride);
    setProviderId(next.providerId);
    setModelId(next.modelId);
    setVariant(next.variant);
    setThinkingOverride(next.thinkingOverride);
    setThinkingVariant(next.thinkingVariant);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, role.revision]);

  const resolve = async (revision: number) => {
    setResolveLoading(true);
    try {
      const next = await chatApi.resolveRole(role.roleId, revision);
      setResolution(next);
      setResolveError(null);
    } catch (resolveFailure) {
      setResolution(null);
      setResolveError(resolveFailure instanceof Error ? resolveFailure.message : String(resolveFailure));
    } finally {
      setResolveLoading(false);
    }
  };

  useEffect(() => {
    void resolve(role.revision);
    // Resolution is a public read of the saved revision, not a model call.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [role.roleId, role.revision]);

  const value = {
    name,
    description,
    configSelection,
    modelOverride,
    providerId,
    modelId,
    variant,
    thinkingOverride,
    thinkingVariant
  };

  const changeConfig = (next: string) => {
    bumpObjectEditVersion(key);
    setConfigSelection(next);
    setConfigNoticeFor(null);
    const nextDirty = new Set(dirty).add('runtimeConfigId');
    setDirty(nextDirty);
    saveDraft(nextDirty, { ...value, configSelection: next });
  };

  const save = async () => {
    if (busy || dirty.size === 0) return;
    const model = modelOverride ? modelOf(form) : null;
    const thinking = thinkingOverride ? thinkingOf(form) : null;
    if (modelOverride && model === undefined) {
      setError('模型覆盖需要同时填写 providerId 与 modelId；或取消覆盖让角色跟随运行配置。');
      return;
    }
    if (thinkingOverride && thinking === undefined) {
      setError('思考覆盖需要填写 variant；或取消覆盖让角色跟随运行配置。');
      return;
    }
    const patch: Record<string, unknown> = {};
    if (dirty.has('name')) patch.name = name;
    if (dirty.has('description')) patch.description = description;
    if (dirty.has('runtimeConfigId')) {
      patch.runtimeConfigId = configSelection === '' ? null : configSelection;
    }
    if (dirty.has('model')) patch.model = model ?? null;
    if (dirty.has('thinking')) patch.thinking = thinking ?? null;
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
      const next = await chatApi.updateRole(role.roleId, role.revision, patch as never);
      onChanged(next);
      const settlement = completeObjectSave(token);
      settled = true;
      if (!settlement.editedSince) {
        const synced = formFromRole(next);
        setName(synced.name);
        setDescription(synced.description);
        setConfigSelection(synced.configSelection);
        setModelOverride(synced.modelOverride);
        setProviderId(synced.providerId);
        setModelId(synced.modelId);
        setVariant(synced.variant);
        setThinkingOverride(synced.thinkingOverride);
        setThinkingVariant(synced.thinkingVariant);
        setDirty(new Set());
        clearDraft(key);
        setNotice(`已保存修订 ${next.revision}。`);
      } else {
        const current = formFromRole(next);
        const now = latest.current;
        const nextDirty = new Set<Field>();
        if (now.name !== current.name) nextDirty.add('name');
        if (now.description !== current.description) nextDirty.add('description');
        if (now.configSelection !== current.configSelection) nextDirty.add('runtimeConfigId');
        const currentModel = modelOf(current);
        const draftModel = modelOf(now);
        if ((currentModel === undefined) !== (draftModel === undefined) ||
          (currentModel && draftModel &&
            (currentModel.providerId !== draftModel.providerId ||
              currentModel.modelId !== draftModel.modelId ||
              currentModel.variant !== draftModel.variant))) {
          nextDirty.add('model');
        }
        if (current.thinkingOverride !== now.thinkingOverride ||
          current.thinkingVariant !== now.thinkingVariant) {
          nextDirty.add('thinking');
        }
        setDirty(nextDirty);
        // Later edits already own the shared draft; never overwrite or clear it
        // from this submit's stale instance.
        setNotice(`已保存提交时的修订 ${next.revision}；你之后的编辑仍保留，未提交。`);
      }
      void resolve(next.revision);
    } catch (saveError) {
      if (!settled) completeObjectSave(token);
      setError(saveError instanceof Error ? saveError.message : String(saveError));
    } finally {
      setLocalBusy(false);
    }
  };

  const reload = async () => {
    try {
      const next = await chatApi.getRole(role.roleId);
      onChanged(next);
      setNotice(`已读取当前修订 ${next.revision}；你的未保存输入仍保留，请核对后再保存。`);
    } catch (reloadError) {
      setError(reloadError instanceof Error ? reloadError.message : String(reloadError));
    }
  };

  const selectedConfig = configs.find((config) => config.runtimeConfigId === configSelection);
  const linkedRuntime = selectedConfig === undefined
    ? undefined
    : runtimes.find((runtime) => runtime.runtimeId === selectedConfig.runtimeId);

  // Preferred-version upgrade strictly anchors to the SAVED role binding, never unsaved form draft.
  const savedConfig = configs.find((config) => config.runtimeConfigId === role.runtimeConfigId);
  const savedRuntime =
    savedConfig === undefined
      ? undefined
      : runtimes.find((runtime) => runtime.runtimeId === savedConfig.runtimeId);
  const savedBrandGroup =
    savedRuntime === undefined
      ? undefined
      : groupRuntimesByKind(
          runtimes.filter((item) => item.kind === savedRuntime.kind),
          runtimePreferences
        )[0];
  const preferredForSavedBrand =
    savedBrandGroup !== undefined &&
    savedRuntime !== undefined &&
    savedBrandGroup.preferred.runtimeId !== savedRuntime.runtimeId
      ? savedBrandGroup.preferred
      : undefined;
  const hasUnsavedConfigChange = configSelection !== (role.runtimeConfigId ?? '');
  const sharedByOtherRoles =
    savedConfig === undefined
      ? []
      : roles.filter(
          (candidate) =>
            !candidate.archived &&
            candidate.roleId !== role.roleId &&
            candidate.runtimeConfigId === savedConfig.runtimeConfigId
        );

  const recheckIdle = useCallback(async () => {
    const seq = ++idleCheckSeqRef.current;
    setIdleStatus('checking');
    const status = await checkRoleIdleLive(role.roleId);
    if (!mountedRef.current || seq !== idleCheckSeqRef.current) return status;
    setIdleStatus(status);
    return status;
  }, [role.roleId]);

  useEffect(() => {
    if (!savedConfig || savedConfig.archived || !preferredForSavedBrand) {
      return;
    }
    void recheckIdle();
  }, [
    preferredForSavedBrand?.runtimeId,
    recheckIdle,
    savedConfig?.archived,
    savedConfig?.runtimeConfigId
  ]);

  const effectiveProviderId = modelOverride
    ? providerId.trim() || undefined
    : selectedConfig?.model?.providerId;
  const providerCredentialSummary = filterCredentialsForProvider(
    credentials.filter((credential) => credential.source !== 'native_account'),
    effectiveProviderId
  );

  const switchToPreferredRuntime = async () => {
    if (
      hasUnsavedConfigChange ||
      !savedConfig ||
      savedConfig.archived ||
      !preferredForSavedBrand ||
      switchPreferredBusy ||
      busy
    ) {
      return;
    }
    const token = beginObjectSave(key);
    if (token === null) {
      setError('保存或切换正在进行中，请稍候。');
      return;
    }
    let settled = false;
    setSwitchPreferredBusy(true);
    setError(null);
    setNotice(null);
    try {
      // Front-end two-stage pre-write verification + optimistic revision concurrency protection:
      // Stage 1 completes the slower idle probe first; Stage 2 then reads live role binding/revision
      // and runtime config right before mutating so a binding change during the idle wait cannot
      // slip past with a stale roles snapshot (does not claim cross-client transaction atomicity).
      const liveIdle = await checkRoleIdleLive(role.roleId);
      if (!mountedRef.current) return;
      setIdleStatus(liveIdle);
      if (liveIdle !== 'idle') {
        setError(
          '当前智能体存在进行中或待处理的工作（或空闲状态未确认），请待空闲后再切换运行时版本。'
        );
        return;
      }

      const [liveRoles, liveConfig] = await Promise.all([
        chatApi.listRoles(true).catch(() => null),
        chatApi.getRuntimeConfig(savedConfig.runtimeConfigId).catch(() => null)
      ]);
      if (!mountedRef.current) return;

      if (latest.current.configSelection !== (role.runtimeConfigId ?? '')) {
        setError('运行配置草稿已修改，请先保存或放弃更改后再切换运行时版本。');
        return;
      }
      if (liveRoles === null) {
        setError('无法确认当前智能体与运行配置的最新绑定状态，已阻止写入；请稍后重试。');
        return;
      }
      const liveSelf = liveRoles.find((candidate) => candidate.roleId === role.roleId);
      if (
        liveSelf === undefined ||
        liveSelf.archived ||
        liveSelf.runtimeConfigId !== savedConfig.runtimeConfigId ||
        liveSelf.revision !== role.revision
      ) {
        if (liveSelf !== undefined) onChanged(liveSelf);
        setError('当前智能体绑定或修订已变更，已刷新最新状态，请核对后再试。');
        return;
      }
      if (liveConfig === null) {
        setError('无法读取当前运行配置的最新修订，已阻止写入；请稍后重试。');
        return;
      }
      if (liveConfig.archived) {
        onConfigChanged?.(liveConfig);
        setError('当前运行配置已归档，无法切换运行时版本。');
        return;
      }
      if (liveConfig.runtimeId === preferredForSavedBrand.runtimeId) {
        onConfigChanged?.(liveConfig);
        setNotice('当前运行配置已指向本机首选版本。');
        return;
      }
      if (liveConfig.runtimeId !== savedConfig.runtimeId) {
        onConfigChanged?.(liveConfig);
        setError('当前运行配置的运行时绑定已变更，已刷新最新状态，请核对后再试。');
        return;
      }

      const liveShared = liveRoles.filter(
        (candidate) =>
          !candidate.archived &&
          candidate.roleId !== role.roleId &&
          candidate.runtimeConfigId === liveConfig.runtimeConfigId
      );

      if (liveShared.length === 0) {
        const updated = await chatApi.updateRuntimeConfig(
          liveConfig.runtimeConfigId,
          liveConfig.revision,
          { runtimeId: preferredForSavedBrand.runtimeId }
        );
        if (!mountedRef.current) return;
        onConfigChanged?.(updated);
        setNotice(
          `运行配置已切换至本机首选版本 ${formatRuntimeVersion(preferredForSavedBrand.version)}（${classifyInstallationOrigin(preferredForSavedBrand.executablePath).label}）。`
        );
        void resolve(liveSelf.revision);
      } else {
        const clonedName = `${liveSelf.name || liveConfig.name || '智能体'} · ${runtimeDisplayName(preferredForSavedBrand.kind, preferredForSavedBrand.brand)} ${formatRuntimeVersion(preferredForSavedBrand.version)}`.slice(
          0,
          200
        );
        const created = await chatApi.createRuntimeConfig({
          name: clonedName,
          description: liveConfig.description,
          runtimeId: preferredForSavedBrand.runtimeId,
          ...(liveConfig.model === undefined ? {} : { model: liveConfig.model }),
          ...(liveConfig.thinking === undefined ? {} : { thinking: liveConfig.thinking }),
          ...(liveConfig.authSource === undefined ? {} : { authSource: liveConfig.authSource }),
          ...(liveConfig.credentialIds.length > 0
            ? { credentialIds: [...liveConfig.credentialIds] }
            : {}),
          ...(liveConfig.nativeDefaults === undefined
            ? {}
            : { nativeDefaults: liveConfig.nativeDefaults })
        });
        if (!mountedRef.current) return;
        onConfigChanged?.(created);
        try {
          const updatedRole = await chatApi.updateRole(liveSelf.roleId, liveSelf.revision, {
            runtimeConfigId: created.runtimeConfigId
          });
          if (!mountedRef.current) return;
          onChanged(updatedRole);
          const settlement = completeObjectSave(token);
          settled = true;
          if (!settlement.editedSince) {
            setConfigSelection(created.runtimeConfigId);
          }
          setNotice(
            `已为本智能体创建独立运行配置并切换至本机首选版本 ${formatRuntimeVersion(preferredForSavedBrand.version)}（${classifyInstallationOrigin(preferredForSavedBrand.executablePath).label}）；共享原配置的其它智能体不受影响。`
          );
          void resolve(updatedRole.revision);
        } catch (roleUpdateError) {
          if (!mountedRef.current) return;
          setError(
            `已创建独立运行配置「${created.name}」，但更新本智能体绑定失败：${roleUpdateError instanceof Error ? roleUpdateError.message : String(roleUpdateError)}（原共享配置未被修改）。`
          );
        }
      }
    } catch (switchError) {
      if (!mountedRef.current) return;
      setError(switchError instanceof Error ? switchError.message : String(switchError));
    } finally {
      if (!settled) completeObjectSave(token);
      if (mountedRef.current) setSwitchPreferredBusy(false);
    }
  };
  const configChanged = configSelection !== (role.runtimeConfigId ?? '');
  const showOverrideNotice =
    configChanged && modelOverride && configNoticeFor !== configSelection;
  const inspectionModel = modelOf({ modelOverride, providerId, modelId, variant });
  const inspectionThinking = thinkingOf({ thinkingOverride, thinkingVariant });
  const inspectionKey = [
    selectedConfig?.runtimeId ?? '',
    inspectionModel?.providerId ?? '',
    inspectionModel?.modelId ?? '',
    inspectionModel?.variant ?? '',
    inspectionThinking?.variant ?? ''
  ].join('|');

  return (
    <div className="settings-layout">
      <div className="settings-layout__main">
        {error ? <ErrorNotice message={error} /> : null}
        {notice ? <p className="config-success" role="status">{notice}</p> : null}

        <SettingsCard title="身份" description="角色名称与说明只影响本角色，不改共用运行配置。">
          <SettingsRow label="名称" hint="最多 200 字符">
            <input
              aria-label="名称"
              value={name}
              maxLength={200}
              onChange={(event) => {
                bumpObjectEditVersion(key);
                setName(event.target.value);
                const nextDirty = new Set(dirty).add('name');
                setDirty(nextDirty);
                saveDraft(nextDirty, { ...value, name: event.target.value });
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
                bumpObjectEditVersion(key);
                setDescription(event.target.value);
                const nextDirty = new Set(dirty).add('description');
                setDirty(nextDirty);
                saveDraft(nextDirty, { ...value, description: event.target.value });
              }}
            />
          </SettingsRow>
        </SettingsCard>

        <SettingsCard
          title="运行配置"
          description="角色可以跟随运行配置，也可以保留自己的模型/思考覆盖。字段各自独立。"
        >
          <SettingsRow label="运行配置" hint="切换不会自动改写模型或思考覆盖">
            <select
              aria-label="角色运行配置"
              value={configSelection}
              onChange={(event) => changeConfig(event.target.value)}
            >
              <option value="">不关联（缺少运行配置）</option>
              {configs.map((config) => (
                <option key={config.runtimeConfigId} value={config.runtimeConfigId}>
                  {config.name || config.runtimeConfigId}
                  {config.archived ? '（已归档）' : ''}
                </option>
              ))}
            </select>
          </SettingsRow>
          {selectedConfig ? (
            <>
              <SettingsRow label="关联 Runtime">
                <div>
                  <span className="config-readonly">
                    {linkedRuntime
                      ? `${runtimeDisplayName(linkedRuntime.kind, linkedRuntime.brand)} · ${formatRuntimeVersion(linkedRuntime.version)} · ${classifyInstallationOrigin(linkedRuntime.executablePath).label} · ${selectedConfig.missing.length === 0 ? '配置完整' : '待补配置'}`
                      : '运行配置引用的 Runtime 未找到'}
                  </span>
                  {linkedRuntime ? (
                    <p className="runtime-capability-strip">
                      {summarizeRuntimeCapabilities(linkedRuntime)}
                    </p>
                  ) : null}
                  {savedRuntime && preferredForSavedBrand && savedConfig && !savedConfig.archived ? (
                    <div className="config-notice" role="status" style={{ marginTop: 8 }}>
                      <span>
                        {hasUnsavedConfigChange
                          ? '请先保存或放弃运行配置更改后再切换运行时版本。'
                          : idleStatus === 'busy' || idleStatus === 'unconfirmed'
                            ? '当前智能体存在进行中或待处理的工作（或空闲状态未确认），请待空闲后再切换运行时版本。'
                            : sharedByOtherRoles.length > 0
                              ? `当前运行配置被其它智能体共享，切换将为本智能体创建独立运行配置并绑定首选版本 ${formatRuntimeVersion(preferredForSavedBrand.version)}（${classifyInstallationOrigin(preferredForSavedBrand.executablePath).label}）。`
                              : `当前绑定 ${formatRuntimeVersion(savedRuntime.version)}（${classifyInstallationOrigin(savedRuntime.executablePath).label}），本机首选为 ${formatRuntimeVersion(preferredForSavedBrand.version)}（${classifyInstallationOrigin(preferredForSavedBrand.executablePath).label}）`}
                      </span>
                      {!hasUnsavedConfigChange &&
                      (idleStatus === 'busy' || idleStatus === 'unconfirmed') ? (
                        <button
                          type="button"
                          className="quiet-button"
                          onClick={() => void recheckIdle()}
                          disabled={busy}
                        >
                          重新核验空闲状态
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="quiet-button"
                        onClick={() => void switchToPreferredRuntime()}
                        disabled={
                          switchPreferredBusy ||
                          busy ||
                          hasUnsavedConfigChange ||
                          idleStatus !== 'idle'
                        }
                      >
                        {switchPreferredBusy
                          ? '切换中…'
                          : idleStatus === 'checking'
                            ? '核验空闲态…'
                            : sharedByOtherRoles.length > 0
                              ? '为本智能体切换至首选版本'
                              : '切换至首选版本'}
                      </button>
                    </div>
                  ) : null}
                </div>
              </SettingsRow>
              <SettingsRow label="认证模式">
                <div>
                  <StatusBadge
                    tone={
                      selectedConfig.authSource === 'native_current'
                        ? 'complete'
                        : selectedConfig.authSource === 'workbench_credential'
                          ? 'neutral'
                          : 'attention'
                    }
                  >
                    {selectedConfig.authSource === 'native_current'
                      ? '沿用 CLI 本机登录'
                      : selectedConfig.authSource === 'workbench_credential'
                        ? '消费工作台 API Key'
                        : '跟随运行配置旧版凭据'}
                  </StatusBadge>
                  {selectedConfig.authSource === 'workbench_credential' &&
                  effectiveProviderId &&
                  providerCredentialSummary.hiddenCount > 0 ? (
                    <p className="config-footnote" style={{ marginTop: 6 }}>
                      已按 {effectiveProviderId} 过滤，共隐藏 {providerCredentialSummary.hiddenCount}{' '}
                      个其它供应商密钥。
                      {onOpenConnections ? (
                        <>
                          {' '}
                          <button
                            type="button"
                            className="config-link"
                            onClick={onOpenConnections}
                          >
                            管理连接与凭据
                          </button>
                        </>
                      ) : null}
                    </p>
                  ) : null}
                </div>
              </SettingsRow>
            </>
          ) : null}
          {showOverrideNotice ? (
            <div className="config-notice config-notice--attention" role="status">
              <AlertTriangle size={15} aria-hidden="true" />
              <span>
                已切换到另一个运行配置；当前模型覆盖仍保留。新配置下是否兼容尚未核验。
              </span>
              <button
                type="button"
                className="quiet-button"
                onClick={() => setConfigNoticeFor(configSelection)}
              >
                保留覆盖
              </button>
              <button
                type="button"
                className="quiet-button"
                onClick={() => {
                  bumpObjectEditVersion(key);
                  setModelOverride(false);
                  const nextDirty = new Set(dirty).add('model');
                  setDirty(nextDirty);
                  saveDraft(nextDirty, { ...value, modelOverride: false, configSelection });
                  setConfigNoticeFor(configSelection);
                }}
              >
                清除覆盖
              </button>
            </div>
          ) : null}
        </SettingsCard>

        <SettingsCard
          title="模型与思考"
          description="显式覆盖会写入角色修订；取消覆盖会清除该字段，让保存后的角色跟随运行配置。"
        >
          <SettingsRow label="模型覆盖">
            <label className="config-check">
              <input
                type="checkbox"
                checked={modelOverride}
                onChange={(event) => {
                  bumpObjectEditVersion(key);
                  setModelOverride(event.target.checked);
                  const nextDirty = new Set(dirty).add('model');
                  setDirty(nextDirty);
                  saveDraft(nextDirty, { ...value, modelOverride: event.target.checked });
                }}
              />
              <span>显式覆盖模型（不使用运行配置的模型）</span>
            </label>
          </SettingsRow>
          {modelOverride ? (
            <div className="config-form config-form--grid">
              <label className="field">
                <span>Provider</span>
                <input
                  value={providerId}
                  onChange={(event) => {
                    bumpObjectEditVersion(key);
                    setProviderId(event.target.value);
                    const nextDirty = new Set(dirty).add('model');
                    setDirty(nextDirty);
                    saveDraft(nextDirty, { ...value, providerId: event.target.value });
                  }}
                  placeholder="例如 opencode-go"
                  spellCheck={false}
                />
              </label>
              <label className="field">
                <span>Model</span>
                <input
                  value={modelId}
                  onChange={(event) => {
                    bumpObjectEditVersion(key);
                    setModelId(event.target.value);
                    const nextDirty = new Set(dirty).add('model');
                    setDirty(nextDirty);
                    saveDraft(nextDirty, { ...value, modelId: event.target.value });
                  }}
                  placeholder="例如 deepseek-v4.1-flash"
                  spellCheck={false}
                />
              </label>
              <label className="field">
                <span>Variant（可选）</span>
                <input
                  value={variant}
                  onChange={(event) => {
                    bumpObjectEditVersion(key);
                    setVariant(event.target.value);
                    const nextDirty = new Set(dirty).add('model');
                    setDirty(nextDirty);
                    saveDraft(nextDirty, { ...value, variant: event.target.value });
                  }}
                  placeholder="例如 max"
                  spellCheck={false}
                />
              </label>
            </div>
          ) : (
            <SettingsRow label="保存行为">
              <span className="config-readonly">模型字段将保持跟随运行配置（不在本角色写 override）。</span>
            </SettingsRow>
          )}

          <SettingsRow label="思考覆盖">
            <label className="config-check">
              <input
                type="checkbox"
                checked={thinkingOverride}
                onChange={(event) => {
                  bumpObjectEditVersion(key);
                  setThinkingOverride(event.target.checked);
                  const nextDirty = new Set(dirty).add('thinking');
                  setDirty(nextDirty);
                  saveDraft(nextDirty, { ...value, thinkingOverride: event.target.checked });
                }}
              />
              <span>显式覆盖思考 variant</span>
            </label>
          </SettingsRow>
          {thinkingOverride ? (
            <div className="config-form config-form--grid">
              <label className="field">
                <span>Thinking variant</span>
                <input
                  value={thinkingVariant}
                  onChange={(event) => {
                    bumpObjectEditVersion(key);
                    setThinkingVariant(event.target.value);
                    const nextDirty = new Set(dirty).add('thinking');
                    setDirty(nextDirty);
                    saveDraft(nextDirty, { ...value, thinkingVariant: event.target.value });
                  }}
                  placeholder="例如 max"
                  spellCheck={false}
                />
              </label>
            </div>
          ) : null}
        </SettingsCard>

        <ModelInspectionCard
          key={inspectionKey}
          runtimeId={selectedConfig?.runtimeId}
          scopeId={role.roleId}
          credentials={credentials}
          initialModel={inspectionModel}
          initialThinking={inspectionThinking?.variant}
        />

        <div className="config-actions config-actions--sticky">
          <span className="config-dirty-note" role="status">
            {dirty.size === 0 ? '没有未保存修改' : `未保存字段：${dirtyList.map(fieldLabel).join('、')}`}
          </span>
          <button
            type="button"
            className="quiet-button"
            onClick={() => {
              const next = formFromRole(role);
              setName(next.name);
              setDescription(next.description);
              setConfigSelection(next.configSelection);
              setModelOverride(next.modelOverride);
              setProviderId(next.providerId);
              setModelId(next.modelId);
              setVariant(next.variant);
              setThinkingOverride(next.thinkingOverride);
              setThinkingVariant(next.thinkingVariant);
              setDirty(new Set());
              clearDraft(key);
              setError(null);
            }}
            disabled={busy || dirty.size === 0}
          >
            放弃未保存修改
          </button>
          <button type="button" className="primary-button" onClick={() => void save()} disabled={busy || dirty.size === 0}>
            {busy ? '正在保存…' : '保存角色设置'}
          </button>
        </div>
      </div>

      <aside className="settings-layout__aside" aria-label="有效设置">
        <h2 className="config-section__title">有效设置</h2>
        <p className="config-section__hint">来自已保存修订的公开 resolve；未保存表单不算有效运行值。</p>
        {resolveLoading ? (
          <p role="status">正在读取有效设置…</p>
        ) : resolveError ? (
          <ErrorNotice message={`有效设置未核验：${resolveError}`} onRetry={() => void resolve(role.revision)} />
        ) : resolution ? (
          <dl className="config-facts">
            <div>
              <dt>模型</dt>
              <dd>{modelLabel(resolution.settings.model)}</dd>
            </div>
            <div>
              <dt>模型来源</dt>
              <dd>{sourceLabel(resolution.fieldSources.model)}</dd>
            </div>
            <div>
              <dt>思考</dt>
              <dd>{resolution.settings.thinking?.variant ?? '未提供'}</dd>
            </div>
            <div>
              <dt>思考来源</dt>
              <dd>{sourceLabel(resolution.fieldSources.thinking)}</dd>
            </div>
            <div>
              <dt>认证来源</dt>
              <dd>
                {resolution.settings.authSource === 'native_current'
                  ? 'Runtime 本机当前 Provider/账号'
                  : resolution.settings.authSource === 'workbench_credential'
                    ? '工作台凭据'
                    : '旧版配置（未声明）'}
              </dd>
            </div>
            <div>
              <dt>凭据引用</dt>
              <dd>{resolution.settings.credentialIds?.length ?? 0} 个</dd>
            </div>
            <div>
              <dt>可运行</dt>
              <dd>
                <StatusBadge tone={resolution.runnable ? 'complete' : 'attention'}>
                  {resolution.runnable ? '配置完整' : '待补配置'}
                </StatusBadge>
              </dd>
            </div>
          </dl>
        ) : null}
        {role.missing.length > 0 ? (
          <div className="config-missing" role="status">
            <strong>当前修订缺少</strong>
            <span>{role.missing.map(missingLabel).join('、')}</span>
          </div>
        ) : null}
        <button type="button" className="quiet-button" onClick={() => void reload()}>
          <RefreshCw size={13} aria-hidden="true" />
          重新读取当前修订
        </button>
        <p className="config-footnote">
          保存与选择配置不会调用模型或读取凭据。模型检查只在下方卡片显式点击后发生。
        </p>
      </aside>
    </div>
  );
}

function fieldLabel(field: Field): string {
  const labels: Record<Field, string> = {
    name: '名称',
    description: '说明',
    runtimeConfigId: '运行配置',
    model: '模型',
    thinking: '思考'
  };
  return labels[field];
}

function sourceLabel(source: string | undefined): string {
  const labels: Record<string, string> = {
    control: '显式控制值',
    'chat-override': '聊天覆盖',
    role: '角色覆盖',
    'runtime-config': '运行配置',
    'native-default': '原生默认值',
    unresolved: '未解析'
  };
  return source === undefined ? '未提供' : labels[source] ?? source;
}
