import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Sparkles, Wand2 } from 'lucide-react';

import type {
  CredentialSummary,
  ModelSelection,
  ResourceRef,
  ResourceSummary,
  RoleSummary,
  RuntimeConfigSummary,
  RuntimeDiscoveryResult,
  RuntimeInstallation,
  RuntimeNativeStatus
} from '../chat/types.js';
import { ApiError, chatApi } from '../../shared/api/client.js';
import { Dialog } from '../../shared/ui/Dialog.js';
import {
  CREATE_AGENT_TASK_KEY,
  clearCreateAgentSession,
  patchCreateAgentSave,
  readCreateAgentSave
} from './createAgentSession.js';
import { beginObjectSave, completeObjectSave } from '../../app/objectSave.js';
import { pickDefaultRuntimeModel } from './RuntimeModelSelectors.js';
import { buildRuntimeBrandGroups } from './RuntimeModelSelectors.js';
import { QuickCreateAgentPane } from './QuickCreateAgentPane.js';
import { AiBuilderAgentPane } from './AiBuilderAgentPane.js';
import { HostSkillsImportDialog } from './HostSkillsImportDialog.js';
import { EMPTY_AGENT_DRAFT, type AgentCreateDraft, type AgentDraftPatch } from './agentCreateTypes.js';

export interface RoleCreatedOptions {
  readonly startChat?: boolean;
  readonly config?: RuntimeConfigSummary;
}

type CreateMode = 'quick' | 'ai';

interface NewAgentDialogProps {
  readonly template?: RoleSummary | null;
  readonly initialRuntimeId?: string;
  readonly initialModel?: ModelSelection;
  readonly configs?: readonly RuntimeConfigSummary[];
  readonly runtimes: readonly RuntimeInstallation[];
  readonly runtimePreferences?: Readonly<Record<string, string>>;
  readonly runtimeStatuses?: Readonly<Record<string, RuntimeNativeStatus>>;
  readonly onRuntimeStatusUpdated?: (status: RuntimeNativeStatus) => void;
  readonly resources?: readonly ResourceSummary[];
  readonly discovery: RuntimeDiscoveryResult | null;
  readonly discoveryLoading: boolean;
  readonly discoveryError: string | null;
  readonly credentials: readonly CredentialSummary[];
  readonly onClose: () => void;
  readonly onCreated: (role: RoleSummary, options?: RoleCreatedOptions) => void;
  readonly onRefreshDiscovery: () => void;
  readonly onRuntimeRegistered: (runtime: RuntimeInstallation) => void;
  readonly onOpenConnections: () => void;
  readonly onOpenRuntimes: () => void;
  readonly onReloadResources?: () => void;
}

function draftFromTemplate(
  template: RoleSummary | null | undefined,
  configs: readonly RuntimeConfigSummary[],
  resources: readonly ResourceSummary[],
  initialRuntimeId: string | undefined,
  initialModel: ModelSelection | undefined
): { readonly draft: AgentCreateDraft; readonly nonSkillRefs: readonly ResourceRef[] } {
  if (template === null || template === undefined) {
    return {
      draft: {
        ...EMPTY_AGENT_DRAFT,
        ...(initialRuntimeId === undefined ? {} : { runtimeId: initialRuntimeId }),
        ...(initialModel === undefined
          ? {}
          : { providerId: initialModel.providerId, modelId: initialModel.modelId })
      },
      nonSkillRefs: []
    };
  }
  const config = configs.find(
    (item) => item.runtimeConfigId === template.runtimeConfigId
  );
  const model = template.model ?? config?.model ?? config?.nativeDefaults?.model;
  const effort =
    template.thinking?.variant ??
    config?.thinking?.variant ??
    config?.nativeDefaults?.thinking?.variant ??
    '';
  const skillIds: string[] = [];
  const nonSkillRefs: ResourceRef[] = [];
  for (const ref of template.resources) {
    const resource = resources.find((item) => item.resourceId === ref.resourceId);
    if (resource === undefined) continue;
    if (resource.archived) continue;
    // Never clone another role's private resource: ownership must be shared.
    if (resource.ownership?.kind === 'role') continue;
    if (resource.kind === 'skill') {
      skillIds.push(resource.resourceId);
    } else {
      nonSkillRefs.push({ resourceId: ref.resourceId, revision: ref.revision });
    }
  }
  return {
    draft: {
      name: `${template.name || '智能体'} 副本`,
      description: template.description,
      avatar: template.avatar,
      instructions: template.instructions,
      runtimeId: config?.runtimeId ?? '',
      providerId: model?.providerId ?? '',
      modelId: model?.modelId ?? '',
      effort,
      ...(template.permissionMode === undefined ? {} : { permissionMode: template.permissionMode }),
      skillIds
    },
    nonSkillRefs
  };
}

export function NewAgentDialog({
  template = null,
  initialRuntimeId,
  initialModel,
  configs = [],
  runtimes,
  runtimePreferences = {},
  runtimeStatuses = {},
  onRuntimeStatusUpdated,
  resources = [],
  discovery,
  discoveryLoading: _discoveryLoading,
  discoveryError,
  onClose,
  onCreated,
  onRefreshDiscovery: _onRefreshDiscovery,
  onRuntimeRegistered,
  onOpenConnections,
  onOpenRuntimes,
  onReloadResources
}: NewAgentDialogProps) {
  const initial = useMemo(
    () => draftFromTemplate(template, configs, resources, initialRuntimeId, initialModel),
    // Template identity only changes when the dialog is reopened for another role.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    []
  );
  const [draft, setDraft] = useState<AgentCreateDraft>(initial.draft);
  const [templateNonSkillRefs] = useState<readonly ResourceRef[]>(initial.nonSkillRefs);
  const [mode, setMode] = useState<CreateMode>('quick');
  const [localStatuses, setLocalStatuses] = useState<
    Readonly<Record<string, RuntimeNativeStatus>>
  >({});
  const [registeredRuntimes, setRegisteredRuntimes] = useState<
    readonly RuntimeInstallation[]
  >([]);
  const [registeringKey, setRegisteringKey] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [writeUncertain, setWriteUncertain] = useState<'config' | 'role' | null>(
    () => readCreateAgentSave()?.writeUncertain ?? null
  );
  const [importOpen, setImportOpen] = useState(false);
  const requestedStatuses = useRef<Set<string>>(new Set());
  const createdConfigRef = useRef<RuntimeConfigSummary | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const savedConfigId = readCreateAgentSave()?.createdConfigId;
    if (savedConfigId === null || savedConfigId === undefined) return;
    if (createdConfigRef.current !== null) return;
    void chatApi
      .getRuntimeConfig(savedConfigId)
      .then((config) => {
        if (
          mountedRef.current &&
          readCreateAgentSave()?.createdConfigId === savedConfigId
        ) {
          createdConfigRef.current = config;
        }
      })
      .catch(() => undefined);
  }, []);

  const statuses = useMemo(
    () => ({ ...runtimeStatuses, ...localStatuses }),
    [localStatuses, runtimeStatuses]
  );
  const availableRuntimes = useMemo(() => {
    const merged = new Map(runtimes.map((runtime) => [runtime.runtimeId, runtime]));
    for (const runtime of registeredRuntimes) merged.set(runtime.runtimeId, runtime);
    return [...merged.values()];
  }, [registeredRuntimes, runtimes]);

  const updateDraft = useCallback((patch: AgentDraftPatch) => {
    setDraft((current) => ({ ...current, ...patch }));
  }, []);

  const refreshStatus = useCallback(
    (runtimeId: string) => {
      if (runtimeId === '') return;
      requestedStatuses.current.add(runtimeId);
      void chatApi
        .nativeStatus(runtimeId, undefined, { refresh: true })
        .then((status) => {
          if (!mountedRef.current) return;
          setLocalStatuses((current) => ({ ...current, [runtimeId]: status }));
          onRuntimeStatusUpdated?.(status);
        })
        .catch(() => undefined);
    },
    [onRuntimeStatusUpdated]
  );

  const selectedStatus = useMemo(() => {
    if (draft.runtimeId === '') return undefined;
    const raw = statuses[draft.runtimeId];
    if (raw === undefined) return undefined;
    const runtime = availableRuntimes.find((item) => item.runtimeId === draft.runtimeId);
    if (runtime === undefined) return raw;
    return raw.executablePath === runtime.executablePath &&
      raw.executableVersion === runtime.version
      ? raw
      : undefined;
  }, [availableRuntimes, draft.runtimeId, statuses]);

  useEffect(() => {
    if (draft.runtimeId !== '' || availableRuntimes.length === 0) return;
    const { brandGroups } = buildRuntimeBrandGroups(
      availableRuntimes,
      runtimePreferences,
      discovery
    );
    const preferences = brandGroups
      .map((group) => group.preferred.runtimeId)
      .map((runtimeId) =>
        runtimeId === undefined
          ? undefined
          : availableRuntimes.find((runtime) => runtime.runtimeId === runtimeId)
      )
      .filter((runtime): runtime is RuntimeInstallation => runtime !== undefined);
    const candidates =
      preferences.length > 0 ? preferences : [...availableRuntimes];
    const ready = candidates.find((runtime) => {
      const status = statuses[runtime.runtimeId];
      return status?.auth?.status === 'present' && status.models.length > 0;
    });
    const chosen = ready ?? candidates[0]!;
    updateDraft({
      runtimeId: chosen.runtimeId,
      providerId: '',
      modelId: '',
      effort: '',
      permissionMode: undefined
    });
  }, [
    availableRuntimes,
    discovery,
    draft.runtimeId,
    runtimePreferences,
    statuses,
    updateDraft
  ]);

  useEffect(() => {
    if (draft.runtimeId === '') return;
    if (selectedStatus !== undefined && selectedStatus.models.length > 0) return;
    if (requestedStatuses.current.has(draft.runtimeId)) return;
    refreshStatus(draft.runtimeId);
  }, [draft.runtimeId, refreshStatus, selectedStatus]);

  useEffect(() => {
    if (selectedStatus === undefined || selectedStatus.models.length === 0) return;
    const hasCurrent = selectedStatus.models.some(
      (model) =>
        model.providerId === draft.providerId && model.modelId === draft.modelId
    );
    if (hasCurrent) return;
    const picked = pickDefaultRuntimeModel(selectedStatus.models);
    if (picked.model === undefined) return;
    updateDraft({
      providerId: picked.providerId,
      modelId: picked.model.modelId,
      effort: picked.effort
    });
  }, [draft.modelId, draft.providerId, selectedStatus, updateDraft]);

  const selectRuntime = async (option: {
    readonly key: string;
    readonly kind: string;
    readonly path: string;
    readonly runtimeId?: string;
    readonly registered: boolean;
  }) => {
    setError(null);
    if (option.registered && option.runtimeId !== undefined) {
      updateDraft({
        runtimeId: option.runtimeId,
        providerId: '',
        modelId: '',
        effort: '',
        permissionMode: undefined
      });
      return;
    }
    setRegisteringKey(option.key);
    try {
      const runtime = await chatApi.registerRuntime(option.path, option.kind);
      setRegisteredRuntimes((current) =>
        current.some((item) => item.runtimeId === runtime.runtimeId)
          ? current
          : [...current, runtime]
      );
      onRuntimeRegistered(runtime);
      updateDraft({
        runtimeId: runtime.runtimeId,
        providerId: '',
        modelId: '',
        effort: '',
        permissionMode: undefined
      });
    } catch (registerError) {
      setError(
        registerError instanceof Error ? registerError.message : String(registerError)
      );
    } finally {
      setRegisteringKey(null);
    }
  };

  const submit = async (startChat: boolean) => {
    if (busy || writeUncertain !== null) return;
    if (draft.name.trim() === '') {
      setError('请填写智能体名称。');
      return;
    }
    const runtime = availableRuntimes.find((item) => item.runtimeId === draft.runtimeId);
    if (runtime === undefined) {
      setError('请选择并登记一个本机运行环境。');
      return;
    }
    const status = statuses[runtime.runtimeId];
    const chosenModel =
      draft.providerId !== '' && draft.modelId !== ''
        ? { providerId: draft.providerId, modelId: draft.modelId }
        : status !== undefined && status.models.length > 0
          ? (() => {
              const picked = pickDefaultRuntimeModel(status.models);
              return picked.model === undefined
                ? null
                : { providerId: picked.providerId, modelId: picked.model.modelId };
            })()
          : null;
    if (startChat && chosenModel === null) {
      setError('还没有可用模型；可以先点「仅创建」，稍后补齐登录与模型。');
      return;
    }
    const token = beginObjectSave(CREATE_AGENT_TASK_KEY);
    if (token === null) return;
    setBusy(true);
    setError(null);
    patchCreateAgentSave({ error: null, notice: null, roleId: null, roleName: null });
    try {
      let config = createdConfigRef.current;
      if (config === null) {
        config = await chatApi.createRuntimeConfig({
          name: draft.name.trim(),
          description: draft.description.trim(),
          runtimeId: runtime.runtimeId,
          ...(chosenModel === null ? {} : { model: chosenModel }),
          authSource: 'native_current',
          ...(draft.effort.trim() === '' || chosenModel === null
            ? {}
            : { thinking: { variant: draft.effort.trim() } })
        });
        createdConfigRef.current = config;
        patchCreateAgentSave({ createdConfigId: config.runtimeConfigId });
      }
      const skillRefs = draft.skillIds
        .map((id) => resources.find((resource) => resource.resourceId === id))
        .filter((resource): resource is ResourceSummary => resource !== undefined)
        .map((resource) => ({
          resourceId: resource.resourceId,
          revision: resource.revision
        }));
      const mergedRefs = new Map<string, ResourceRef>();
      for (const ref of [...templateNonSkillRefs, ...skillRefs]) {
        const current = mergedRefs.get(ref.resourceId);
        if (current === undefined || ref.revision > current.revision) {
          mergedRefs.set(ref.resourceId, ref);
        }
      }
      const role = await chatApi.createRole({
        name: draft.name.trim(),
        description: draft.description.trim(),
        ...(draft.avatar === undefined ? {} : { avatar: draft.avatar }),
        instructions: draft.instructions.trim(),
        runtimeConfigId: config.runtimeConfigId,
        ...(draft.permissionMode === undefined || draft.permissionMode === 'inherit'
          ? {}
          : { permissionMode: draft.permissionMode }),
        ...(mergedRefs.size === 0 ? {} : { resources: [...mergedRefs.values()] })
      });
      patchCreateAgentSave({ roleId: role.roleId, roleName: role.name, error: null });
      if (mountedRef.current) {
        clearCreateAgentSession();
        onCreated(role, { startChat, config });
      }
    } catch (submitError) {
      const definiteRejection =
        submitError instanceof ApiError &&
        submitError.status >= 400 &&
        submitError.status < 500;
      if (definiteRejection) {
        const message =
          submitError instanceof Error ? submitError.message : String(submitError);
        setError(message);
        patchCreateAgentSave({ error: message });
      } else {
        const uncertain = createdConfigRef.current === null ? 'config' : 'role';
        setWriteUncertain(uncertain);
        const message =
          uncertain === 'config'
            ? '运行配置写入结果未确认；请先核对运行配置目录，再以新意图重试。'
            : '角色写入结果未确认；运行配置已创建并会复用，但角色不能自动重建。';
        setError(message);
        patchCreateAgentSave({ writeUncertain: uncertain, error: message });
      }
    } finally {
      completeObjectSave(token);
      if (mountedRef.current) setBusy(false);
    }
  };

  const modeDisabled = busy || writeUncertain !== null;
  const readyModel =
    draft.modelId !== '' ||
    (selectedStatus !== undefined && selectedStatus.models.length > 0);
  const readyBase =
    draft.name.trim() !== '' && draft.runtimeId !== '' && writeUncertain === null;
  const readyToCreate = readyBase;
  const readyToChat = readyBase && readyModel;

  return (
    <Dialog
      title={template === null ? '新建智能体' : '复制智能体'}
      description={
        template === null
          ? '快速填写关键信息即可开始对话；也可以让 AI 边聊边配置。'
          : `将以「${template.name || '未命名智能体'}」为模板复制一份新智能体。`
      }
      onClose={busy ? () => undefined : onClose}
      busy={busy}
      className={`agent-create-dialog agent-create-dialog--${mode}`}
      footer={
        <>
          {writeUncertain !== null ? (
            <span className="config-warning" role="status">
              上次写入结果未确认，已锁住同一个创建动作。
            </span>
          ) : null}
          <button type="button" className="quiet-button" onClick={onClose} disabled={busy}>
            取消
          </button>
          <button
            type="button"
            className="secondary-button"
            disabled={busy || !readyToCreate}
            onClick={() => void submit(false)}
          >
            仅创建
          </button>
          <button
            type="button"
            className="primary-button"
            disabled={busy || !readyToChat}
            title={readyBase && !readyModel ? '需要可用的模型才能直接开始对话；可先仅创建' : undefined}
            onClick={() => void submit(true)}
          >
            {busy ? '正在创建…' : '创建并开始对话'}
          </button>
        </>
      }
    >
      <div className="agent-create-mode" role="tablist" aria-label="创建方式">
        <button
          type="button"
          role="tab"
          aria-selected={mode === 'quick'}
          disabled={modeDisabled}
          onClick={() => setMode('quick')}
        >
          快速创建
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={mode === 'ai'}
          disabled={modeDisabled}
          onClick={() => setMode('ai')}
        >
          <Wand2 size={14} aria-hidden="true" />
          AI 帮我创建
        </button>
        <span className="agent-create-mode__hint">
          {mode === 'quick' ? '约 10 秒即可开聊' : '左对话 · 右实时预览'}
        </span>
      </div>

      {discoveryError ? (
        <p className="config-subline" role="status">
          本机 CLI 发现暂不可用：{discoveryError}
        </p>
      ) : null}

      {mode === 'quick' ? (
        <QuickCreateAgentPane
          draft={draft}
          onChange={updateDraft}
          runtimes={availableRuntimes}
          runtimePreferences={runtimePreferences}
          runtimeStatuses={statuses}
          resources={resources}
          discovery={discovery}
          registeringRuntimeKey={registeringKey}
          onSelectRuntime={(option) => void selectRuntime(option)}
          onRefreshStatus={refreshStatus}
          {...(onReloadResources === undefined ? {} : { onOpenSkills: () => setImportOpen(true) })}
        />
      ) : (
        <AiBuilderAgentPane
          draft={draft}
          onChange={updateDraft}
          runtimes={availableRuntimes}
          runtimeStatuses={statuses}
          resources={resources}
          onRefreshStatus={refreshStatus}
          onSwitchToForm={() => setMode('quick')}
        />
      )}

      {error ? <p className="form-error" role="alert">{error}</p> : null}
      {writeUncertain !== null ? (
        <p className="config-warning" role="status">
          {writeUncertain === 'config'
            ? '运行配置写入结果未确认；请先核对运行配置目录，再以新意图重试。'
            : '角色写入结果未确认；运行配置已创建并会复用，但角色不能自动重建。'}
          <button
            type="button"
            className="quiet-button"
            onClick={() => {
              clearCreateAgentSession();
              createdConfigRef.current = null;
              setWriteUncertain(null);
              setError(null);
            }}
          >
            我已核对目录，重新开始创建
          </button>
        </p>
      ) : null}
      <p className="config-footnote">
        <Sparkles size={12} aria-hidden="true" />
        {template === null
          ? '「创建并开始对话」会直接进入新会话（发消息前不调用模型）；「仅创建」只保存智能体。'
          : '名称、简介、指令、运行环境与已绑定能力都会复制到新智能体。'}
      </p>

      {availableRuntimes.length === 0 ? (
        <div className="agent-create-management" role="group" aria-label="相关管理页面">
          <button type="button" className="quiet-button" onClick={onOpenConnections}>
            连接与凭据
          </button>
          <button type="button" className="quiet-button" onClick={onOpenRuntimes}>
            运行环境
          </button>
        </div>
      ) : null}

      {importOpen ? (
        <HostSkillsImportDialog
          onClose={() => setImportOpen(false)}
          onImported={() => {
            setImportOpen(false);
            onReloadResources?.();
          }}
        />
      ) : null}
    </Dialog>
  );
}
