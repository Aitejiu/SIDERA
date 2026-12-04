import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, ArrowLeft, KeyRound, MessageSquare, RefreshCw, Terminal } from 'lucide-react';

import type {
  CredentialSummary,
  ModelSelection,
  RoleSummary,
  RuntimeConfigSummary,
  RuntimeDiscoveryResult,
  RuntimeInstallation,
  RuntimeNativeStatus
} from '../chat/types.js';
import { ApiError, chatApi } from '../../shared/api/client.js';
import { beginObjectSave, completeObjectSave, useObjectSaving } from '../../app/objectSave.js';
import {
  CREATE_AGENT_TASK_KEY,
  clearCreateAgentSession,
  patchCreateAgentSave,
  readCreateAgentForm,
  readCreateAgentSave,
  writeCreateAgentForm
} from './createAgentSession.js';
import { RuntimeInstallGuide } from '../runtimes/RuntimeInstallGuide.js';
import { RuntimeBrandIcon } from '../runtimes/RuntimeBrandIcon.js';
import {
  filterCredentialsForProvider,
  isExternalCredentialRuntime,
  runtimeDisplayName,
  supportsWorkbenchCredentialMode
} from '../runtimes/runtimeCatalog.js';
import { ErrorNotice, StatusBadge } from '../config/layout.js';
import {
  RuntimeBrandPicker,
  SearchableModelPicker,
  ThinkingEffortPills,
  buildRuntimeBrandGroups,
  formatEffortLabel,
  pickDefaultRuntimeModel,
  reconcileEffortForModel,
  type RuntimeInstallationOption
} from './RuntimeModelSelectors.js';

export interface RoleCreatedOptions {
  readonly startChat?: boolean;
  readonly config?: RuntimeConfigSummary;
}

interface NewAgentDialogProps {
  readonly runtimes: readonly RuntimeInstallation[];
  readonly runtimePreferences?: Readonly<Record<string, string>>;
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
  readonly onOpenRuntimeConfigs: () => void;
}

function authLabel(status: RuntimeNativeStatus | null, kind: string | undefined): string {
  const runtimeName =
    kind === 'codex'
      ? 'Codex'
      : kind === 'claude'
        ? 'Claude Code'
        : kind === 'pi'
          ? 'Pi'
          : kind === undefined
            ? 'OpenCode'
            : runtimeDisplayName(kind);
  if (status?.auth === undefined) return '尚未检查';
  switch (status.auth.status) {
    case 'present':
      if (status.auth.reasonCode === 'native_provider_env_present') {
        return `本机 Provider 环境变量已配置${status.auth.requiredEnvKey ? `（${status.auth.requiredEnvKey}）` : ''}`;
      }
      if (status.auth.reasonCode === 'native_provider_no_auth') {
        return '本机 Provider 无需账号';
      }
      if (status.auth.reasonCode === 'native_provider_no_openai_auth') {
        return '本机 Provider 已配置，不需要 OpenAI 账号';
      }
      return status.auth.connectionCount !== undefined && status.auth.connectionCount > 1
        ? `使用 ${runtimeName} 本机当前账号（检测到 ${status.auth.connectionCount} 条本机凭据）`
        : `使用 ${runtimeName} 本机当前账号`;
    case 'absent':
      if (status.auth.reasonCode === 'native_provider_env_missing') {
        return `需要宿主环境变量 ${status.auth.requiredEnvKey ?? ''}`.trim();
      }
      if (kind !== undefined && isExternalCredentialRuntime(kind)) {
        return `${runtimeName} 需通过宿主环境变量配置凭据`;
      }
      return '未检测到本机登录';
    case 'invalid':
      return '本机登录需要重新认证';
    case 'unknown':
      return '本机账号状态无法确认';
    case 'unsupported':
      return status.auth.reasonCode?.endsWith('_version_unsupported') === true
        ? `所选 ${runtimeName} 版本低于适配器最低要求；请升级或切换安装。`
        : '该 Runtime 不支持本机账号状态';
    default:
      return '尚未检查';
  }
}

export function NewAgentDialog({
  runtimes,
  runtimePreferences = {},
  discovery,
  discoveryLoading,
  discoveryError,
  credentials,
  onClose,
  onCreated,
  onRefreshDiscovery,
  onRuntimeRegistered,
  onOpenConnections,
  onOpenRuntimes,
  onOpenRuntimeConfigs
}: NewAgentDialogProps) {
  const { brandGroups, allOptions: availableChoices } = useMemo(
    () => buildRuntimeBrandGroups(runtimes, runtimePreferences, discovery),
    [discovery, runtimePreferences, runtimes]
  );

  const storedForm = useRef(readCreateAgentForm()).current;
  const storedSave = useRef(readCreateAgentSave()).current;

  const [choiceKey, setChoiceKey] = useState(() =>
    storedForm?.choiceKey !== undefined && storedForm.choiceKey !== ''
      ? storedForm.choiceKey
      : brandGroups.length === 1
        ? brandGroups[0]!.preferred.key
        : ''
  );
  const [runtime, setRuntime] = useState<RuntimeInstallation | null>(null);
  const [status, setStatus] = useState<RuntimeNativeStatus | null>(null);
  const [registeringChoice, setRegisteringChoice] = useState(false);
  const [statusLoading, setStatusLoading] = useState(false);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [providerId, setProviderId] = useState(storedForm?.providerId ?? '');
  const [modelId, setModelId] = useState(storedForm?.modelId ?? '');
  const [effort, setEffort] = useState(storedForm?.effort ?? '');
  const [authMode, setAuthMode] = useState<'native_current' | 'workbench_credential'>(
    storedForm?.authMode ?? 'native_current'
  );
  const [credentialId, setCredentialId] = useState(storedForm?.credentialId ?? '');
  const [name, setName] = useState(storedForm?.name ?? '');
  const [description, setDescription] = useState(storedForm?.description ?? '');
  const [instructions, setInstructions] = useState(storedForm?.instructions ?? '');
  const [localBusy, setLocalBusy] = useState(false);
  const [submitMode, setSubmitMode] = useState<'chat' | 'only' | null>(null);
  const saving = useObjectSaving(CREATE_AGENT_TASK_KEY);
  const busy = localBusy || saving;
  const [error, setError] = useState<string | null>(storedSave?.error ?? null);
  const [createdConfigId, setCreatedConfigId] = useState<string | null>(
    storedSave?.createdConfigId ?? null
  );
  const [createdConfigIntent, setCreatedConfigIntent] = useState<string | null>(
    storedSave?.createdConfigIntent ?? null
  );
  const [createdConfigObj, setCreatedConfigObj] = useState<RuntimeConfigSummary | null>(null);
  const [notice, setNotice] = useState<string | null>(storedSave?.notice ?? null);
  const [loginBusy, setLoginBusy] = useState(false);
  const [loginFallback, setLoginFallback] = useState<{
    readonly runtimeId: string;
    readonly providerId: string;
    readonly display: string;
    readonly hint?: string;
  } | null>(null);
  const [writeUncertain, setWriteUncertain] = useState<'config' | 'role' | null>(
    storedSave?.writeUncertain ?? null
  );

  const inspectSequence = useRef(0);
  const choiceSequence = useRef(0);
  const currentRuntimeId = useRef<string | null>(null);
  const currentProviderId = useRef<string>('');
  const autoPreselectSuppressed = useRef(false);
  const hydratedDraftSelectionRef = useRef(false);
  const activatedKeyRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  const nameInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      choiceSequence.current += 1;
      inspectSequence.current += 1;
      activatedKeyRef.current = null;
    };
  }, []);

  useEffect(() => {
    writeCreateAgentForm({
      choiceKey,
      providerId,
      modelId,
      effort,
      authMode,
      credentialId,
      name,
      description,
      instructions
    });
  }, [
    authMode,
    choiceKey,
    credentialId,
    description,
    effort,
    instructions,
    modelId,
    name,
    providerId
  ]);

  const choice = availableChoices.find((item) => item.key === choiceKey);
  const selectedBrandGroup =
    choice === undefined ? undefined : brandGroups.find((group) => group.kind === choice.kind);
  currentProviderId.current = providerId;

  const models = useMemo(
    () => (status?.models ?? []).filter((model) => model.providerId === providerId),
    [providerId, status]
  );
  const selectedModel = models.find((model) => model.modelId === modelId);
  const efforts = selectedModel?.efforts ?? [];
  const nativeOnlyRuntime =
    runtime !== null && !supportsWorkbenchCredentialMode(runtime.kind, providerId || undefined);
  const filteredCredentials = useMemo(
    () =>
      filterCredentialsForProvider(
        credentials.filter((credential) => credential.source !== 'native_account'),
        providerId
      ),
    [credentials, providerId]
  );
  const eligibleCredentials = filteredCredentials.visible;
  const selectedCredential = eligibleCredentials.find(
    (credential) => credential.credentialId === credentialId
  );

  useEffect(() => {
    if (
      credentialId !== '' &&
      !eligibleCredentials.some((credential) => credential.credentialId === credentialId)
    ) {
      setCredentialId('');
    }
  }, [credentialId, eligibleCredentials]);

  const inspect = useCallback(
    async (
      target: RuntimeInstallation,
      selectedProvider?: string,
      options?: { readonly preserveCurrent?: boolean; readonly restoreDraftKey?: string }
    ) => {
      const token = ++inspectSequence.current;
      const preserveSelection = options?.preserveCurrent === true;
      const previousProviderId = currentProviderId.current;
      const previousModelId = modelId;
      const previousEffort = effort;
      currentRuntimeId.current = target.runtimeId;
      setStatusLoading(true);
      setStatusError(null);
      try {
        const next = await chatApi.nativeStatus(target.runtimeId, selectedProvider);
        if (
          !mountedRef.current ||
          token !== inspectSequence.current ||
          currentRuntimeId.current !== target.runtimeId
        ) {
          return;
        }
        setStatus(next);

        let nextProvider = '';
        let nextModel = undefined as (typeof next.models)[number] | undefined;
        let nextEffort = '';

        // Restore stored form draft once on mount if it belongs to this exact installation.
        if (
          !hydratedDraftSelectionRef.current &&
          options?.restoreDraftKey !== undefined &&
          storedForm?.choiceKey === options.restoreDraftKey &&
          storedForm.providerId !== '' &&
          storedForm.modelId !== ''
        ) {
          hydratedDraftSelectionRef.current = true;
          const draftModel = next.models.find(
            (item) =>
              item.providerId === storedForm.providerId && item.modelId === storedForm.modelId
          );
          if (draftModel !== undefined) {
            nextProvider = draftModel.providerId;
            nextModel = draftModel;
            nextEffort = reconcileEffortForModel(storedForm.effort, draftModel);
          }
        }

        if (nextModel === undefined) {
          const targetProvider = selectedProvider ?? (preserveSelection ? previousProviderId : '');
          if (preserveSelection && targetProvider !== '') {
            const inPrevProvider = next.models.filter(
              (item) => item.providerId === targetProvider
            );
            if (inPrevProvider.length > 0) {
              nextProvider = targetProvider;
              const kept = inPrevProvider.find((item) => item.modelId === previousModelId);
              if (kept !== undefined) {
                nextModel = kept;
                nextEffort = reconcileEffortForModel(previousEffort, kept);
                if (
                  previousEffort !== '' &&
                  kept.efforts?.includes(previousEffort) !== true
                ) {
                  setNotice('之前选择的思考强度不再受当前模型支持，已重置为默认值。');
                }
              } else {
                const picked = pickDefaultRuntimeModel(next.models, targetProvider);
                nextModel = picked.model;
                nextEffort = picked.effort;
                setNotice('之前选择的模型不再受当前安装支持，已重置为默认可用模型。');
              }
            }
          } else if (selectedProvider !== undefined) {
            const picked = pickDefaultRuntimeModel(next.models, selectedProvider);
            nextProvider = picked.providerId;
            nextModel = picked.model;
            nextEffort = picked.effort;
          }
        }

        if (nextModel === undefined && next.models.length > 0) {
          const picked = pickDefaultRuntimeModel(next.models, selectedProvider);
          nextProvider = picked.providerId;
          nextModel = picked.model;
          nextEffort = picked.effort;
        }

        setProviderId(nextProvider);
        setModelId(nextModel?.modelId ?? '');
        setEffort(nextEffort);

        if (selectedProvider === undefined && nextProvider !== '') {
          const withAuth = await chatApi.nativeStatus(target.runtimeId, nextProvider);
          if (
            !mountedRef.current ||
            token !== inspectSequence.current ||
            currentRuntimeId.current !== target.runtimeId
          ) {
            return;
          }
          setStatus(withAuth);
        }
      } catch (inspectionError) {
        if (
          !mountedRef.current ||
          token !== inspectSequence.current ||
          currentRuntimeId.current !== target.runtimeId
        ) {
          return;
        }
        setStatus(null);
        setProviderId('');
        setModelId('');
        setEffort('');
        setStatusError(
          inspectionError instanceof Error ? inspectionError.message : String(inspectionError)
        );
      } finally {
        if (
          mountedRef.current &&
          token === inspectSequence.current &&
          currentRuntimeId.current === target.runtimeId
        ) {
          setStatusLoading(false);
        }
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [effort, modelId]
  );

  const activateChoice = useCallback(
    async (targetChoice: RuntimeInstallationOption, options?: { readonly restoreDraft?: boolean }) => {
      if (busy) return;
      const selectSeq = ++choiceSequence.current;
      inspectSequence.current += 1;
      activatedKeyRef.current = targetChoice.key;
      setChoiceKey(targetChoice.key);
      setRegisteringChoice(true);
      setStatusLoading(true);
      setStatusError(null);
      setError(null);
      setNotice(null);
      setLoginFallback(null);
      setRuntime(null);
      setStatus(null);
      setProviderId('');
      setModelId('');
      setEffort('');
      currentRuntimeId.current = null;

      try {
        const registered = await chatApi.registerRuntime(targetChoice.path, targetChoice.kind);
        if (!mountedRef.current || selectSeq !== choiceSequence.current) return;
        if (targetChoice.runtimeId !== undefined && registered.runtimeId !== targetChoice.runtimeId) {
          throw new Error('所选安装路径已解析为另一个安装记录；不会静默重绑。');
        }
        onRuntimeRegistered(registered);
        if (targetChoice.version !== undefined && targetChoice.version !== registered.version) {
          setNotice(
            `安装版本已从 ${targetChoice.version} 重新核对为 ${registered.version}；保留原安装登记。`
          );
        }
        setRuntime(registered);
        setRegisteringChoice(false);
        await inspect(registered, undefined, {
          ...(options?.restoreDraft === true ? { restoreDraftKey: targetChoice.key } : {})
        });
      } catch (registrationError) {
        if (!mountedRef.current || selectSeq !== choiceSequence.current) return;
        setRuntime(null);
        setStatus(null);
        setRegisteringChoice(false);
        setStatusLoading(false);
        setStatusError(
          registrationError instanceof Error ? registrationError.message : String(registrationError)
        );
      }
    },
    [busy, inspect, onRuntimeRegistered]
  );

  useEffect(() => {
    if (nativeOnlyRuntime && authMode !== 'native_current') {
      setAuthMode('native_current');
    }
  }, [authMode, nativeOnlyRuntime, providerId, runtime]);

  // Keep choice synchronized with available installations and auto-inspect on single brand or restored draft.
  useEffect(() => {
    if (choiceKey !== '' && !availableChoices.some((item) => item.key === choiceKey)) {
      autoPreselectSuppressed.current = true;
      activatedKeyRef.current = null;
      choiceSequence.current += 1;
      inspectSequence.current += 1;
      currentRuntimeId.current = null;
      setChoiceKey('');
      setRuntime(null);
      setStatus(null);
      setRegisteringChoice(false);
      setStatusLoading(false);
      setStatusError(null);
      setProviderId('');
      setModelId('');
      setEffort('');
      return;
    }

    if (choiceKey === '' && !autoPreselectSuppressed.current && brandGroups.length === 1) {
      const onlyChoice = brandGroups[0]!.preferred;
      if (activatedKeyRef.current !== onlyChoice.key) {
        void activateChoice(onlyChoice, { restoreDraft: true });
      }
      return;
    }

    if (choice !== undefined && activatedKeyRef.current !== choice.key) {
      void activateChoice(choice, { restoreDraft: true });
    }
  }, [activateChoice, availableChoices, brandGroups, choice, choiceKey]);

  useEffect(() => {
    if (saving) return;
    const latest = readCreateAgentSave();
    if (latest === undefined) return;
    setCreatedConfigId(latest.createdConfigId);
    setCreatedConfigIntent(latest.createdConfigIntent);
    setWriteUncertain(latest.writeUncertain);
    setError(latest.error);
    setNotice(latest.notice);
  }, [saving]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busy) onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [busy, onClose]);

  const openNativeLogin = async (target: RuntimeInstallation, selectedProvider: string) => {
    if (loginBusy) return;
    const capturedRuntimeId = target.runtimeId;
    const capturedProviderId = selectedProvider;
    setLoginBusy(true);
    setNotice(null);
    try {
      const result = await chatApi.openRuntimeLogin(target.runtimeId, selectedProvider);
      if (
        !mountedRef.current ||
        currentRuntimeId.current !== capturedRuntimeId ||
        currentProviderId.current !== capturedProviderId
      ) {
        return;
      }
      if (result.status === 'opened') {
        setNotice(
          '已在前台终端打开官方登录；请在该终端完成登录后点击“重新检查”，工作台不会自动把打开动作当成已登录。'
        );
      } else if (result.status === 'busy') {
        setNotice('当前选择已有一个登录动作在运行；请先完成或关闭该终端，再重新检查。');
      } else if (result.status === 'unavailable') {
        const ownedLogin =
          capturedProviderId === '' || status?.auth?.providerId === capturedProviderId;
        setLoginFallback({
          runtimeId: capturedRuntimeId,
          providerId: capturedProviderId,
          display: result.display ?? (ownedLogin ? status?.login?.display : undefined) ?? '',
          ...(result.hint ?? (ownedLogin ? status?.login?.hint : undefined)
            ? { hint: result.hint ?? (ownedLogin ? status?.login?.hint : undefined) }
            : {})
        });
        setNotice('当前宿主无法打开交互式终端；已切换为可复制命令，请在你的终端运行后重新检查。');
      } else if (result.status === 'not_needed') {
        setNotice('当前状态已不需要重新登录；请重新检查。');
      } else {
        setNotice('该安装/Provider 没有可用的官方登录动作；请使用上方命令或检查原生配置。');
      }
    } catch (loginError) {
      if (
        !mountedRef.current ||
        currentRuntimeId.current !== capturedRuntimeId ||
        currentProviderId.current !== capturedProviderId
      ) {
        return;
      }
      const ownedLogin =
        capturedProviderId === '' || status?.auth?.providerId === capturedProviderId;
      setLoginFallback({
        runtimeId: capturedRuntimeId,
        providerId: capturedProviderId,
        display: (ownedLogin ? status?.login?.display : undefined) ?? '',
        ...(ownedLogin && status?.login?.hint !== undefined ? { hint: status.login.hint } : {})
      });
      setNotice(loginError instanceof Error ? loginError.message : String(loginError));
    } finally {
      if (mountedRef.current) setLoginBusy(false);
    }
  };

  const copyLoginCommand = async (command: string) => {
    try {
      await navigator.clipboard.writeText(command);
      setNotice('登录命令已复制；请在终端运行后重新检查。');
    } catch {
      setNotice('复制失败；请手动选择上方命令。');
    }
  };

  const selectedLoginFallback =
    loginFallback !== null &&
    runtime !== null &&
    loginFallback.runtimeId === runtime.runtimeId &&
    loginFallback.providerId === providerId
      ? loginFallback
      : null;
  const loginOwned = providerId === '' || status?.auth?.providerId === providerId;
  const login = status?.login;
  const loginDisplay = selectedLoginFallback?.display ?? (loginOwned ? login?.display : undefined);
  const loginHint = selectedLoginFallback?.hint ?? (loginOwned ? login?.hint : undefined);

  const loginHandoffButton = (selectedProvider: string, allowLaunch: boolean) =>
    allowLaunch &&
    !statusLoading &&
    loginOwned &&
    status?.loginAction?.available === true &&
    selectedLoginFallback === null ? (
      <button
        type="button"
        className="quiet-button"
        disabled={loginBusy || runtime === null}
        onClick={() => runtime !== null && void openNativeLogin(runtime, selectedProvider)}
      >
        {loginBusy ? '正在打开…' : status.loginAction.label ?? '打开官方登录'}
      </button>
    ) : (
      <button
        type="button"
        className="quiet-button"
        disabled={
          loginBusy || statusLoading || !loginOwned || (!selectedLoginFallback && !status?.login)
        }
        onClick={() => {
          const command =
            selectedLoginFallback?.display ?? (loginOwned ? status?.login?.display : undefined);
          if (command) void copyLoginCommand(command);
        }}
      >
        复制登录命令
      </button>
    );

  const submit = async (startChat: boolean) => {
    if (busy || writeUncertain !== null) return;
    if (choice === undefined) {
      setError('请先选择一个本机 Runtime 安装。');
      return;
    }
    if (name.trim() === '') {
      setError('请填写智能体名称。');
      nameInputRef.current?.focus();
      return;
    }
    if (startChat && instructions.trim() === '') {
      setError('填写系统指令后才能直接开始对话；留空可先点击「仅创建」保存为草稿。');
      return;
    }
    if (providerId === '' || modelId === '' || statusLoading || registeringChoice) {
      setError('需要等待所选 Runtime 检查完成并选择一个可用模型。');
      return;
    }
    const statusBound =
      runtime !== null &&
      status?.runtimeId === runtime.runtimeId &&
      (authMode === 'workbench_credential' || status?.auth?.providerId === providerId);
    if (!statusBound) {
      setError('账号检查结果不属于当前安装与 Provider；请等待或重新检查。');
      return;
    }
    if (authMode === 'native_current' && status?.auth?.status !== 'present') {
      setError('本机当前账号尚未确认可用；请先完成官方登录并重新检查。');
      return;
    }
    if (authMode === 'workbench_credential' && selectedCredential === undefined) {
      setError('工作台凭据模式需要选择一个已有的模型 Key。');
      return;
    }

    const token = beginObjectSave(CREATE_AGENT_TASK_KEY);
    if (token === null) return;
    setLocalBusy(true);
    setSubmitMode(startChat ? 'chat' : 'only');
    setError(null);
    setNotice(null);
    patchCreateAgentSave({ error: null, notice: null, roleId: null, roleName: null });

    const submittedIntent = JSON.stringify({
      runtimeId: choice.runtimeId ?? runtime?.runtimeId ?? '',
      providerId,
      modelId,
      effort: efforts.length > 0 ? effort.trim() : '',
      name: name.trim(),
      description: description.trim(),
      authSource: authMode,
      credentialId:
        authMode === 'workbench_credential' ? selectedCredential?.credentialId ?? '' : ''
    });
    const reusableConfigId =
      createdConfigId !== null && createdConfigIntent === submittedIntent
        ? createdConfigId
        : null;
    let configReceipt = reusableConfigId;
    let resolvedConfig: RuntimeConfigSummary | undefined =
      reusableConfigId !== null && createdConfigObj?.runtimeConfigId === reusableConfigId
        ? createdConfigObj
        : undefined;

    try {
      const target = runtime;
      if (target === null) {
        throw new Error('所选安装尚未检查；不会写入配置。');
      }
      if (target.executablePath !== choice.path || target.kind !== choice.kind) {
        throw new Error('安装选择已变化；请重新检查当前安装。');
      }
      if (
        status?.runtimeId !== target.runtimeId ||
        !status.models.some(
          (candidate) => candidate.providerId === providerId && candidate.modelId === modelId
        )
      ) {
        throw new Error('账号/模型检查结果已过期；不会把旧观察写入当前安装。');
      }
      const model: ModelSelection = { providerId, modelId };
      let configId = reusableConfigId;
      if (configId === null) {
        const config = await chatApi.createRuntimeConfig({
          name: name.trim(),
          description: description.trim(),
          runtimeId: target.runtimeId,
          model,
          authSource: authMode,
          ...(efforts.length > 0 && effort.trim() !== ''
            ? { thinking: { variant: effort.trim() } }
            : {}),
          ...(authMode === 'workbench_credential' && selectedCredential !== undefined
            ? { credentialIds: [selectedCredential.credentialId] }
            : {})
        });
        configId = config.runtimeConfigId;
        configReceipt = config.runtimeConfigId;
        resolvedConfig = config;
        setCreatedConfigId(config.runtimeConfigId);
        setCreatedConfigIntent(submittedIntent);
        setCreatedConfigObj(config);
        setNotice('运行配置已创建，后续保存失败会复用这个配置。');
        patchCreateAgentSave({
          createdConfigId: config.runtimeConfigId,
          createdConfigIntent: submittedIntent,
          notice: '运行配置已创建，后续保存失败会复用这个配置。'
        });
      }
      const role = await chatApi.createRole({
        name: name.trim(),
        description: description.trim(),
        instructions: instructions.trim(),
        runtimeConfigId: configId
      });
      patchCreateAgentSave({
        roleId: role.roleId,
        roleName: role.name,
        error: null,
        notice: null
      });
      if (mountedRef.current) {
        clearCreateAgentSession();
        onCreated(role, {
          startChat,
          ...(resolvedConfig === undefined ? {} : { config: resolvedConfig })
        });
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
        const uncertain = configReceipt === null ? 'config' : 'role';
        const message =
          configReceipt === null
            ? '运行配置写入结果未确认：传输中断后不能按名称猜测成功。请先核对运行配置目录；确认未创建后再以新意图重试。'
            : '角色写入结果未确认：运行配置回执已知且会复用，但角色不能自动重建。请先核对角色目录，再明确选择新的创建意图。';
        setWriteUncertain(uncertain);
        setError(message);
        patchCreateAgentSave({ writeUncertain: uncertain, error: message });
      }
    } finally {
      completeObjectSave(token);
      if (mountedRef.current) {
        setLocalBusy(false);
        setSubmitMode(null);
      }
    }
  };

  const authReady =
    authMode === 'workbench_credential'
      ? selectedCredential !== undefined
      : status?.auth?.status === 'present' &&
        runtime !== null &&
        status.runtimeId === runtime.runtimeId &&
        status.auth?.providerId === providerId;

  const canSubmit =
    !busy &&
    writeUncertain === null &&
    choice !== undefined &&
    runtime !== null &&
    !registeringChoice &&
    !statusLoading &&
    providerId !== '' &&
    modelId !== '' &&
    authReady;
  const hasInstructions = instructions.trim() !== '';
  const canCreateAndChat = canSubmit && hasInstructions;

  const previewBrandName =
    selectedBrandGroup?.displayName ??
    (runtime ? runtimeDisplayName(runtime.kind, runtime.brand) : undefined);
  const previewModelName = selectedModel?.displayName ?? (modelId || undefined);
  const previewEffort = efforts.length > 0 && effort ? formatEffortLabel(effort) : undefined;
  const nativeAuthNeedsAttention =
    authMode === 'native_current' &&
    status !== null &&
    status.auth !== undefined &&
    status.auth.status !== 'present';

  return (
    <section className="config-page create-workspace" aria-labelledby="create-agent-title">
      <header className="create-workspace__header">
        <button
          type="button"
          className="quiet-button create-workspace__back"
          onClick={onClose}
          disabled={busy}
          aria-label="取消新建智能体"
        >
          <ArrowLeft size={16} aria-hidden="true" />
        </button>
        <div className="create-workspace__title">
          <h1 id="create-agent-title">新建智能体</h1>
          <p>填写身份、点选本机 Runtime 与模型，创建后可直接开始对话。</p>
        </div>
      </header>

      <div className="create-workspace__body">
        <div className="create-workspace__inner create-workspace__inner--studio">
          {error ? <ErrorNotice message={error} /> : null}
          {writeUncertain !== null ? (
            <div className="config-notice config-notice--attention" role="status">
              <AlertTriangle size={15} aria-hidden="true" />
              <span>写入结果未确认，已锁住同一个创建动作；不会自动重试。</span>
              {writeUncertain === 'config' ? (
                <button type="button" className="quiet-button" onClick={onOpenRuntimeConfigs}>
                  核对运行配置
                </button>
              ) : (
                <button type="button" className="quiet-button" onClick={onClose}>
                  关闭并核对角色目录
                </button>
              )}
              <button
                type="button"
                className="quiet-button"
                onClick={() => {
                  setWriteUncertain(null);
                  if (writeUncertain === 'config') {
                    setCreatedConfigId(null);
                    setCreatedConfigObj(null);
                  }
                  setCreatedConfigIntent(writeUncertain === 'config' ? null : createdConfigIntent);
                  setError(null);
                  patchCreateAgentSave({
                    writeUncertain: null,
                    error: null,
                    ...(writeUncertain === 'config'
                      ? { createdConfigId: null, createdConfigIntent: null }
                      : {})
                  });
                }}
              >
                确认未创建，以新意图重试
              </button>
            </div>
          ) : null}
          {notice ? (
            <p className="config-success" role="status">
              {notice}
            </p>
          ) : null}

          <div className="editorial-sheet create-studio-sheet">
            {/* Section 1: 基本身份 */}
            <section className="editorial-sheet__section" aria-labelledby="create-step-identity">
              <header className="editorial-sheet__header">
                <div className="create-step-heading">
                  <span className="create-step-index" aria-hidden="true">
                    1
                  </span>
                  <div>
                    <h2 id="create-step-identity">基本身份</h2>
                    <p>为智能体起一个易于辨识的名称，并可选补充角色简介与系统指令。</p>
                  </div>
                </div>
              </header>

              <div className="create-identity-row">
                <span className="create-identity-avatar" aria-hidden="true">
                  {name.trim().charAt(0) || '?'}
                </span>
                <div className="create-identity-fields">
                  <label className="field">
                    <span>名称</span>
                    <input
                      ref={nameInputRef}
                      aria-label="名称"
                      placeholder="例如：代码审查专家、架构顾问"
                      value={name}
                      disabled={busy || writeUncertain !== null}
                      maxLength={200}
                      onChange={(event) => setName(event.target.value)}
                      autoFocus
                    />
                  </label>
                  <label className="field">
                    <span>简介（可选）</span>
                    <input
                      aria-label="简介（可选）"
                      placeholder="一句话说明它擅长什么…"
                      value={description}
                      disabled={busy || writeUncertain !== null}
                      maxLength={4000}
                      onChange={(event) => setDescription(event.target.value)}
                    />
                  </label>
                </div>
              </div>

              <label className="field create-instructions-field">
                <span>系统指令（可选）</span>
                <textarea
                  aria-label="系统指令（可选）"
                  placeholder="定义智能体的工作风格、规范或默认约束，创建后也可随时调整…"
                  value={instructions}
                  disabled={busy || writeUncertain !== null}
                  rows={3}
                  onChange={(event) => setInstructions(event.target.value)}
                />
                {!hasInstructions ? (
                  <small className="create-instructions-hint" role="status">
                    填写系统指令后即可创建并直接开始对话；留空可先点「仅创建」保存草稿。
                  </small>
                ) : null}
              </label>
            </section>

            {/* Section 2: 选择 Runtime */}
            <section className="editorial-sheet__section" aria-labelledby="create-step-runtime">
              <header className="editorial-sheet__header">
                <div className="create-step-heading">
                  <span className="create-step-index" aria-hidden="true">
                    2
                  </span>
                  <div>
                    <h2 id="create-step-runtime">选择 Runtime</h2>
                    <p>点选本机可用的 CLI 品牌，自动登记并检查可用模型与账号状态。</p>
                  </div>
                </div>
                <button
                  type="button"
                  className="quiet-button"
                  onClick={onRefreshDiscovery}
                  disabled={discoveryLoading || busy}
                >
                  <RefreshCw size={13} aria-hidden="true" />
                  重新发现
                </button>
              </header>

              {discoveryLoading ? (
                <p className="create-inline-status" role="status">
                  正在发现本机运行时…
                </p>
              ) : discoveryError ? (
                <ErrorNotice message={discoveryError} onRetry={onRefreshDiscovery} />
              ) : (
                <>
                  {discovery !== null && discovery.status !== 'complete' ? (
                    <div className="config-notice" role="status" style={{ marginBottom: 12 }}>
                      <AlertTriangle size={15} aria-hidden="true" />
                      <span>
                        本机运行时发现未完成或部分失败；已知安装仍可选择，请重新发现确认真实结果。
                      </span>
                      <button type="button" className="quiet-button" onClick={onRefreshDiscovery}>
                        重新发现
                      </button>
                    </div>
                  ) : null}

                  {brandGroups.length > 0 ? (
                    <RuntimeBrandPicker
                      brandGroups={brandGroups}
                      selectedKey={choiceKey}
                      disabled={busy || writeUncertain !== null}
                      ariaLabel="选择本机 Runtime"
                      onSelectOption={(option) => {
                        autoPreselectSuppressed.current = false;
                        void activateChoice(option);
                      }}
                    />
                  ) : discovery !== null && discovery.status === 'complete' ? (
                    <div className="config-notice" role="status">
                      <AlertTriangle size={15} aria-hidden="true" />
                      <RuntimeInstallGuide />
                      <span>没有发现可用安装。可在运行时目录查看检测结果或手动登记。</span>
                      <button type="button" className="quiet-button" onClick={onOpenRuntimes}>
                        打开运行时目录
                      </button>
                      <button type="button" className="quiet-button" onClick={onOpenConnections}>
                        打开连接
                      </button>
                    </div>
                  ) : null}
                </>
              )}
            </section>

            {/* Section 3: 模型、思考强度与账号 */}
            {choice !== undefined ? (
              <section className="editorial-sheet__section" aria-labelledby="create-step-model">
                <header className="editorial-sheet__header">
                  <div className="create-step-heading">
                    <span className="create-step-index" aria-hidden="true">
                      3
                    </span>
                    <div>
                      <h2 id="create-step-model">模型、思考强度与账号</h2>
                      <p>
                        {selectedBrandGroup?.displayName ?? choice.kind} · 自动优先选中默认模型与真实思考档位。
                      </p>
                    </div>
                  </div>
                  {runtime !== null ? (
                    <button
                      type="button"
                      className="quiet-button"
                      disabled={busy || statusLoading || registeringChoice}
                      onClick={() =>
                        void inspect(runtime, undefined, { preserveCurrent: true })
                      }
                    >
                      <RefreshCw size={13} aria-hidden="true" />
                      重新检查
                    </button>
                  ) : null}
                </header>

                {registeringChoice ? (
                  <p className="create-inline-status" role="status">
                    正在登记并连接 {selectedBrandGroup?.displayName ?? choice.kind}…
                  </p>
                ) : (
                  <div className="create-model-stack">
                    {status !== null &&
                    status.nativeStore !== undefined &&
                    status.nativeStore.status !== 'ready' ? (
                      <div className="config-notice" role="status">
                        <AlertTriangle size={15} aria-hidden="true" />
                        <span>
                          {status.nativeStore.status === 'missing'
                            ? status.auth?.status === 'present'
                              ? '所选本机 Profile 尚未创建；首次执行时会自动初始化会话目录。'
                              : '本机尚无该 Runtime 的账号库。请在终端完成官方登录后刷新。'
                            : status.nativeStore.status === 'unreadable'
                              ? '本机账号库不可读；不会把它当作未登录，也不会创建另一份数据库。'
                              : '无法确认本机账号库；不会猜测账号状态。'}
                        </span>
                        {status.nativeStore.status === 'missing' && login ? (
                          <>
                            <code>{loginDisplay}</code>
                            {loginHint ? <span>{loginHint}</span> : null}
                            {loginHandoffButton(providerId, true)}
                          </>
                        ) : null}
                        {runtime !== null ? (
                          <button
                            type="button"
                            className="quiet-button"
                            onClick={() => void inspect(runtime)}
                          >
                            刷新登录状态
                          </button>
                        ) : null}
                      </div>
                    ) : null}

                    <SearchableModelPicker
                      models={status?.models ?? []}
                      providerId={providerId}
                      modelId={modelId}
                      disabled={busy || writeUncertain !== null}
                      loading={statusLoading}
                      error={statusError}
                      onRetry={() => {
                        if (runtime !== null) {
                          void inspect(runtime, providerId || undefined, { preserveCurrent: true });
                        } else if (choice !== undefined) {
                          void activateChoice(choice);
                        }
                      }}
                      onSelectProvider={(nextProvider) => {
                        if (runtime === null) return;
                        const picked = pickDefaultRuntimeModel(status?.models ?? [], nextProvider);
                        setLoginFallback(null);
                        setProviderId(nextProvider);
                        setModelId(picked.model?.modelId ?? '');
                        setEffort(picked.effort);
                        void inspect(runtime, nextProvider);
                      }}
                      onSelectModel={(nextModel) => {
                        setModelId(nextModel.modelId);
                        setEffort(reconcileEffortForModel(effort, nextModel));
                      }}
                      emptyMessage={
                        status?.nativeStore?.status === 'ready'
                          ? '该安装未报告可用模型；请检查账号登录或切换其它安装。'
                          : '暂无可显示的模型目录。'
                      }
                    />

                    {efforts.length > 0 && !statusLoading && !statusError ? (
                      <div className="create-subblock">
                        <div className="create-subblock__label">
                          <span>思考强度</span>
                          {selectedModel?.defaultEffort ? (
                            <small>
                              模型默认：{formatEffortLabel(selectedModel.defaultEffort)}
                            </small>
                          ) : null}
                        </div>
                        <ThinkingEffortPills
                          efforts={efforts}
                          value={effort}
                          {...(selectedModel?.defaultEffort === undefined
                            ? {}
                            : { defaultEffort: selectedModel.defaultEffort })}
                          disabled={busy || writeUncertain !== null}
                          onChange={setEffort}
                        />
                      </div>
                    ) : null}

                    {/* Compact Account Strip */}
                    {!statusLoading && !statusError && runtime !== null && providerId !== '' ? (
                      <div className="create-account-block">
                        <div className="create-account-bar">
                          <div className="create-account-bar__summary" role="status">
                            {authMode === 'native_current' ? (
                              <>
                                <span>{authLabel(status, runtime.kind)}</span>
                                {status?.auth?.status === 'present' ? (
                                  <StatusBadge tone="complete">可用</StatusBadge>
                                ) : status?.auth?.status === 'absent' ||
                                  status?.auth?.status === 'invalid' ? (
                                  <StatusBadge tone="attention">需登录</StatusBadge>
                                ) : (
                                  <StatusBadge tone="neutral">未确认</StatusBadge>
                                )}
                              </>
                            ) : (
                              <>
                                <KeyRound size={14} aria-hidden="true" />
                                <span>使用工作台 API Key</span>
                                {selectedCredential ? (
                                  <StatusBadge tone="complete">{selectedCredential.alias}</StatusBadge>
                                ) : (
                                  <StatusBadge tone="attention">待选择密钥</StatusBadge>
                                )}
                              </>
                            )}
                          </div>

                          {!nativeOnlyRuntime ? (
                            <button
                              type="button"
                              className="create-account-bar__switch"
                              disabled={busy || writeUncertain !== null}
                              onClick={() =>
                                setAuthMode((mode) =>
                                  mode === 'native_current'
                                    ? 'workbench_credential'
                                    : 'native_current'
                                )
                              }
                            >
                              {authMode === 'native_current'
                                ? '改用工作台 API Key'
                                : '改回本机当前账号'}
                            </button>
                          ) : null}
                        </div>

                        {nativeAuthNeedsAttention && status?.auth?.status === 'absent' ? (
                          <div className="config-notice" role="status">
                            <Terminal size={15} aria-hidden="true" />
                            {status.auth.reasonCode === 'native_provider_env_missing' ? (
                              <span>
                                当前宿主未提供环境变量{' '}
                                {status.auth.requiredEnvKey ? (
                                  <code>{status.auth.requiredEnvKey}</code>
                                ) : null}
                                。请在宿主环境中配置后重新检查。
                              </span>
                            ) : (
                              <>
                                <span>需要在终端完成官方登录，工作台不会收集账号密码。</span>
                                {loginDisplay ? <code>{loginDisplay}</code> : null}
                                {loginHint ? <span>{loginHint}</span> : null}
                                {login ? loginHandoffButton(providerId, true) : null}
                              </>
                            )}
                            <button
                              type="button"
                              className="quiet-button"
                              onClick={() =>
                                void inspect(runtime, providerId, { preserveCurrent: true })
                              }
                            >
                              {status.auth.reasonCode === 'native_provider_env_missing'
                                ? '重新检查'
                                : '已登录，重新检查'}
                            </button>
                          </div>
                        ) : null}

                        {nativeAuthNeedsAttention && status?.auth?.status === 'invalid' ? (
                          <div className="config-notice" role="status">
                            <AlertTriangle size={15} aria-hidden="true" />
                            <span>本机登录需要重新认证；完成官方登录后重新检查。</span>
                            {loginDisplay ? <code>{loginDisplay}</code> : null}
                            {loginHint ? <span>{loginHint}</span> : null}
                            {login ? loginHandoffButton(providerId, true) : null}
                            <button
                              type="button"
                              className="quiet-button"
                              onClick={() =>
                                void inspect(runtime, providerId, { preserveCurrent: true })
                              }
                            >
                              重新检查
                            </button>
                          </div>
                        ) : null}

                        {nativeAuthNeedsAttention && status?.auth?.status === 'unknown' ? (
                          <div className="config-notice" role="status">
                            <AlertTriangle size={15} aria-hidden="true" />
                            <span>无法确认本机账号状态；不会把它当作未登录要求新密钥。</span>
                            {loginDisplay ? <code>{loginDisplay}</code> : null}
                            {login ? loginHandoffButton(providerId, false) : null}
                            <button
                              type="button"
                              className="quiet-button"
                              onClick={() =>
                                void inspect(runtime, providerId, { preserveCurrent: true })
                              }
                            >
                              重新检查
                            </button>
                          </div>
                        ) : null}

                        {authMode === 'native_current' && status?.auth === undefined ? (
                          <div className="config-notice" role="status">
                            <span>缺少该 Provider 的账号状态，请点击重新检查。</span>
                          </div>
                        ) : null}

                        {!nativeOnlyRuntime && authMode === 'workbench_credential' ? (
                          <div className="create-credential-box">
                            {eligibleCredentials.length === 0 ? (
                              <div className="config-notice" role="status">
                                <span>
                                  {filteredCredentials.hiddenCount > 0 && providerId !== ''
                                    ? `当前没有适用于 ${providerId} 的工作台 Key（已隐藏 ${filteredCredentials.hiddenCount} 个其它供应商密钥）。`
                                    : '还没有可用的工作台 Key。'}
                                </span>
                                <button
                                  type="button"
                                  className="quiet-button"
                                  onClick={onOpenConnections}
                                >
                                  打开连接
                                </button>
                              </div>
                            ) : (
                              <>
                                <label className="field">
                                  <span>工作台模型凭据</span>
                                  <select
                                    aria-label="工作台模型凭据"
                                    value={credentialId}
                                    disabled={busy || writeUncertain !== null}
                                    onChange={(event) => setCredentialId(event.target.value)}
                                  >
                                    <option value="">选择凭据</option>
                                    {eligibleCredentials.map((credential) => (
                                      <option
                                        key={credential.credentialId}
                                        value={credential.credentialId}
                                      >
                                        {credential.alias} ·{' '}
                                        {credential.providerId
                                          ? credential.providerId
                                          : '未限定供应商'}{' '}
                                        · v{credential.version}
                                      </option>
                                    ))}
                                  </select>
                                </label>
                                {filteredCredentials.hiddenCount > 0 && providerId !== '' ? (
                                  <p className="config-footnote" role="status">
                                    已按 {providerId} 过滤，共隐藏 {filteredCredentials.hiddenCount}{' '}
                                    个其它供应商密钥。{' '}
                                    <button
                                      type="button"
                                      className="config-link"
                                      onClick={onOpenConnections}
                                    >
                                      管理连接与凭据
                                    </button>
                                  </p>
                                ) : null}
                              </>
                            )}
                          </div>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                )}
              </section>
            ) : null}
          </div>
        </div>
      </div>

      <footer className="create-workspace__footer create-workspace__footer--studio">
        <div className="create-footer-preview" aria-live="polite">
          {selectedBrandGroup ? (
            <>
              <RuntimeBrandIcon
                kind={selectedBrandGroup.kind}
                brand={selectedBrandGroup.brand}
                size={16}
              />
              <span className="create-footer-preview__text">
                <strong>{previewBrandName}</strong>
                {previewModelName ? ` · ${previewModelName}` : statusLoading ? ' · 检查模型中…' : ''}
                {previewEffort ? ` · 思考：${previewEffort}` : ''}
              </span>
            </>
          ) : (
            <span className="create-footer-preview__empty">请选择一个本机 Runtime 品牌</span>
          )}
        </div>
        <div className="create-footer-actions">
          <button type="button" className="quiet-button" onClick={onClose} disabled={busy}>
            取消
          </button>
          <button
            type="button"
            className="quiet-button"
            onClick={() => void submit(false)}
            disabled={!canSubmit}
          >
            {busy && submitMode === 'only' ? '正在创建…' : '仅创建'}
          </button>
          <button
            type="button"
            className="primary-button"
            onClick={() => void submit(true)}
            disabled={!canCreateAndChat}
            title={
              !hasInstructions
                ? '填写系统指令后即可创建并直接开始对话；留空可先点「仅创建」保存草稿'
                : undefined
            }
          >
            <MessageSquare size={14} aria-hidden="true" />
            {busy && submitMode === 'chat' ? '正在创建并打开对话…' : '创建并开始对话'}
          </button>
        </div>
      </footer>
    </section>
  );
}
