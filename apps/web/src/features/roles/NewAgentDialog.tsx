import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, ArrowLeft, RefreshCw, Terminal } from 'lucide-react';

import type {
  CredentialSummary,
  ModelSelection,
  RoleSummary,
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
import {
  classifyInstallationOrigin,
  filterCredentialsForProvider,
  formatRuntimeVersion,
  groupRuntimesByKind,
  isExternalCredentialRuntime,
  runtimeDisplayName,
  summarizeRuntimeCapabilities,
  supportsWorkbenchCredentialMode
} from '../runtimes/runtimeCatalog.js';
import { ErrorNotice, StatusBadge } from '../config/layout.js';

interface NewAgentDialogProps {
  readonly runtimes: readonly RuntimeInstallation[];
  readonly runtimePreferences?: Readonly<Record<string, string>>;
  readonly discovery: RuntimeDiscoveryResult | null;
  readonly discoveryLoading: boolean;
  readonly discoveryError: string | null;
  readonly credentials: readonly CredentialSummary[];
  readonly onClose: () => void;
  readonly onCreated: (role: RoleSummary) => void;
  readonly onRefreshDiscovery: () => void;
  readonly onRuntimeRegistered: (runtime: RuntimeInstallation) => void;
  readonly onOpenConnections: () => void;
  readonly onOpenRuntimes: () => void;
  readonly onOpenRuntimeConfigs: () => void;
}

interface InstallationChoice {
  readonly key: string;
  readonly kind: string;
  readonly path: string;
  readonly label: string;
  readonly versionLabel: string;
  readonly isPreferred: boolean;
  readonly runtimeId?: string;
  readonly version?: string;
}

interface BrandChoiceGroup {
  readonly kind: string;
  readonly displayName: string;
  readonly preferredChoice: InstallationChoice;
  readonly choices: readonly InstallationChoice[];
}

function choiceKeyFor(kind: string, executablePath: string): string {
  return `path:${kind}:${executablePath}`;
}

function buildBrandChoiceGroups(
  runtimes: readonly RuntimeInstallation[],
  runtimePreferences: Readonly<Record<string, string>>,
  discovery: RuntimeDiscoveryResult | null
): {
  readonly brandGroups: readonly BrandChoiceGroup[];
  readonly allChoices: readonly InstallationChoice[];
} {
  const grouped = groupRuntimesByKind(runtimes, runtimePreferences);
  const byKind = new Map<
    string,
    {
      displayName: string;
      preferredKey: string;
      choices: InstallationChoice[];
      seenKeys: Set<string>;
    }
  >();

  for (const group of grouped) {
    const seenKeys = new Set<string>();
    const groupChoices: InstallationChoice[] = [];
    for (const inst of group.installations) {
      const key = choiceKeyFor(inst.kind, inst.executablePath);
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      const origin = classifyInstallationOrigin(inst.executablePath).label;
      const versionText = formatRuntimeVersion(inst.version);
      const isPreferred = inst.runtimeId === group.preferred.runtimeId;
      groupChoices.push({
        key,
        kind: inst.kind,
        path: inst.executablePath,
        label: `${group.displayName} · ${versionText} · ${origin}`,
        versionLabel: `${versionText} · ${origin}${isPreferred ? ' · 首选' : ''}`,
        isPreferred,
        runtimeId: inst.runtimeId,
        version: inst.version
      });
    }
    byKind.set(group.kind, {
      displayName: group.displayName,
      preferredKey: choiceKeyFor(group.preferred.kind, group.preferred.executablePath),
      choices: groupChoices,
      seenKeys
    });
  }

  for (const candidate of discovery?.candidates ?? []) {
    if (candidate.adapter.status !== 'available') continue;
    if (candidate.linkedRuntimeId !== undefined) continue;
    const key = choiceKeyFor(candidate.kind, candidate.executablePath);
    const existing = byKind.get(candidate.kind);
    if (existing?.seenKeys.has(key)) continue;
    const displayName = existing?.displayName ?? runtimeDisplayName(candidate.kind, candidate.brand);
    const origin = classifyInstallationOrigin(candidate.executablePath).label;
    const versionPart = candidate.version ? `${formatRuntimeVersion(candidate.version)} · ` : '';
    const isFirstForKind = existing === undefined;
    const item: InstallationChoice = {
      key,
      kind: candidate.kind,
      path: candidate.executablePath,
      label: `${displayName} · ${versionPart}${origin}（发现，登记后使用）`,
      versionLabel: `${versionPart}${origin}（未登记，继续时登记）`,
      isPreferred: isFirstForKind
    };
    if (existing) {
      existing.seenKeys.add(key);
      existing.choices.push(item);
    } else {
      byKind.set(candidate.kind, {
        displayName,
        preferredKey: key,
        choices: [item],
        seenKeys: new Set([key])
      });
    }
  }

  const brandGroups: BrandChoiceGroup[] = [];
  const allChoices: InstallationChoice[] = [];
  for (const [kind, entry] of byKind.entries()) {
    const preferredChoice =
      entry.choices.find((item) => item.key === entry.preferredKey) ?? entry.choices[0]!;
    brandGroups.push({
      kind,
      displayName: entry.displayName,
      preferredChoice,
      choices: entry.choices
    });
    allChoices.push(...entry.choices);
  }
  return { brandGroups, allChoices };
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
        ? `检测到 ${status.auth.connectionCount} 条本机凭据，由 ${runtimeName} 选择当前账号`
        : `使用 ${runtimeName} 本机当前账号`;
    case 'absent':
      if (status.auth.reasonCode === 'native_provider_env_missing') {
        return `本机 Provider 需要环境变量 ${status.auth.requiredEnvKey ?? ''}（当前宿主未提供）`.trim();
      }
      if (kind !== undefined && isExternalCredentialRuntime(kind)) {
        return `${runtimeName} 通过外部环境变量提供凭据，请在宿主环境配置后重新检查`;
      }
      return '未检测到该 Provider 的本机登录';
    case 'invalid':
      return '本机登录需要重新认证';
    case 'unknown':
      return '本机账号状态无法确认';
    case 'unsupported':
      return status.auth.reasonCode?.endsWith('_version_unsupported') === true
        ? `所选 ${runtimeName} 版本低于当前适配器最低版本要求；请升级或选择另一个安装。`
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
  const { brandGroups, allChoices: availableChoices } = useMemo(
    () => buildBrandChoiceGroups(runtimes, runtimePreferences, discovery),
    [discovery, runtimePreferences, runtimes]
  );
  const storedForm = useRef(readCreateAgentForm()).current;
  const storedSave = useRef(readCreateAgentSave()).current;
  const [choiceKey, setChoiceKey] = useState(() =>
    storedForm?.choiceKey !== undefined && storedForm.choiceKey !== ''
      ? storedForm.choiceKey
      : brandGroups.length === 1
        ? brandGroups[0]!.preferredChoice.key
        : ''
  );
  const [showVersionPicker, setShowVersionPicker] = useState(false);
  const [runtime, setRuntime] = useState<RuntimeInstallation | null>(null);
  const [status, setStatus] = useState<RuntimeNativeStatus | null>(null);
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
  const [localBusy, setBusy] = useState(false);
  const saving = useObjectSaving(CREATE_AGENT_TASK_KEY);
  const busy = localBusy || saving;
  const [error, setError] = useState<string | null>(storedSave?.error ?? null);
  const [createdConfigId, setCreatedConfigId] = useState<string | null>(
    storedSave?.createdConfigId ?? null
  );
  const [createdConfigIntent, setCreatedConfigIntent] = useState<string | null>(
    storedSave?.createdConfigIntent ?? null
  );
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
  const currentRuntimeId = useRef<string | null>(null);
  const currentChoiceKey = useRef<string>('');
  const autoPreselectSuppressed = useRef(false);
  const currentProviderId = useRef<string>('');
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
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
  currentChoiceKey.current = choice?.key ?? '';
  currentProviderId.current = providerId;
  const providers = useMemo(
    () => [...new Set((status?.models ?? []).map((model) => model.providerId))],
    [status]
  );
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

  const inspect = async (target: RuntimeInstallation, selectedProvider?: string) => {
    const token = ++inspectSequence.current;
    const previousStatus = status;
    const previousRuntimeId = runtime?.runtimeId;
    const previousProviderId = providerId;
    const previousModelId = modelId;
    const previousEffort = effort;
    const preserveSelection =
      previousStatus !== null &&
      previousRuntimeId === target.runtimeId &&
      (selectedProvider === undefined || selectedProvider === previousProviderId);
    currentRuntimeId.current = target.runtimeId;
    setStatusLoading(true);
    setStatusError(null);
    try {
      const next = await chatApi.nativeStatus(target.runtimeId, selectedProvider);
      if (token !== inspectSequence.current || currentRuntimeId.current !== target.runtimeId) return;
      setStatus(next);
      const nextProviders = [...new Set(next.models.map((model) => model.providerId))];
      const nextProvider =
        selectedProvider !== undefined && nextProviders.includes(selectedProvider)
          ? selectedProvider
          : preserveSelection && nextProviders.includes(previousProviderId)
            ? previousProviderId
            : nextProviders[0] ?? '';
      setProviderId(nextProvider);
      const nextModels = next.models.filter((model) => model.providerId === nextProvider);
      const preservedModel = preserveSelection
        ? nextModels.find((model) => model.modelId === previousModelId)
        : undefined;
      const nextModel = preservedModel ?? nextModels[0];
      setModelId(nextModel?.modelId ?? '');
      const preservedEffort =
        preservedModel !== undefined &&
        (previousEffort === '' || preservedModel.efforts?.includes(previousEffort) === true)
          ? previousEffort
          : undefined;
      if (preserveSelection && preservedModel === undefined) {
        setNotice('之前选择的模型不再受当前安装支持，已重置为该 Provider 的首个模型。');
      } else if (
        preserveSelection &&
        previousEffort !== '' &&
        preservedModel !== undefined &&
        preservedModel.efforts?.includes(previousEffort) !== true
      ) {
        setNotice('之前选择的推理强度不再受当前模型支持，已重置为默认值。');
      }
      setEffort(
        preservedEffort ??
          nextModel?.defaultEffort ??
          nextModel?.efforts?.[0] ??
          ''
      );
      if (selectedProvider === undefined && nextProvider !== '') {
        const withAuth = await chatApi.nativeStatus(target.runtimeId, nextProvider);
        if (token !== inspectSequence.current || currentRuntimeId.current !== target.runtimeId) return;
        setStatus(withAuth);
      }
    } catch (inspectionError) {
      if (token !== inspectSequence.current || currentRuntimeId.current !== target.runtimeId) return;
      setStatus(null);
      setProviderId('');
      setModelId('');
      setStatusError(
        inspectionError instanceof Error ? inspectionError.message : String(inspectionError)
      );
    } finally {
      if (token === inspectSequence.current && currentRuntimeId.current === target.runtimeId) {
        setStatusLoading(false);
      }
    }
  };

  const chooseRuntime = async () => {
    if (choice === undefined || busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const registered = await chatApi.registerRuntime(choice.path, choice.kind);
      if (choice.runtimeId !== undefined && registered.runtimeId !== choice.runtimeId) {
        throw new Error('所选安装路径已解析为另一个安装记录；不会静默重绑。');
      }
      if (currentChoiceKey.current !== choice.key) return;
      onRuntimeRegistered(registered);
      if (choice.version !== undefined && choice.version !== registered.version) {
        setNotice(`安装版本已从 ${choice.version} 重新核对为 ${registered.version}；保留原安装登记。`);
      } else if (choice.runtimeId === undefined) {
        setNotice(`已登记 ${choice.kind}，后续只复用这个安装。`);
      }
      setRuntime(registered);
      await inspect(registered);
    } catch (registrationError) {
      setRuntime(null);
      setStatus(null);
      setStatusLoading(false);
      setError(
        registrationError instanceof Error ? registrationError.message : String(registrationError)
      );
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (nativeOnlyRuntime && authMode !== 'native_current') {
      setAuthMode('native_current');
    }
  }, [authMode, nativeOnlyRuntime, providerId, runtime]);

  useEffect(() => {
    if (choiceKey !== '' && !availableChoices.some((item) => item.key === choiceKey)) {
      autoPreselectSuppressed.current = true;
      setChoiceKey('');
      setRuntime(null);
      setStatus(null);
      setProviderId('');
      setModelId('');
      setEffort('');
      return;
    }
    if (
      choiceKey === '' &&
      !autoPreselectSuppressed.current &&
      brandGroups.length === 1
    ) {
      setChoiceKey(brandGroups[0]!.preferredChoice.key);
    }
  }, [availableChoices, brandGroups, choiceKey]);


  const openNativeLogin = async (target: RuntimeInstallation, selectedProvider: string) => {
    if (loginBusy) return;
    const capturedRuntimeId = target.runtimeId;
    const capturedProviderId = selectedProvider;
    setLoginBusy(true);
    setNotice(null);
    try {
      const result = await chatApi.openRuntimeLogin(target.runtimeId, selectedProvider);
      if (
        currentRuntimeId.current !== capturedRuntimeId ||
        currentProviderId.current !== capturedProviderId
      ) {
        return;
      }
      if (result.status === 'opened') {
        setNotice('已在前台终端打开官方登录；请在该终端完成登录后点击“重新检查”，工作台不会自动把打开动作当成已登录。');
      } else if (result.status === 'busy') {
        setNotice('当前选择已有一个登录动作在运行；请先完成或关闭该终端，再重新检查。');
      } else if (result.status === 'unavailable') {
        const ownedLogin = capturedProviderId === '' || status?.auth?.providerId === capturedProviderId;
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
        currentRuntimeId.current !== capturedRuntimeId ||
        currentProviderId.current !== capturedProviderId
      ) {
        return;
      }
      const ownedLogin = capturedProviderId === '' || status?.auth?.providerId === capturedProviderId;
      setLoginFallback({
        runtimeId: capturedRuntimeId,
        providerId: capturedProviderId,
        display: (ownedLogin ? status?.login?.display : undefined) ?? '',
        ...(ownedLogin && status?.login?.hint !== undefined ? { hint: status.login.hint } : {})
      });
      setNotice(loginError instanceof Error ? loginError.message : String(loginError));
    } finally {
      setLoginBusy(false);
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
        disabled={loginBusy || statusLoading || !loginOwned || (!selectedLoginFallback && !status?.login)}
        onClick={() => {
          const command = selectedLoginFallback?.display ?? (loginOwned ? status?.login?.display : undefined);
          if (command) void copyLoginCommand(command);
        }}
      >
        复制登录命令
      </button>
    );

  const submit = async () => {
    if (busy || writeUncertain !== null) return;
    if (choice === undefined) {
      setError('没有可用的本机安装。');
      return;
    }
    if (name.trim() === '') {
      setError('请填写角色名称。');
      return;
    }
    if (providerId === '' || modelId === '' || statusLoading) {
      setError('需要选择一个实际可用且检查完成的 Provider 与模型。');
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
    setBusy(true);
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
        setCreatedConfigId(config.runtimeConfigId);
        setCreatedConfigIntent(submittedIntent);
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
        onCreated(role);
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
      setBusy(false);
    }
  };

  const login = status?.login;
  const loginDisplay = selectedLoginFallback?.display ?? (loginOwned ? login?.display : undefined);
  const loginHint = selectedLoginFallback?.hint ?? (loginOwned ? login?.hint : undefined);
  const step = runtime === null ? 1 : 2;
  const authReady = authMode === 'workbench_credential'
    ? selectedCredential !== undefined
    : status?.auth?.status === 'present' &&
      runtime !== null &&
      status.runtimeId === runtime.runtimeId &&
      status.auth?.providerId === providerId;

  const workspaceRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (step === 1) workspaceRef.current?.focus();
  }, [step]);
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

  const backToSelection = () => {
    inspectSequence.current += 1;
    currentRuntimeId.current = null;
    setRuntime(null);
    setStatus(null);
    setStatusLoading(false);
    setStatusError(null);
    setProviderId('');
    setModelId('');
    setEffort('');
    setLoginFallback(null);
  };

  const footer = (
        <>
          <button type="button" className="quiet-button" onClick={onClose} disabled={busy}>
            取消
          </button>
          {step === 1 ? (
            <button
              type="button"
              className="primary-button"
              onClick={() => void chooseRuntime()}
              disabled={busy || statusLoading || choice === undefined}
            >
              继续
            </button>
          ) : (
    <>
      <button
                type="button"
                className="quiet-button"
        onClick={() => {
                  inspectSequence.current += 1;
                  currentRuntimeId.current = null;
                  setRuntime(null);
                  setStatus(null);
                  setStatusLoading(false);
                  setStatusError(null);
                  setProviderId('');
                  setModelId('');
                  setEffort('');
                  setLoginFallback(null);
                }}
                disabled={busy}
              >
                返回选择安装
              </button>
      <button
                type="button"
                className="primary-button"
                onClick={() => void submit()}
                disabled={busy || writeUncertain !== null || choice === undefined || !authReady}
              >
                {busy ? '正在保存…' : '创建智能体'}
              </button>
    </>
          )}
        </>
  );

  return (
    <section
      className="config-page create-workspace"
      aria-labelledby="create-agent-title"
      ref={workspaceRef}
      tabIndex={-1}
    >
      <header className="create-workspace__header">
        <button
          type="button"
          className="quiet-button create-workspace__back"
          onClick={step === 1 ? onClose : backToSelection}
          disabled={busy}
          aria-label={step === 1 ? '取消新建智能体' : '返回上一步'}
        >
          <ArrowLeft size={16} aria-hidden="true" />
        </button>
        <div className="create-workspace__title">
          <h1 id="create-agent-title">新建智能体</h1>
        </div>
        <p className="config-step-label create-workspace__step" role="status">
          {step === 1 ? '步骤 1 / 2 · 选择本机安装' : '步骤 2 / 2 · 账号、模型与角色内容'}
        </p>
      </header>
      <div className="create-workspace__body">
        <div
          className={`create-workspace__inner${step === 2 ? ' create-workspace__inner--config' : ''}`}
        >
      <div className="config-form">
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
                if (writeUncertain === 'config') setCreatedConfigId(null);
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
        {notice ? <p className="config-success" role="status">{notice}</p> : null}

        <section className="settings-card">
          <header className="settings-card__header">
            <div>
              <h2>本机安装</h2>
              <p>发现结果只代表文件存在；安装、适配器、登录和执行能力分别判断。</p>
            </div>
            <button type="button" className="quiet-button" onClick={onRefreshDiscovery} disabled={discoveryLoading}>
              <RefreshCw size={13} aria-hidden="true" />
              重新发现
            </button>
          </header>
          <div className="settings-card__body">
            {discoveryLoading ? (
              <p role="status">正在发现本机运行时…</p>
            ) : discoveryError ? (
              <ErrorNotice message={discoveryError} onRetry={onRefreshDiscovery} />
            ) : (
              <>
                {discovery !== null && discovery.status !== 'complete' ? (
                  <div className="config-notice" role="status">
                    <AlertTriangle size={15} aria-hidden="true" />
                    <span>本机运行时发现未完成或部分失败；已知安装仍可选择，请重新发现确认真实结果。</span>
                    <button type="button" className="quiet-button" onClick={onRefreshDiscovery}>
                      重新发现
                    </button>
                  </div>
                ) : null}
                {brandGroups.length > 0 ? (
                  <>
                <label className="field">
                  <span>选择 CLI 运行时</span>
                  <select
                    aria-label="本机 Runtime 安装"
                    value={selectedBrandGroup?.preferredChoice.key ?? ''}
                    disabled={busy || statusLoading}
                    onChange={(event) => {
                      const nextKey = event.target.value;
                      inspectSequence.current += 1;
                      currentRuntimeId.current = null;
                      autoPreselectSuppressed.current = nextKey === '';
                      setShowVersionPicker(false);
                      setChoiceKey(nextKey);
                      setRuntime(null);
                      setStatus(null);
                      setStatusLoading(false);
                      setStatusError(null);
                      setProviderId('');
                      setModelId('');
                      setEffort('');
                      setLoginFallback(null);
                    }}
                  >
                    {brandGroups.length !== 1 || selectedBrandGroup === undefined ? (
                      <option value="">选择本机安装</option>
                    ) : null}
                    {brandGroups.map((group) => (
                      <option key={group.kind} value={group.preferredChoice.key}>
                        {group.preferredChoice.label}
                        {group.choices.length > 1 ? `（共 ${group.choices.length} 个版本）` : ''}
                      </option>
                    ))}
                  </select>
                </label>
                {selectedBrandGroup !== undefined && selectedBrandGroup.choices.length > 1 ? (
                  <div style={{ marginTop: 6 }}>
                    <button
                      type="button"
                      className="config-link"
                      onClick={() => setShowVersionPicker((open) => !open)}
                      disabled={busy || statusLoading}
                      aria-expanded={showVersionPicker}
                    >
                      {showVersionPicker
                        ? `收起 ${selectedBrandGroup.displayName} 版本列表`
                        : `切换该品牌其它已装版本（当前：${choice?.versionLabel ?? ''}，共 ${selectedBrandGroup.choices.length} 个）`}
                    </button>
                    {showVersionPicker ? (
                      <label className="field" style={{ marginTop: 8 }}>
                        <span>{selectedBrandGroup.displayName} 已安装版本</span>
                        <select
                          aria-label="该品牌已安装版本"
                          value={choiceKey}
                          disabled={busy || statusLoading}
                          onChange={(event) => {
                            inspectSequence.current += 1;
                            currentRuntimeId.current = null;
                            setChoiceKey(event.target.value);
                            setRuntime(null);
                            setStatus(null);
                            setStatusLoading(false);
                            setStatusError(null);
                            setProviderId('');
                            setModelId('');
                            setEffort('');
                            setLoginFallback(null);
                          }}
                        >
                          {selectedBrandGroup.choices.map((item) => (
                            <option key={item.key} value={item.key}>
                              {item.versionLabel}
                            </option>
                          ))}
                        </select>
                      </label>
                    ) : null}
                  </div>
                ) : null}
                {runtime === null ? null : (
                  <>
                    <p className="runtime-capability-strip">
                      {summarizeRuntimeCapabilities(runtime)}
                    </p>
                    <button
                      type="button"
                      className="quiet-button"
                      onClick={() => void chooseRuntime()}
                      disabled={busy || choice === undefined || statusLoading}
                    >
                      重新检查此安装
                    </button>
                  </>
                )}
              </>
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
          </div>
        </section>

        {runtime !== null ? (
          <section className="settings-card">
            <header className="settings-card__header">
              <div>
                <h2>账号与模型</h2>
                <p>Provider 与模型来自所选安装的实际目录；默认选择本机当前账号。</p>
              </div>
            </header>
            <div className="settings-card__body">
              {statusLoading ? (
                <p role="status">正在读取账号与模型元数据…</p>
              ) : statusError ? (
                <ErrorNotice message={statusError} onRetry={() => void inspect(runtime, providerId || undefined)} />
              ) : (
                <>
                  {status !== null && status.nativeStore !== undefined && status.nativeStore.status !== 'ready' ? (
                    <div className="config-notice" role="status">
                      <AlertTriangle size={15} aria-hidden="true" />
                      <span>
                        {status.nativeStore.status === 'missing'
                          ? status.auth?.status === 'present'
                            ? '所选本机 Profile 尚未创建；保存角色不会创建它。首次执行只会在该选定 Profile 初始化会话目录。'
                            : '本机尚无该 Runtime 的账号库。请由你在终端完成官方登录，然后无需 Provider 直接刷新。'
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
                      <button
                        type="button"
                        className="quiet-button"
                        onClick={() => void inspect(runtime)}
                      >
                        刷新登录状态
                      </button>
                    </div>
                  ) : null}
                  {providers.length === 0 && status?.nativeStore?.status === 'ready' ? (
                    <p className="form-error" role="alert">
                      该安装未报告可用模型；不能把它标成可运行。
                    </p>
                  ) : null}
                  {providers.length > 0 ? (
                  <div className="config-form config-form--grid">
                    <label className="field">
                      <span>Provider</span>
                      <select
                        aria-label="Provider"
                        disabled={busy || statusLoading}
                        value={providerId}
                        onChange={(event) => {
                          const nextModel = status?.models.find(
                            (model) => model.providerId === event.target.value
                          );
                          setStatus(null);
                          setLoginFallback(null);
                          setProviderId(event.target.value);
                          setModelId(nextModel?.modelId ?? '');
                          setEffort(nextModel?.defaultEffort ?? nextModel?.efforts?.[0] ?? '');
                              void inspect(runtime, event.target.value);
                        }}
                      >
                        {providers.map((provider) => (
                          <option key={provider} value={provider}>{provider}</option>
                        ))}
                      </select>
                    </label>
                    <label className="field">
                      <span>模型</span>
                      <select
                        aria-label="模型"
                        disabled={busy || statusLoading}
                        value={modelId}
                        onChange={(event) => {
                          const next = models.find((model) => model.modelId === event.target.value);
                          setModelId(event.target.value);
                          setEffort(next?.defaultEffort ?? next?.efforts?.[0] ?? '');
                            }}
                      >
                        {models.map((model) => (
                          <option key={model.modelId} value={model.modelId}>
                            {model.displayName ?? model.modelId}
                          </option>
                        ))}
                      </select>
                    </label>
                    {selectedModel?.catalogSource === 'bundled' ? (
                      <div className="config-notice" role="status">
                        该模型目录来自所选安装的离线快照，未确认当前账号的可用范围。
                      </div>
                    ) : null}
                    {efforts.length > 0 ? (
                      <label className="field">
                        <span>推理强度</span>
                        <select
                          aria-label="推理强度"
                          disabled={busy || statusLoading}
                          value={effort}
                          onChange={(event) => {
                            setEffort(event.target.value);
                                }}
                        >
                          {efforts.map((value) => (
                            <option key={value} value={value}>{value}</option>
                          ))}
                        </select>
                      </label>
                    ) : null}
                  </div>
                  ) : null}

                  <div className="config-form">
                    <label className="config-check">
                      <input
                        type="radio"
                        name="auth-mode"
                        disabled={busy || writeUncertain !== null}
                        checked={authMode === 'native_current'}
                        onChange={() => {
                          setAuthMode('native_current');
                            }}
                      />
                      <span>使用本机当前账号</span>
                    </label>
                    {authMode === 'native_current' ? (
                      <div className="config-readonly" role="status">
                        {authLabel(status, runtime?.kind)}
                        {status?.auth?.reasonCode === 'multiple_native_connections'
                          ? '（不猜测第一条；由该 Runtime 解析当前账号）'
                          : ''}
                      </div>
                    ) : null}
                    {authMode === 'native_current' && status?.auth?.status === 'present' ? (
                      <StatusBadge tone="complete">本机账号可用</StatusBadge>
                    ) : null}
                    {authMode === 'native_current' && status?.auth?.status === 'absent' ? (
                      <div className="config-notice" role="status">
                        <Terminal size={15} aria-hidden="true" />
                        {status.auth.reasonCode === 'native_provider_env_missing' ? (
                          <span>
                            当前工作台宿主未向 Codex 子进程提供 Provider 需要的环境变量{' '}
                            {status.auth.requiredEnvKey ? (
                              <code>{status.auth.requiredEnvKey}</code>
                            ) : null}
                            。可在启动工作台的宿主环境中设置，或由宿主显式注入后重新检查；不会改用 OpenAI 登录。
                          </span>
                        ) : (
                          <>
                            <span>需要在终端完成官方登录，工作台不会代替你登录或收集密码。</span>
                            {loginDisplay ? <code>{loginDisplay}</code> : null}
                            {loginHint ? <span>{loginHint}</span> : null}
                            {login ? loginHandoffButton(providerId, true) : null}
                          </>
                        )}
                        <button
                          type="button"
                          className="quiet-button"
                          onClick={() => void inspect(runtime, providerId)}
                        >
                          {status.auth.reasonCode === 'native_provider_env_missing'
                            ? '重新检查'
                            : '已登录，重新检查'}
                        </button>
                      </div>
                    ) : null}
                    {authMode === 'native_current' && status?.auth?.status === 'invalid' ? (
                      <div className="config-notice" role="status">
                        <AlertTriangle size={15} aria-hidden="true" />
                        <span>本机登录需要重新认证；完成官方登录后再检查。</span>
                        {loginDisplay ? <code>{loginDisplay}</code> : null}
                        {loginHint ? <span>{loginHint}</span> : null}
                        {login ? loginHandoffButton(providerId, true) : null}
                        <button
                          type="button"
                          className="quiet-button"
                          onClick={() => void inspect(runtime, providerId)}
                        >
                          重新检查
                        </button>
                      </div>
                    ) : null}
                    {authMode === 'native_current' && status?.auth?.status === 'unknown' ? (
                      <div className="config-notice" role="status">
                        <AlertTriangle size={15} aria-hidden="true" />
                        <span>无法确认本机账号状态；不会把它当作“没有登录”并要求新 Key。</span>
                        {login ? (
                          <span>
                            若尚未登录，可自行在终端运行 <code>{loginDisplay}</code>，然后重新检查。
                            {loginHint ? ` ${loginHint}` : ''}
                          </span>
                        ) : null}
                        {login ? loginHandoffButton(providerId, false) : null}
                        <button
                          type="button"
                          className="quiet-button"
                          onClick={() => void inspect(runtime, providerId)}
                        >
                          重新检查
                        </button>
                      </div>
                    ) : null}
                    {authMode === 'native_current' && status?.auth === undefined ? (
                      <div className="config-notice" role="status">
                        缺少该 Provider 的账号元数据；先重新检查。
                      </div>
                    ) : null}

                    {!nativeOnlyRuntime ? (
                    <label className="config-check">
                      <input
                        type="radio"
                        name="auth-mode"
                        disabled={busy || writeUncertain !== null}
                        checked={authMode === 'workbench_credential'}
                        onChange={() => {
                          setAuthMode('workbench_credential');
                            }}
                      />
                      <span>改用一个工作台管理的模型 Key</span>
                    </label>
                    ) : null}
                    {!nativeOnlyRuntime && authMode === 'workbench_credential' ? (
                      <>
                        {eligibleCredentials.length === 0 ? (
                          <div className="config-notice" role="status">
                            {filteredCredentials.hiddenCount > 0 && providerId !== ''
                              ? `当前没有适用于 ${providerId} 的工作台 Key（已隐藏 ${filteredCredentials.hiddenCount} 个其它供应商密钥）。`
                              : '还没有可用的工作台 Key。此路径保留原有 Keychain/Secret Service 流程。'}
                            <button type="button" className="quiet-button" onClick={onOpenConnections}>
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
                                onChange={(event) => {
                                  setCredentialId(event.target.value);
                                }}
                              >
                                <option value="">选择凭据</option>
                                {eligibleCredentials.map((credential) => (
                                  <option key={credential.credentialId} value={credential.credentialId}>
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
                      </>
                    ) : null}
                  </div>
                </>
              )}
            </div>
          </section>
        ) : null}

        {runtime !== null ? (
        <section className="settings-card">
          <header className="settings-card__header">
            <div>
              <h2>角色内容</h2>
              <p>保存只写角色与运行配置，不创建 Session、Chat 或模型请求。</p>
            </div>
          </header>
          <div className="settings-card__body">
            <label className="field">
              <span>名称</span>
              <input
                value={name}
                disabled={busy || writeUncertain !== null}
                maxLength={200}
                onChange={(event) => {
                  setName(event.target.value);
                }}
                autoFocus
              />
            </label>
            <label className="field">
              <span>说明（可选）</span>
              <textarea
                value={description}
                disabled={busy || writeUncertain !== null}
                rows={2}
                maxLength={4000}
                onChange={(event) => {
                  setDescription(event.target.value);
                }}
              />
            </label>
            <label className="field">
              <span>指令（可选）</span>
              <textarea
                value={instructions}
                disabled={busy || writeUncertain !== null}
                rows={4}
                onChange={(event) => setInstructions(event.target.value)}
              />
            </label>
            <p className="config-footnote">
              名称/说明变更会重建运行配置；失败后不会删除已成功的配置或清空当前草稿。
            </p>
          </div>
        </section>
        ) : null}
      </div>
        </div>
      </div>
      <footer className="create-workspace__footer">{footer}</footer>
    </section>
  );
}
