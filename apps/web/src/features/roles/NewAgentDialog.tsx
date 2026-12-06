import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import {
  AlertTriangle,
  ArrowLeft,
  Boxes,
  Check,
  KeyRound,
  MessageSquare,
  RefreshCw,
  Send,
  Sparkles,
  Square,
  Terminal
} from 'lucide-react';

import type {
  CredentialSummary,
  ModelSelection,
  ResourceRef,
  ResourceSummary,
  RoleSummary,
  RuntimeConfigSummary,
  RuntimeDiscoveryResult,
  RuntimeInstallation,
  RuntimeNativeModel,
  RuntimeNativeStatus
} from '../chat/types.js';
import {
  ApiError,
  chatApi,
  isMatchingCachedRuntimeStatus
} from '../../shared/api/client.js';
import { ChatMarkdown } from '../chat/ChatMarkdown.js';
import { beginObjectSave, completeObjectSave, useObjectSaving } from '../../app/objectSave.js';
import {
  BUILDER_INSPIRATION_PROMPTS,
  buildCurrentDraftSnapshot,
  createBuilderUuid,
  mergeBuilderDraft,
  type BuilderMessage
} from './AgentBuilderProtocol.js';
import {
  CREATE_AGENT_TASK_KEY,
  clearCreateAgentSession,
  patchCreateAgentSave,
  readCreateAgentForm,
  readCreateAgentSave,
  writeCreateAgentForm,
  type CreateAgentFormDraft
} from './createAgentSession.js';
import { RuntimeInstallGuide } from '../runtimes/RuntimeInstallGuide.js';
import { RuntimeBrandIcon } from '../runtimes/RuntimeBrandIcon.js';
import {
  filterCredentialsForProvider,
  isExternalCredentialRuntime,
  runtimeDisplayName,
  supportsWorkbenchCredentialMode
} from '../runtimes/runtimeCatalog.js';
import { ErrorNotice } from '../config/layout.js';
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
  readonly onOpenRuntimeConfigs: () => void;
}

const BUILDER_POLL_INTERVAL_MS = 250;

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

function findMatchingRegisteredRuntime(
  targetChoice: RuntimeInstallationOption | undefined,
  runtimes: readonly RuntimeInstallation[]
): RuntimeInstallation | undefined {
  if (targetChoice?.runtimeId === undefined) return undefined;
  return runtimes.find(
    (item) =>
      item.runtimeId === targetChoice.runtimeId &&
      item.executablePath === targetChoice.path &&
      item.kind === targetChoice.kind
  );
}

function isBuilderReadOnlyRuntime(installation: RuntimeInstallation | null): boolean {
  if (installation === null) return false;
  return (
    installation.capabilities.execution?.status === 'supported' &&
    installation.capabilities.execution?.constraints?.builderReadOnly === true
  );
}

function doesRuntimeSupportSkills(installation: RuntimeInstallation | null): boolean {
  if (installation === null) return false;
  const resourcesCap = installation.capabilities.resources;
  if (resourcesCap?.status !== 'supported') return false;
  if (
    resourcesCap.constraints?.mcpServerCredentialsRefused === true ||
    resourcesCap.constraints?.appendSystemPromptRefused === true
  ) {
    return false;
  }
  const transports = resourcesCap.constraints?.mcpTransports;
  if (Array.isArray(transports) && !transports.includes('http')) {
    return false;
  }
  return true;
}

function resolveModelSelectionFromStatus(
  next: RuntimeNativeStatus,
  options: {
    readonly selectedProvider?: string;
    readonly preserveCurrent?: boolean;
    readonly previousProviderId?: string;
    readonly previousModelId?: string;
    readonly previousEffort?: string;
    readonly storedForm?: CreateAgentFormDraft;
    readonly restoreDraftKey?: string;
    readonly draftAlreadyRestored?: boolean;
  }
): {
  readonly providerId: string;
  readonly modelId: string;
  readonly effort: string;
  readonly draftRestored: boolean;
  readonly selectionNotice?: string;
} {
  let nextProvider = '';
  let nextModel: RuntimeNativeModel | undefined;
  let nextEffort = '';
  let draftRestored = options.draftAlreadyRestored === true;
  let selectionNotice: string | undefined;

  if (
    !draftRestored &&
    options.restoreDraftKey !== undefined &&
    options.storedForm?.choiceKey === options.restoreDraftKey &&
    options.storedForm.providerId !== '' &&
    options.storedForm.modelId !== ''
  ) {
    draftRestored = true;
    const draftModel = next.models.find(
      (item) =>
        item.providerId === options.storedForm!.providerId &&
        item.modelId === options.storedForm!.modelId
    );
    if (draftModel !== undefined) {
      nextProvider = draftModel.providerId;
      nextModel = draftModel;
      nextEffort = reconcileEffortForModel(options.storedForm.effort, draftModel);
    }
  }

  if (nextModel === undefined) {
    const preserve = options.preserveCurrent === true;
    const targetProvider =
      options.selectedProvider ?? (preserve ? options.previousProviderId ?? '' : '');
    if (preserve && targetProvider !== '') {
      const inPrevProvider = next.models.filter((item) => item.providerId === targetProvider);
      if (inPrevProvider.length > 0) {
        nextProvider = targetProvider;
        const kept = inPrevProvider.find((item) => item.modelId === options.previousModelId);
        if (kept !== undefined) {
          nextModel = kept;
          nextEffort = reconcileEffortForModel(options.previousEffort ?? '', kept);
          if (
            (options.previousEffort ?? '') !== '' &&
            kept.efforts?.includes(options.previousEffort ?? '') !== true
          ) {
            selectionNotice = '之前选择的思考强度不再受当前模型支持，已重置为默认值。';
          }
        } else {
          const picked = pickDefaultRuntimeModel(next.models, targetProvider);
          nextModel = picked.model;
          nextEffort = picked.effort;
          selectionNotice = '之前选择的模型不再受当前安装支持，已重置为默认可用模型。';
        }
      }
    } else if (options.selectedProvider !== undefined) {
      const picked = pickDefaultRuntimeModel(next.models, options.selectedProvider);
      nextProvider = picked.providerId;
      nextModel = picked.model;
      nextEffort = picked.effort;
    }
  }

  if (nextModel === undefined && next.models.length > 0) {
    const picked = pickDefaultRuntimeModel(next.models, options.selectedProvider);
    nextProvider = picked.providerId;
    nextModel = picked.model;
    nextEffort = picked.effort;
  }

  return {
    providerId: nextProvider,
    modelId: nextModel?.modelId ?? '',
    effort: nextEffort,
    draftRestored,
    ...(selectionNotice === undefined ? {} : { selectionNotice })
  };
}

function defaultChoiceKeyForGroups(
  groups: ReturnType<typeof buildRuntimeBrandGroups>['brandGroups']
): string {
  const firstRegistered = groups.find((group) => group.preferred.registered);
  if (firstRegistered !== undefined) return firstRegistered.preferred.key;
  if (groups.length === 1) return groups[0]!.preferred.key;
  return '';
}

function terminalBuilderErrorFallback(state: string): string {
  return state === 'failed'
    ? 'AI 生成失败，请稍后重试或直接在右侧手动调整。'
    : 'AI 生成未确认结束，请检查或重新发送。';
}

function friendlyBuilderError(message: string): string {
  if (/timeout|timed out|超时|ETIMEDOUT/i.test(message)) {
    return '当前生成助手连接超时或未完成登录。你可以直接重试、换一个生成助手，或把描述带入手动填写。';
  }
  if (/auth|login|unauthorized|401|403|凭据|登录/i.test(message)) {
    return '当前生成助手尚未完成本机登录。请重试、切换生成助手，或直接手动填写。';
  }
  return 'AI 生成暂时没有完成。你的描述已保留，可以重试、切换生成助手，或直接手动填写。';
}

export function NewAgentDialog({
  runtimes,
  runtimePreferences = {},
  runtimeStatuses = {},
  onRuntimeStatusUpdated,
  resources = [],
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

  const sharedSkills = useMemo(
    () =>
      resources.filter(
        (item) => !item.archived && item.ownership?.kind === 'shared' && item.kind === 'skill'
      ),
    [resources]
  );
  const validSharedSkillIds = useMemo(
    () => new Set(sharedSkills.map((item) => item.resourceId)),
    [sharedSkills]
  );

  const storedForm = useRef(readCreateAgentForm()).current;
  const storedSave = useRef(readCreateAgentSave()).current;

  const initialChoiceKey = useMemo(() => {
    if (storedForm?.choiceKey !== undefined && storedForm.choiceKey !== '') {
      return storedForm.choiceKey;
    }
    return defaultChoiceKeyForGroups(brandGroups);
    // Intentionally computed once for initial hydration
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const initialOption = availableChoices.find((item) => item.key === initialChoiceKey);
  const initialRegistered = findMatchingRegisteredRuntime(initialOption, runtimes);
  const rawInitialCachedStatus =
    initialRegistered !== undefined ? runtimeStatuses[initialRegistered.runtimeId] : undefined;
  const initialCachedStatus = isMatchingCachedRuntimeStatus(rawInitialCachedStatus, initialRegistered)
    ? rawInitialCachedStatus
    : null;
  const initialResolvedSelection =
    initialCachedStatus !== null && initialOption !== undefined
      ? resolveModelSelectionFromStatus(initialCachedStatus, {
          storedForm,
          restoreDraftKey: initialOption.key,
          draftAlreadyRestored: false
        })
      : null;

  const [studioTab, setStudioTab] = useState<'ai' | 'manual'>('ai');
  const [choiceKey, setChoiceKey] = useState(initialChoiceKey);
  const [runtime, setRuntime] = useState<RuntimeInstallation | null>(initialRegistered ?? null);
  const [status, setStatus] = useState<RuntimeNativeStatus | null>(initialCachedStatus);
  const [registeringChoice, setRegisteringChoice] = useState(false);
  const [statusLoading, setStatusLoading] = useState(false);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [providerId, setProviderId] = useState(
    initialResolvedSelection?.providerId ?? storedForm?.providerId ?? ''
  );
  const [modelId, setModelId] = useState(
    initialResolvedSelection?.modelId ?? storedForm?.modelId ?? ''
  );
  const [effort, setEffort] = useState(
    initialResolvedSelection?.effort ?? storedForm?.effort ?? ''
  );
  const [authMode, setAuthMode] = useState<'native_current' | 'workbench_credential'>(
    storedForm?.authMode ?? 'native_current'
  );
  const [credentialId, setCredentialId] = useState(storedForm?.credentialId ?? '');
  const [name, setName] = useState(storedForm?.name ?? '');
  const [description, setDescription] = useState(storedForm?.description ?? '');
  const [instructions, setInstructions] = useState(storedForm?.instructions ?? '');
  const [instructionMode, setInstructionMode] = useState<'edit' | 'preview'>('edit');
  const [skillIds, setSkillIds] = useState<readonly string[]>(() =>
    (storedForm?.skillIds ?? []).filter((id) => validSharedSkillIds.has(id))
  );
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

  // AI Agent Builder Studio state
  const builderSessionIdRef = useRef<string>(createBuilderUuid());
  const [builderMessages, setBuilderMessages] = useState<readonly BuilderMessage[]>([]);
  const [builderInput, setBuilderInput] = useState('');
  const [builderActiveTurn, setBuilderActiveTurn] = useState<{
    readonly executionId: string;
    readonly operationId: string;
    readonly assistantMessageId: string;
    readonly carrierRuntimeId: string;
    readonly targetRuntimeId: string;
    readonly modelKey: string;
  } | null>(null);
  const [builderObserveError, setBuilderObserveError] = useState<string | null>(null);
  const [builderError, setBuilderError] = useState<string | null>(null);
  const [builderStopError, setBuilderStopError] = useState<string | null>(null);
  const [builderCarrierRuntimeId, setBuilderCarrierRuntimeId] = useState('');
  const builderNativeSessionRef = useRef<{
    readonly carrierRuntimeId: string;
    readonly targetRuntimeId: string;
    readonly sessionId: string;
    readonly modelKey: string;
  } | null>(null);
  const builderInputRef = useRef<HTMLTextAreaElement | null>(null);
  const builderListEndRef = useRef<HTMLDivElement | null>(null);
  const lastBuilderPromptRef = useRef('');
  const builderPollTimerRef = useRef<number | null>(null);
  const builderAbortRef = useRef<AbortController | null>(null);

  const inspectSequence = useRef(0);
  const choiceSequence = useRef(0);
  const currentRuntimeId = useRef<string | null>(initialRegistered?.runtimeId ?? null);
  const currentRuntimeRef = useRef<RuntimeInstallation | null>(initialRegistered ?? null);
  currentRuntimeRef.current = runtime;
  const currentStatusRef = useRef<RuntimeNativeStatus | null>(initialCachedStatus);
  currentStatusRef.current = status;
  const currentProviderId = useRef<string>(
    initialResolvedSelection?.providerId ?? storedForm?.providerId ?? ''
  );
  const currentModelIdRef = useRef<string>(modelId);
  currentModelIdRef.current = modelId;
  const currentEffortRef = useRef<string>(effort);
  currentEffortRef.current = effort;
  const runtimesRef = useRef(runtimes);
  runtimesRef.current = runtimes;
  const runtimeStatusesRef = useRef(runtimeStatuses);
  runtimeStatusesRef.current = runtimeStatuses;
  const autoPreselectSuppressed = useRef(false);
  const hydratedDraftSelectionRef = useRef(initialResolvedSelection?.draftRestored ?? false);
  const activatedKeyRef = useRef<string | null>(
    initialCachedStatus !== null && initialOption !== undefined ? initialOption.key : null
  );
  const backgroundAuthKeyRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  const nameInputRef = useRef<HTMLInputElement | null>(null);

  const latestFormFieldsRef = useRef({ name, description, instructions, skillIds });
  latestFormFieldsRef.current = { name, description, instructions, skillIds };
  const validSharedSkillIdsRef = useRef(validSharedSkillIds);
  validSharedSkillIdsRef.current = validSharedSkillIds;
  const lastPublishedStatusRef = useRef<RuntimeNativeStatus | undefined>(undefined);
  const reconciledAppStatusRef = useRef<RuntimeNativeStatus | undefined>(undefined);
  const notifyRuntimeStatusUpdated = useCallback(
    (next: RuntimeNativeStatus) => {
      lastPublishedStatusRef.current = next;
      onRuntimeStatusUpdated?.(next);
    },
    [onRuntimeStatusUpdated]
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      choiceSequence.current += 1;
      inspectSequence.current += 1;
      activatedKeyRef.current = null;
      if (builderPollTimerRef.current !== null) {
        window.clearTimeout(builderPollTimerRef.current);
        builderPollTimerRef.current = null;
      }
      builderAbortRef.current?.abort();
      builderAbortRef.current = null;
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
      instructions,
      skillIds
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
    providerId,
    skillIds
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

  const targetRuntimeSupportsSkills = useMemo(
    () => doesRuntimeSupportSkills(runtime),
    [runtime]
  );
  const targetRuntimeSupportsSkillsRef = useRef(targetRuntimeSupportsSkills);
  targetRuntimeSupportsSkillsRef.current = targetRuntimeSupportsSkills;
  const hasIncompatibleSkills =
    runtime !== null && skillIds.length > 0 && !targetRuntimeSupportsSkills;

  const skillDeliveryNotice = useMemo(() => {
    if (runtime === null || doesRuntimeSupportSkills(runtime)) return undefined;
    const resourcesCap = runtime.capabilities.resources;
    if (resourcesCap?.status === 'unsupported') {
      return `当前 Runtime（${runtimeDisplayName(runtime.kind, runtime.brand)}）不支持会话级 Skill 挂载；可直接将规范写入「系统指令」。`;
    }
    if (resourcesCap?.constraints?.mcpServerCredentialsRefused === true) {
      return '当前 Runtime（如 Antigravity）暂不支持会话级按需 Skill 投递；可切换至 OpenCode / Codex / Claude Code / Pi，或直接写入「系统指令」。';
    }
    return `当前 Runtime（${runtimeDisplayName(runtime.kind, runtime.brand)}）暂不支持会话级按需 Skill 投递；可直接写入「系统指令」。`;
  }, [runtime]);

  useEffect(() => {
    if (
      credentialId !== '' &&
      !eligibleCredentials.some((credential) => credential.credentialId === credentialId)
    ) {
      setCredentialId('');
    }
  }, [credentialId, eligibleCredentials]);

  const commitStatusSnapshot = useCallback((next: RuntimeNativeStatus | null) => {
    currentStatusRef.current = next;
    setStatus(next);
  }, []);

  const commitModelSelection = useCallback(
    (nextProviderId: string, nextModelId: string, nextEffort: string) => {
      currentProviderId.current = nextProviderId;
      currentModelIdRef.current = nextModelId;
      currentEffortRef.current = nextEffort;
      setProviderId(nextProviderId);
      setModelId(nextModelId);
      setEffort(nextEffort);
    },
    []
  );

  const isStrictlyOlderCheckedAt = (incomingCheckedAt: string, existingCheckedAt: string): boolean => {
    const nextMs = Date.parse(incomingCheckedAt);
    const currMs = Date.parse(existingCheckedAt);
    return Number.isFinite(nextMs) && Number.isFinite(currMs)
      ? nextMs < currMs
      : incomingCheckedAt < existingCheckedAt;
  };

  const shouldCommitInspectResponse = useCallback(
    (
      target: RuntimeInstallation,
      token: number,
      candidate: RuntimeNativeStatus,
      options?: {
        readonly expectedProvider?: string;
        readonly silentIfCached?: boolean;
        readonly forceRefresh?: boolean;
      }
    ): boolean => {
      if (
        !mountedRef.current ||
        token !== inspectSequence.current ||
        currentRuntimeId.current !== target.runtimeId
      ) {
        return false;
      }
      const liveTarget =
        runtimesRef.current.find((item) => item.runtimeId === target.runtimeId) ??
        currentRuntimeRef.current ??
        target;
      if (!isMatchingCachedRuntimeStatus(candidate, liveTarget)) {
        return false;
      }
      if (
        options?.expectedProvider !== undefined &&
        options.expectedProvider !== '' &&
        (options?.silentIfCached === true || options?.forceRefresh !== true) &&
        currentProviderId.current !== options.expectedProvider
      ) {
        return false;
      }
      if (options?.forceRefresh !== true) {
        const curLocal = currentStatusRef.current;
        if (
          curLocal !== null &&
          curLocal.runtimeId === target.runtimeId &&
          isMatchingCachedRuntimeStatus(curLocal, liveTarget) &&
          isStrictlyOlderCheckedAt(candidate.checkedAt, curLocal.checkedAt)
        ) {
          return false;
        }
        const curApp = runtimeStatusesRef.current[target.runtimeId];
        if (
          isMatchingCachedRuntimeStatus(curApp, liveTarget) &&
          isStrictlyOlderCheckedAt(candidate.checkedAt, curApp.checkedAt)
        ) {
          return false;
        }
      }
      return true;
    },
    []
  );

  const applyResolvedStatus = useCallback(
    (
      target: RuntimeInstallation,
      next: RuntimeNativeStatus,
      options?: {
        readonly selectedProvider?: string;
        readonly preserveCurrent?: boolean;
        readonly restoreDraftKey?: string;
      }
    ) => {
      commitStatusSnapshot(next);
      const resolved = resolveModelSelectionFromStatus(next, {
        ...(options?.selectedProvider === undefined ? {} : { selectedProvider: options.selectedProvider }),
        ...(options?.preserveCurrent === undefined ? {} : { preserveCurrent: options.preserveCurrent }),
        previousProviderId: currentProviderId.current,
        previousModelId: currentModelIdRef.current,
        previousEffort: currentEffortRef.current,
        storedForm,
        ...(options?.restoreDraftKey === undefined ? {} : { restoreDraftKey: options.restoreDraftKey }),
        draftAlreadyRestored: hydratedDraftSelectionRef.current
      });
      hydratedDraftSelectionRef.current = resolved.draftRestored;
      if (resolved.selectionNotice !== undefined) {
        setNotice(resolved.selectionNotice);
      }
      commitModelSelection(resolved.providerId, resolved.modelId, resolved.effort);
      return resolved.providerId;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [commitModelSelection, commitStatusSnapshot]
  );

  const inspect = useCallback(
    async (
      target: RuntimeInstallation,
      selectedProvider?: string,
      options?: {
        readonly preserveCurrent?: boolean;
        readonly restoreDraftKey?: string;
        readonly refresh?: boolean;
        readonly silentIfCached?: boolean;
      }
    ) => {
      const token = ++inspectSequence.current;
      const forceRefresh = options?.refresh === true;
      const silentIfCached = options?.silentIfCached === true;
      currentRuntimeId.current = target.runtimeId;
      currentRuntimeRef.current = target;
      if (!silentIfCached) {
        setStatusLoading(true);
      }
      setStatusError(null);
      try {
        const next = await chatApi.nativeStatus(
          target.runtimeId,
          selectedProvider,
          ...(forceRefresh ? ([{ refresh: true }] as const) : ([] as const))
        );
        if (
          !shouldCommitInspectResponse(target, token, next, {
            ...(selectedProvider === undefined ? {} : { expectedProvider: selectedProvider }),
            silentIfCached,
            forceRefresh
          })
        ) {
          return;
        }
        notifyRuntimeStatusUpdated(next);
        const resolvedProvider = applyResolvedStatus(target, next, {
          ...(selectedProvider === undefined ? {} : { selectedProvider }),
          ...(options?.preserveCurrent === undefined ? {} : { preserveCurrent: options.preserveCurrent }),
          ...(options?.restoreDraftKey === undefined ? {} : { restoreDraftKey: options.restoreDraftKey })
        });

        if (selectedProvider === undefined && resolvedProvider !== '' && next.auth?.providerId !== resolvedProvider) {
          const withAuth = await chatApi.nativeStatus(target.runtimeId, resolvedProvider);
          if (
            !shouldCommitInspectResponse(target, token, withAuth, {
              expectedProvider: resolvedProvider,
              silentIfCached,
              forceRefresh: false
            })
          ) {
            return;
          }
          notifyRuntimeStatusUpdated(withAuth);
          commitStatusSnapshot(withAuth);
        }
      } catch (inspectionError) {
        if (
          !mountedRef.current ||
          token !== inspectSequence.current ||
          currentRuntimeId.current !== target.runtimeId
        ) {
          return;
        }
        if (silentIfCached) {
          return;
        }
        commitStatusSnapshot(null);
        commitModelSelection('', '', '');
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
    [applyResolvedStatus, commitModelSelection, commitStatusSnapshot, notifyRuntimeStatusUpdated, shouldCommitInspectResponse]
  );

  // When mount had a synchronous cached status whose default provider didn't match auth.providerId,
  // project provider auth quietly in the background without blocking UI.
  useEffect(() => {
    if (
      initialCachedStatus === null ||
      initialRegistered === undefined ||
      providerId === '' ||
      initialCachedStatus.auth?.providerId === providerId
    ) {
      return;
    }
    const bgKey = `${initialRegistered.runtimeId}:${providerId}`;
    if (backgroundAuthKeyRef.current === bgKey) return;
    backgroundAuthKeyRef.current = bgKey;
    void inspect(initialRegistered, providerId, { preserveCurrent: true, silentIfCached: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const activateChoice = useCallback(
    async (
      targetChoice: RuntimeInstallationOption,
      options?: { readonly restoreDraft?: boolean; readonly flushSyncRender?: boolean }
    ) => {
      if (busy) return;
      const selectSeq = ++choiceSequence.current;
      inspectSequence.current += 1;
      activatedKeyRef.current = targetChoice.key;

      const registeredMatch = findMatchingRegisteredRuntime(targetChoice, runtimes);
      if (registeredMatch !== undefined) {
        const rawCached = runtimeStatusesRef.current[registeredMatch.runtimeId];
        const cached = isMatchingCachedRuntimeStatus(rawCached, registeredMatch)
          ? rawCached
          : undefined;
        let resolvedProviderForBgInspect = '';
        const commitCached = () => {
          setChoiceKey(targetChoice.key);
          setStatusError(null);
          setError(null);
          setNotice(null);
          setLoginFallback(null);
          setRegisteringChoice(false);
          currentRuntimeRef.current = registeredMatch;
          setRuntime(registeredMatch);
          currentRuntimeId.current = registeredMatch.runtimeId;
          if (cached !== undefined) {
            setStatusLoading(false);
            resolvedProviderForBgInspect = applyResolvedStatus(registeredMatch, cached, {
              ...(options?.restoreDraft === true ? { restoreDraftKey: targetChoice.key } : {})
            });
          } else {
            commitStatusSnapshot(null);
            commitModelSelection('', '', '');
            setStatusLoading(true);
          }
        };
        if (options?.flushSyncRender === true) {
          flushSync(commitCached);
        } else {
          commitCached();
        }
        if (cached !== undefined) {
          if (
            resolvedProviderForBgInspect !== '' &&
            cached.auth?.providerId !== resolvedProviderForBgInspect
          ) {
            void inspect(registeredMatch, resolvedProviderForBgInspect, {
              preserveCurrent: true,
              silentIfCached: true
            });
          }
          return;
        }
        await inspect(registeredMatch, undefined, {
          ...(options?.restoreDraft === true ? { restoreDraftKey: targetChoice.key } : {})
        });
        return;
      }

      setChoiceKey(targetChoice.key);
      setStatusError(null);
      setError(null);
      setNotice(null);
      setLoginFallback(null);

      // Passive unregistered discovery candidate: explicitly register first.
      setRegisteringChoice(true);
      setStatusLoading(true);
      currentRuntimeRef.current = null;
      setRuntime(null);
      commitStatusSnapshot(null);
      commitModelSelection('', '', '');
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
        currentRuntimeRef.current = registered;
        setRuntime(registered);
        setRegisteringChoice(false);
        await inspect(registered, undefined, {
          ...(options?.restoreDraft === true ? { restoreDraftKey: targetChoice.key } : {})
        });
      } catch (registrationError) {
        if (!mountedRef.current || selectSeq !== choiceSequence.current) return;
        currentRuntimeRef.current = null;
        setRuntime(null);
        commitStatusSnapshot(null);
        setRegisteringChoice(false);
        setStatusLoading(false);
        setStatusError(
          registrationError instanceof Error ? registrationError.message : String(registrationError)
        );
      }
    },
    [applyResolvedStatus, busy, commitModelSelection, commitStatusSnapshot, inspect, onRuntimeRegistered, runtimes]
  );

  useEffect(() => {
    if (nativeOnlyRuntime && authMode !== 'native_current') {
      setAuthMode('native_current');
    }
  }, [authMode, nativeOnlyRuntime, providerId, runtime]);

  // Keep choice synchronized with available installations and auto-select first preferred registered brand.
  useEffect(() => {
    if (choiceKey !== '' && !availableChoices.some((item) => item.key === choiceKey)) {
      autoPreselectSuppressed.current = true;
      activatedKeyRef.current = null;
      choiceSequence.current += 1;
      inspectSequence.current += 1;
      currentRuntimeId.current = null;
      currentRuntimeRef.current = null;
      setChoiceKey('');
      setRuntime(null);
      commitStatusSnapshot(null);
      setRegisteringChoice(false);
      setStatusLoading(false);
      setStatusError(null);
      commitModelSelection('', '', '');
      return;
    }

    if (choiceKey === '' && !autoPreselectSuppressed.current) {
      const defaultKey = defaultChoiceKeyForGroups(brandGroups);
      const defaultOption = availableChoices.find((item) => item.key === defaultKey);
      if (defaultOption !== undefined && activatedKeyRef.current !== defaultOption.key) {
        void activateChoice(defaultOption, { restoreDraft: true });
      }
      return;
    }

    if (choice !== undefined && activatedKeyRef.current !== choice.key) {
      void activateChoice(choice, { restoreDraft: true });
    }
  }, [activateChoice, availableChoices, brandGroups, choice, choiceKey]);

  // Synchronize matching App.runtimeStatuses updates (both initial hydration when status===null
  // and newer background/workspace updates while already open, preserving valid user selections).
  useEffect(() => {
    if (runtime === null || choice === undefined || registeringChoice || statusLoading || busy) {
      return;
    }
    const rawCached = runtimeStatuses[runtime.runtimeId];
    if (!isMatchingCachedRuntimeStatus(rawCached, runtime)) return;
    if (
      rawCached === status ||
      rawCached === lastPublishedStatusRef.current ||
      reconciledAppStatusRef.current === rawCached
    ) {
      return;
    }
    if (status !== null && isStrictlyOlderCheckedAt(rawCached.checkedAt, status.checkedAt)) {
      return;
    }
    reconciledAppStatusRef.current = rawCached;
    inspectSequence.current += 1;
    setStatusLoading(false);
    const resolvedProvider =
      status === null
        ? applyResolvedStatus(runtime, rawCached, { restoreDraftKey: choice.key })
        : applyResolvedStatus(runtime, rawCached, { preserveCurrent: true });
    if (resolvedProvider !== '' && rawCached.auth?.providerId !== resolvedProvider) {
      void inspect(runtime, resolvedProvider, {
        preserveCurrent: true,
        silentIfCached: true
      });
    }
  }, [applyResolvedStatus, busy, choice, inspect, registeringChoice, runtime, runtimeStatuses, status, statusLoading]);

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
  const ownedAuth = status !== null && loginOwned ? status.auth : undefined;
  const ownedStatus =
    status === null ? null : loginOwned ? status : { ...status, auth: undefined, login: undefined };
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

  const authReady =
    authMode === 'workbench_credential'
      ? selectedCredential !== undefined
      : status?.auth?.status === 'present' &&
        runtime !== null &&
        status.runtimeId === runtime.runtimeId &&
        status.auth?.providerId === providerId;

  const builderCarrierOptions = useMemo(() => {
    return runtimes
      .filter((installation) => isBuilderReadOnlyRuntime(installation))
      .map((installation) => {
        const localStatus =
          runtime !== null &&
          installation.runtimeId === runtime.runtimeId &&
          status?.runtimeId === installation.runtimeId
            ? status
            : undefined;
        const cached = isMatchingCachedRuntimeStatus(localStatus, installation)
          ? localStatus
          : runtimeStatuses[installation.runtimeId];
        const matched = isMatchingCachedRuntimeStatus(cached, installation);
        const picked =
          cached !== undefined
            ? pickDefaultRuntimeModel(cached.models, cached.auth?.providerId)
            : { providerId: '', model: undefined, effort: '' };
        const workbenchReady =
          installation.runtimeId === runtime?.runtimeId &&
          authMode === 'workbench_credential' &&
          selectedCredential !== undefined &&
          providerId !== '' &&
          modelId !== '';
        const nativeReady = matched && cached?.auth?.status === 'present';
        const ready =
          workbenchReady ||
          (nativeReady && picked.providerId !== '' && picked.model !== undefined);
        return {
          runtime: installation,
          label: runtimeDisplayName(installation.kind, installation.brand),
          ready,
          providerId: workbenchReady ? providerId : picked.providerId,
          modelId: workbenchReady ? modelId : picked.model?.modelId ?? '',
          effort: workbenchReady ? effort : picked.effort,
          authSource: workbenchReady
            ? ('workbench_credential' as const)
            : ('native_current' as const),
          credentialId: workbenchReady
            ? selectedCredential?.credentialId
            : undefined
        };
      })
      .sort((left, right) => {
        if (left.ready !== right.ready) return left.ready ? -1 : 1;
        const kindRank = (kind: string): number =>
          kind === 'codex' ? 0 : kind === 'claude' ? 1 : 2;
        const kindDiff =
          kindRank(left.runtime.kind) - kindRank(right.runtime.kind);
        if (kindDiff !== 0) return kindDiff;
        const leftPreferred =
          runtimePreferences[left.runtime.kind] === left.runtime.runtimeId ? 0 : 1;
        const rightPreferred =
          runtimePreferences[right.runtime.kind] === right.runtime.runtimeId ? 0 : 1;
        if (leftPreferred !== rightPreferred) return leftPreferred - rightPreferred;
        return left.label.localeCompare(right.label, 'zh-CN');
      });
  }, [
    authMode,
    effort,
    modelId,
    providerId,
    runtime,
    runtimePreferences,
    runtimes,
    runtimeStatuses,
    selectedCredential,
    status
  ]);

  const defaultBuilderCarrier =
    builderCarrierOptions.find((item) => item.ready) ?? builderCarrierOptions[0];
  const selectedBuilderCarrier =
    builderCarrierOptions.find(
      (item) => item.runtime.runtimeId === builderCarrierRuntimeId
    ) ?? defaultBuilderCarrier;
  const effectiveBuilderCarrier = selectedBuilderCarrier?.ready
    ? {
        runtime: selectedBuilderCarrier.runtime,
        providerId: selectedBuilderCarrier.providerId,
        modelId: selectedBuilderCarrier.modelId,
        ...(selectedBuilderCarrier.effort !== ''
          ? { effort: selectedBuilderCarrier.effort }
          : {}),
        authSource: selectedBuilderCarrier.authSource,
        ...(selectedBuilderCarrier.credentialId !== undefined
          ? { credentialId: selectedBuilderCarrier.credentialId }
          : {})
      }
    : null;

  const canSendBuilder = effectiveBuilderCarrier !== null;
  const noReadOnlyCarrierAvailable = builderCarrierOptions.length === 0;
  const noReadyBuilderCarrier =
    builderCarrierOptions.length > 0 &&
    !builderCarrierOptions.some((option) => option.ready);
  const builderCarrierKey =
    effectiveBuilderCarrier === null
      ? ''
      : `${effectiveBuilderCarrier.runtime.runtimeId}|${effectiveBuilderCarrier.providerId}|${effectiveBuilderCarrier.modelId}|${runtime?.runtimeId ?? ''}|${providerId}|${modelId}`;

  useEffect(() => {
    const ref = builderNativeSessionRef.current;
    if (ref === null) return;
    if (
      effectiveBuilderCarrier === null ||
      runtime === null ||
      ref.carrierRuntimeId !== effectiveBuilderCarrier.runtime.runtimeId ||
      ref.targetRuntimeId !== runtime.runtimeId ||
      ref.modelKey !== builderCarrierKey
    ) {
      builderNativeSessionRef.current = null;
    }
  }, [builderCarrierKey, effectiveBuilderCarrier, runtime]);

  const pollBuilderTurn = useCallback(
    (turn: {
      readonly executionId: string;
      readonly assistantMessageId: string;
      readonly carrierRuntimeId: string;
      readonly targetRuntimeId: string;
      readonly modelKey: string;
    }) => {
      if (builderPollTimerRef.current !== null) {
        window.clearTimeout(builderPollTimerRef.current);
        builderPollTimerRef.current = null;
      }
      builderAbortRef.current?.abort();
      const controller = new AbortController();
      builderAbortRef.current = controller;
      setBuilderObserveError(null);

      const step = async () => {
        try {
          const snap = await chatApi.getAgentBuilderTurn(turn.executionId, controller.signal);
          if (!mountedRef.current || controller.signal.aborted) return;
          setBuilderObserveError(null);

          if (snap.state === 'succeeded') {
            setBuilderStopError(null);
            if (
              snap.nativeSessionRef !== undefined &&
              snap.nativeSessionRef.runtimeId === turn.carrierRuntimeId
            ) {
              builderNativeSessionRef.current = {
                carrierRuntimeId: snap.nativeSessionRef.runtimeId,
                targetRuntimeId: turn.targetRuntimeId,
                sessionId: snap.nativeSessionRef.sessionId,
                modelKey: turn.modelKey
              };
            }
            let draftApplied = false;
            const resolvedDraft = snap.draft ?? undefined;
            if (resolvedDraft !== undefined) {
              const allowSkills = targetRuntimeSupportsSkillsRef.current;
              const draftForMerge = allowSkills
                ? resolvedDraft
                : {
                    ...(resolvedDraft.name === undefined ? {} : { name: resolvedDraft.name }),
                    ...(resolvedDraft.description === undefined
                      ? {}
                      : { description: resolvedDraft.description }),
                    ...(resolvedDraft.instructions === undefined
                      ? {}
                      : { instructions: resolvedDraft.instructions })
                  };
              const merged = mergeBuilderDraft(
                latestFormFieldsRef.current,
                draftForMerge,
                validSharedSkillIdsRef.current
              );
              if (merged.changedFields.length > 0) {
                draftApplied = true;
                setName(merged.next.name);
                setDescription(merged.next.description);
                setInstructions(merged.next.instructions);
                if (allowSkills) {
                  setSkillIds(merged.next.skillIds);
                }
                setNotice(
                  `AI 已自动填入：${merged.changedFields.join('、')}；右侧可继续自由修改或补充。`
                );
              }
            }
            setBuilderMessages((prev) =>
              prev.map((msg) =>
                msg.id === turn.assistantMessageId
                  ? {
                      ...msg,
                      text:
                        snap.replyText !== ''
                          ? snap.replyText
                          : resolvedDraft !== undefined
                            ? '已为你生成智能体草稿，并在右侧同步更新。'
                            : '已完成。',
                      status: 'done',
                      draftApplied,
                      draftParseFailed: snap.draftParseFailed
                    }
                  : msg
              )
            );
            setBuilderObserveError(null);
            setBuilderActiveTurn(null);
            return;
          }

          if (snap.state === 'interrupted') {
            setBuilderStopError(null);
            setBuilderMessages((prev) =>
              prev.map((msg) =>
                msg.id === turn.assistantMessageId
                  ? {
                      ...msg,
                      text: snap.replyText || msg.text || '已停止生成。',
                      status: 'interrupted'
                    }
                  : msg
              )
            );
            setBuilderObserveError(null);
            setBuilderActiveTurn(null);
            return;
          }

          if (snap.state === 'failed') {
            setBuilderStopError(null);
            const msgText = snap.errorMessage ?? terminalBuilderErrorFallback(snap.state);
            setBuilderError(msgText);
            setBuilderInput((current) =>
              current.trim() === '' ? lastBuilderPromptRef.current : current
            );
            setBuilderMessages((prev) =>
              prev.flatMap((msg) => {
                if (msg.id !== turn.assistantMessageId) return [msg];
                const text = snap.replyText || msg.text;
                return text.trim() === ''
                  ? []
                  : [{ ...msg, text, status: 'error', errorMessage: msgText }];
              })
            );
            setBuilderObserveError(null);
            setBuilderActiveTurn(null);
            return;
          }

          // Non-terminal ('preparing' / 'running' / 'unknown'): preserve active turn, update text, keep polling
          setBuilderMessages((prev) =>
            prev.map((msg) =>
              msg.id === turn.assistantMessageId
                ? { ...msg, text: snap.replyText || msg.text }
                : msg
            )
          );
          builderPollTimerRef.current = window.setTimeout(() => {
            void step();
          }, BUILDER_POLL_INTERVAL_MS);
        } catch (pollError) {
          if (!mountedRef.current || controller.signal.aborted) return;
          const message = pollError instanceof Error ? pollError.message : String(pollError);
          if (
            pollError instanceof ApiError &&
            pollError.status === 404 &&
            pollError.reasonCode === 'builder_turn_not_found'
          ) {
            setBuilderError(message);
            setBuilderStopError(null);
            setBuilderInput((current) =>
              current.trim() === '' ? lastBuilderPromptRef.current : current
            );
            setBuilderObserveError(null);
            setBuilderMessages((prev) =>
              prev.filter((msg) => msg.id !== turn.assistantMessageId)
            );
            setBuilderActiveTurn(null);
            return;
          }
          // Transient error or non-builder_turn_not_found HTTP failure: keep builderActiveTurn for retry/stop
          builderPollTimerRef.current = null;
          setBuilderObserveError(message);
        }
      };

      void step();
    },
    []
  );

  const sendBuilderMessage = async (options?: {
    readonly prompt?: string;
    readonly carrierRuntimeId?: string;
  }) => {
    const carrierOption =
      options?.carrierRuntimeId !== undefined
        ? builderCarrierOptions.find(
            (item) => item.runtime.runtimeId === options.carrierRuntimeId
          )
        : selectedBuilderCarrier;
    const trimmed = (options?.prompt ?? builderInput).trim();
    if (trimmed === '' || builderActiveTurn !== null || busy) return;
    if (carrierOption === undefined || !carrierOption.ready || runtime === null) {
      setBuilderError(
        noReadOnlyCarrierAvailable
          ? 'AI 草稿生成需要本机已登录的 Codex 或 Claude Code 提供只读/Plan 受限执行环境；你仍可在右侧完整自定义所有配置并创建智能体。'
          : '请先在右侧选择一个可用本机 Runtime、模型并确认账号已就绪，再使用 AI 帮我写。'
      );
      return;
    }

    const operationId = createBuilderUuid();
    const userMessageId = createBuilderUuid();
    const assistantMessageId = createBuilderUuid();
    const carrierRuntimeId = carrierOption.runtime.runtimeId;
    const targetRuntimeId = runtime.runtimeId;
    const carrierKey = `${carrierOption.runtime.runtimeId}|${carrierOption.providerId}|${carrierOption.modelId}|${runtime.runtimeId}|${providerId}|${modelId}`;
    const matchingRef =
      builderNativeSessionRef.current !== null &&
      builderNativeSessionRef.current.carrierRuntimeId === carrierRuntimeId &&
      builderNativeSessionRef.current.targetRuntimeId === targetRuntimeId &&
      builderNativeSessionRef.current.modelKey === carrierKey
        ? {
            runtimeId: builderNativeSessionRef.current.carrierRuntimeId,
            sessionId: builderNativeSessionRef.current.sessionId
          }
        : undefined;
    const currentDraft = buildCurrentDraftSnapshot({
      name,
      description,
      instructions,
      skillIds
    });

    setBuilderError(null);
    setBuilderStopError(null);
    setBuilderObserveError(null);
    lastBuilderPromptRef.current = trimmed;
    setBuilderInput('');
    setBuilderMessages((prev) => [
      ...prev,
      { id: userMessageId, role: 'user', text: trimmed },
      { id: assistantMessageId, role: 'assistant', text: '', status: 'streaming' }
    ]);

    try {
      const receipt = await chatApi.startAgentBuilderTurn({
        sessionId: builderSessionIdRef.current,
        operationId,
        runtimeId: carrierRuntimeId,
        model: {
          providerId: carrierOption.providerId,
          modelId: carrierOption.modelId
        },
        ...(carrierOption.effort !== ''
          ? { thinking: { variant: carrierOption.effort } }
          : {}),
        authSource: carrierOption.authSource,
        ...(carrierOption.authSource === 'workbench_credential' &&
        carrierOption.credentialId !== undefined
          ? { credentialId: carrierOption.credentialId }
          : {}),
        userRequest: trimmed,
        currentDraft,
        targetRuntime: {
          kind: runtime.kind,
          displayName: runtimeDisplayName(runtime.kind, runtime.brand),
          ...(modelId.trim() !== '' ? { modelId: modelId.trim() } : {}),
          supportsSkills: targetRuntimeSupportsSkills
        },
        ...(matchingRef === undefined ? {} : { nativeSessionRef: matchingRef })
      });
      if (!mountedRef.current) return;
      const nextTurn = {
        executionId: receipt.executionId,
        operationId,
        assistantMessageId,
        carrierRuntimeId,
        targetRuntimeId,
        modelKey: carrierKey
      };
      setBuilderActiveTurn(nextTurn);
      pollBuilderTurn({
        executionId: receipt.executionId,
        assistantMessageId,
        carrierRuntimeId,
        targetRuntimeId,
        modelKey: carrierKey
      });
    } catch (startError) {
      if (!mountedRef.current) return;
      const message = startError instanceof Error ? startError.message : String(startError);
      setBuilderError(message);
      setBuilderInput((current) => (current.trim() === '' ? trimmed : current));
      setBuilderMessages((prev) =>
        prev.filter((msg) => msg.id !== assistantMessageId)
      );
      setBuilderActiveTurn(null);
    }
  };

  const stopBuilderTurn = async () => {
    if (builderActiveTurn === null) return;
    try {
      await chatApi.interruptAgentBuilderTurn(builderActiveTurn.executionId, createBuilderUuid());
      if (!mountedRef.current) return;
      setBuilderError(null);
      setBuilderStopError(null);
      setBuilderObserveError(null);
      pollBuilderTurn({
        executionId: builderActiveTurn.executionId,
        assistantMessageId: builderActiveTurn.assistantMessageId,
        carrierRuntimeId: builderActiveTurn.carrierRuntimeId,
        targetRuntimeId: builderActiveTurn.targetRuntimeId,
        modelKey: builderActiveTurn.modelKey
      });
    } catch (stopError) {
      if (!mountedRef.current) return;
      setBuilderStopError(
        stopError instanceof Error ? stopError.message : String(stopError)
      );
    }
  };

  useEffect(() => {
    builderListEndRef.current?.scrollIntoView?.({ block: 'end' });
  }, [builderMessages]);

  useEffect(() => {
    const frame = window.requestAnimationFrame(() => {
      if (studioTab === 'manual') {
        nameInputRef.current?.focus();
      } else {
        builderInputRef.current?.focus();
      }
    });
    return () => window.cancelAnimationFrame(frame);
  }, [studioTab]);

  const toggleSkill = (resourceId: string) => {
    setSkillIds((current) =>
      current.includes(resourceId)
        ? current.filter((item) => item !== resourceId)
        : [...current, resourceId]
    );
  };

  const submit = async (startChat: boolean) => {
    if (busy || writeUncertain !== null) return;
    if (choice === undefined) {
      setError('请先选择一个本机 Runtime 安装。');
      return;
    }
    if (name.trim() === '') {
      setError('请填写智能体名称。');
      setStudioTab('manual');
      nameInputRef.current?.focus();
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
    if (hasIncompatibleSkills) {
      setError(
        `当前所选 Runtime（${previewBrandName ?? runtime?.kind ?? ''}）不支持按需 Skill 投递；请先点击「移除已选 Skills」或切换到支持 Skill 的 Runtime。`
      );
      setStudioTab('manual');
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

      const selectedSkillRefs: readonly ResourceRef[] = skillIds
        .map((id) => sharedSkills.find((item) => item.resourceId === id))
        .filter((item): item is ResourceSummary => item !== undefined)
        .map((item) => ({ resourceId: item.resourceId, revision: item.revision }));

      const role = await chatApi.createRole({
        name: name.trim(),
        description: description.trim(),
        instructions: instructions.trim(),
        runtimeConfigId: configId,
        ...(selectedSkillRefs.length > 0 ? { resources: selectedSkillRefs } : {})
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

  const canSubmit =
    !busy &&
    writeUncertain === null &&
    choice !== undefined &&
    runtime !== null &&
    !registeringChoice &&
    !statusLoading &&
    providerId !== '' &&
    modelId !== '' &&
    authReady &&
    !hasIncompatibleSkills;

  const previewBrandName =
    selectedBrandGroup?.displayName ??
    (runtime ? runtimeDisplayName(runtime.kind, runtime.brand) : undefined);
  const previewModelName = selectedModel?.displayName ?? (modelId || undefined);
  const previewEffort = efforts.length > 0 && effort ? formatEffortLabel(effort) : undefined;
  const nativeAuthNeedsAttention =
    authMode === 'native_current' &&
    ownedAuth !== undefined &&
    ownedAuth.status !== 'present';

  const builderCarrierHint = (() => {
    if (effectiveBuilderCarrier === null) {
      return noReadOnlyCarrierAvailable
        ? '需安装并登录 Codex CLI 或 Claude Code 作为只读生成助手'
        : '所选生成助手尚未完成本机登录或模型检查；请切换或完成登录后重试';
    }
    const base =
      effectiveBuilderCarrier.runtime.kind === 'codex'
        ? '空白隔离目录 · Codex 只读沙箱（已禁用宿主继承 MCP 与写入修改）'
        : '空白隔离目录 · Claude Plan 受限模式（已禁用读写、命令与宿主配置）';
    return previewBrandName
      ? `${base} · 生成配置将绑定至 ${previewBrandName}`
      : base;
  })();

  const builderHeaderRuntimeLabel = (() => {
    if (selectedBuilderCarrier !== undefined && previewBrandName) {
      return `${selectedBuilderCarrier.label} 只读载体 · 目标：${previewBrandName}`;
    }
    if (previewBrandName) {
      return `${previewBrandName}${previewModelName ? ` · ${previewModelName}` : ''}`;
    }
    return '请先在右侧选中 Runtime';
  })();

  const alternateBuilderCarrier = builderCarrierOptions.find(
    (option) =>
      option.ready &&
      option.runtime.runtimeId !== selectedBuilderCarrier?.runtime.runtimeId
  );

  const carryBuilderInputToManual = () => {
    const prompt = (builderInput.trim() || lastBuilderPromptRef.current).slice(0, 4000);
    if (prompt !== '') {
      setDescription(prompt);
      if (instructions.trim() === '') setInstructions(prompt);
    }
    setStudioTab('manual');
    setError(null);
    window.requestAnimationFrame(() => nameInputRef.current?.focus());
  };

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
          <p>用一句话让 AI 帮写草稿，或直接手动点选 Runtime、模型与可选指令。</p>
        </div>

        <div className="segmented create-studio-mode-switch" role="group" aria-label="创建方式切换">
          <button
            type="button"
            aria-pressed={studioTab === 'ai'}
            onClick={() => setStudioTab('ai')}
          >
            ✦ AI 帮我写
          </button>
          <button
            type="button"
            aria-pressed={studioTab === 'manual'}
            onClick={() => setStudioTab('manual')}
          >
            自定义表单
          </button>
        </div>
      </header>

      <div className="create-workspace__body">
        <div className="create-workspace__inner create-workspace__inner--studio-split">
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

          <div className={`create-studio-grid${studioTab === 'manual' ? ' is-manual' : ''}`}>
            {/* Left column: AI Agent Builder Conversation */}
            <aside
              className={`create-builder-pane${studioTab !== 'ai' ? ' create-studio-pane--hidden' : ''}`}
              aria-label="AI 帮我写对话助手"
            >
              <header className="create-builder-pane__header">
                <span className="create-builder-pane__badge">
                  <Sparkles size={13} aria-hidden="true" />
                  AI 帮我写
                </span>
                <span className="create-builder-pane__runtime">
                  {builderHeaderRuntimeLabel}
                </span>
              </header>

              <div className="create-builder-pane__messages">
                {noReadOnlyCarrierAvailable || noReadyBuilderCarrier ? (
                  <div className="config-notice config-notice--attention" role="status">
                    <AlertTriangle size={15} aria-hidden="true" />
                    <span>
                      AI 草稿生成需要本机已登录的 Codex CLI 或 Claude Code
                      提供只读/Plan 受限并隔离宿主配置的执行环境；你仍可在右侧完整自定义所有配置并创建智能体。
                    </span>
                  </div>
                ) : null}

                {builderMessages.length === 0 ? (
                  <div className="create-builder-empty">
                    <h2>✨ 让 AI 帮你从一句话生成智能体</h2>
                    <p>
                      描述你想要的能力、审查规范或协作风格；AI 会通过受限只读/Plan 规划直接把名称、简介、系统指令和可用 Skills 填入右侧表单。
                    </p>
                    <div className="create-builder-pills" role="group" aria-label="灵感快捷提示">
                      {BUILDER_INSPIRATION_PROMPTS.map((item) => (
                        <button
                          key={item.label}
                          type="button"
                          className="create-builder-pill"
                          disabled={!canSendBuilder || busy}
                          onClick={() => {
                            setBuilderInput(item.prompt);
                            builderInputRef.current?.focus();
                          }}
                        >
                          {item.prompt}
                        </button>
                      ))}
                    </div>
                  </div>
                ) : (
                  <ul className="create-builder-thread" aria-label="AI 构建对话记录">
                    {builderMessages.map((msg) => (
                      <li
                        key={msg.id}
                        className={`create-builder-msg create-builder-msg--${msg.role}`}
                      >
                        {!(msg.role === 'assistant' && msg.text === '' && msg.status === 'error') ? (
                          <div className="create-builder-msg__bubble">
                            {msg.role === 'assistant' && msg.text === '' && msg.status === 'streaming' ? (
                              <span className="create-builder-msg__thinking">正在构思方案…</span>
                            ) : msg.role === 'assistant' ? (
                              <ChatMarkdown source={msg.text} />
                            ) : (
                              <p>{msg.text}</p>
                            )}
                          </div>
                        ) : null}
                        {msg.draftApplied ? (
                          <span className="create-builder-msg__meta">已同步更新右侧配置草稿</span>
                        ) : null}
                        {msg.draftParseFailed ? (
                          <span className="create-builder-msg__warn">
                            草稿结构未自动识别，已保留说明正文与当前表单。
                          </span>
                        ) : null}
                        {msg.status === 'interrupted' ? (
                          <span className="create-builder-msg__meta">已停止本次生成</span>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                )}
                <div ref={builderListEndRef} />
              </div>

              {builderObserveError !== null && builderActiveTurn !== null ? (
                <div className="config-notice config-notice--attention" role="alert">
                  <AlertTriangle size={15} aria-hidden="true" />
                  <span>观察生成状态暂时中断：{builderObserveError}</span>
                  <button
                    type="button"
                    className="quiet-button"
                    onClick={() => {
                      if (builderActiveTurn === null) return;
                      setBuilderError(null);
                      pollBuilderTurn({
                        executionId: builderActiveTurn.executionId,
                        assistantMessageId: builderActiveTurn.assistantMessageId,
                        carrierRuntimeId: builderActiveTurn.carrierRuntimeId,
                        targetRuntimeId: builderActiveTurn.targetRuntimeId,
                        modelKey: builderActiveTurn.modelKey
                      });
                    }}
                  >
                    重试继续观察
                  </button>
                  <button
                    type="button"
                    className="quiet-button"
                    onClick={() => void stopBuilderTurn()}
                  >
                    停止生成
                  </button>
                </div>
              ) : null}
              {builderStopError !== null ? (
                <p className="create-builder-stop-error" role="alert">
                  {builderStopError}
                </p>
              ) : null}
              {builderError !== null && builderActiveTurn === null ? (
                <div className="create-builder-recovery" role="alert">
                  <div className="create-builder-recovery__copy">
                    <strong>AI 生成没有完成</strong>
                    <p>{friendlyBuilderError(builderError)}</p>
                  </div>
                  <details className="create-builder-recovery__details">
                    <summary>查看原始错误</summary>
                    <code>{builderError}</code>
                  </details>
                  <div className="create-builder-recovery__actions">
                    <button
                      type="button"
                      className="secondary-button"
                      disabled={!canSendBuilder || busy || builderInput.trim() === ''}
                      onClick={() => void sendBuilderMessage()}
                    >
                      重试生成
                    </button>
                    {alternateBuilderCarrier !== undefined ? (
                      <button
                        type="button"
                        className="quiet-button"
                        disabled={busy || builderInput.trim() === ''}
                        onClick={() => {
                          setBuilderCarrierRuntimeId(
                            alternateBuilderCarrier.runtime.runtimeId
                          );
                          builderNativeSessionRef.current = null;
                          void sendBuilderMessage({
                            prompt: builderInput,
                            carrierRuntimeId:
                              alternateBuilderCarrier.runtime.runtimeId
                          });
                        }}
                      >
                        切换生成助手并重试
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="quiet-button"
                      onClick={carryBuilderInputToManual}
                    >
                      带入描述直接手动填写 →
                    </button>
                  </div>
                </div>
              ) : null}

              <div className="create-builder-pane__composer">
                <div className="create-builder-pane__toolbar">
                  <label className="create-builder-carrier">
                    <span>生成助手</span>
                    <select
                      aria-label="生成助手"
                      value={selectedBuilderCarrier?.runtime.runtimeId ?? ''}
                      disabled={busy || builderActiveTurn !== null}
                      onChange={(event) => {
                        setBuilderCarrierRuntimeId(event.target.value);
                        builderNativeSessionRef.current = null;
                        setBuilderError(null);
                      }}
                    >
                      {builderCarrierOptions.length === 0 ? (
                        <option value="">暂无可用生成助手</option>
                      ) : (
                        builderCarrierOptions.map((option) => (
                          <option
                            key={option.runtime.runtimeId}
                            value={option.runtime.runtimeId}
                          >
                            {option.label}
                            {option.ready ? '' : '（未就绪）'}
                          </option>
                        ))
                      )}
                    </select>
                  </label>
                  <span className="create-builder-carrier__state">
                    {selectedBuilderCarrier?.ready ? '账号已就绪' : '需要本机登录'}
                  </span>
                </div>
                <label className="create-builder-pane__input-wrap">
                  <span className="sr-only">告诉 AI 你想构建什么智能体</span>
                  <textarea
                    ref={builderInputRef}
                    aria-label="告诉 AI 你想构建什么智能体"
                    placeholder={
                      canSendBuilder
                        ? '例如：帮我创建一个严谨的前端架构与可访问性审查专家…'
                        : noReadOnlyCarrierAvailable || noReadyBuilderCarrier
                          ? '本机暂无已登录就绪的 Codex CLI 或 Claude Code（只读构建载体）…'
                          : '请先等待右侧 Runtime 与模型账号就绪，或选好模型后再对话…'
                    }
                    value={builderInput}
                    rows={3}
                    maxLength={16000}
                    autoComplete="off"
                    disabled={!canSendBuilder || busy}
                    onChange={(event) => {
                      setBuilderInput(event.target.value);
                      if (builderError !== null) setBuilderError(null);
                    }}
                    onKeyDown={(event) => {
                      if (
                        event.key === 'Enter' &&
                        !event.shiftKey &&
                        !event.nativeEvent.isComposing
                      ) {
                        event.preventDefault();
                        void sendBuilderMessage();
                      }
                    }}
                  />
                </label>
                <div className="create-builder-pane__actions">
                  <span className="create-builder-pane__hint">
                    {builderCarrierHint}
                  </span>
                  {builderActiveTurn !== null && builderObserveError === null ? (
                    <button
                      type="button"
                      className="quiet-button"
                      onClick={() => void stopBuilderTurn()}
                    >
                      <Square size={12} aria-hidden="true" />
                      停止生成
                    </button>
                  ) : (
                    <button
                      type="button"
                      className={
                        builderError !== null && builderActiveTurn === null
                          ? 'quiet-button'
                          : 'secondary-button'
                      }
                      disabled={
                        !canSendBuilder ||
                        builderInput.trim() === '' ||
                        busy ||
                        builderActiveTurn !== null
                      }
                      onClick={() => void sendBuilderMessage()}
                    >
                      <Send size={13} aria-hidden="true" />
                      生成草稿
                    </button>
                  )}
                </div>
              </div>
            </aside>

            {/* Right column: Full Live Agent Configuration Form */}
            <div
              className={`editorial-sheet create-studio-sheet${
                studioTab !== 'manual' ? ' create-studio-pane--hidden' : ''
              }`}
            >
              {/* Section 1: 基本身份 */}
              <section className="editorial-sheet__section" aria-labelledby="create-step-identity">
                <header className="editorial-sheet__header">
                  <div className="create-step-heading">
                    <span className="create-step-index" aria-hidden="true">
                      1
                    </span>
                    <div>
                      <h2 id="create-step-identity">基本身份与可选指令</h2>
                      <p>名称必填，简介与系统指令均完全可选；留空也可立即创建并开始对话。</p>
                    </div>
                  </div>
                  <button
                    type="button"
                    className="quiet-button create-studio-jump-ai"
                    onClick={() => {
                      setStudioTab('ai');
                      window.requestAnimationFrame(() => builderInputRef.current?.focus());
                    }}
                  >
                    <Sparkles size={13} aria-hidden="true" />
                    让 AI 帮我写
                  </button>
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
                        autoComplete="off"
                        disabled={busy || writeUncertain !== null}
                        maxLength={200}
                        onChange={(event) => setName(event.target.value)}
                      />
                    </label>
                    <label className="field">
                      <span>简介（可选）</span>
                      <input
                        aria-label="简介（可选）"
                        placeholder="一句话说明它擅长什么…"
                        value={description}
                        autoComplete="off"
                        disabled={busy || writeUncertain !== null}
                        maxLength={4000}
                        onChange={(event) => setDescription(event.target.value)}
                      />
                    </label>
                  </div>
                </div>

                <div className="create-instructions-field">
                  <div className="create-instructions-field__bar">
                    <span>系统指令（可选）</span>
                    <div className="segmented" role="group" aria-label="系统指令显示">
                      <button
                        type="button"
                        aria-pressed={instructionMode === 'edit'}
                        onClick={() => setInstructionMode('edit')}
                      >
                        编辑
                      </button>
                      <button
                        type="button"
                        aria-pressed={instructionMode === 'preview'}
                        onClick={() => setInstructionMode('preview')}
                      >
                        预览
                      </button>
                    </div>
                  </div>
                  {instructionMode === 'edit' ? (
                    <label className="field">
                      <span className="sr-only">系统指令（可选）</span>
                      <textarea
                        aria-label="系统指令（可选）"
                        placeholder="可选：定义智能体的工作风格、规范或默认约束，创建后也可随时调整…"
                        value={instructions}
                        autoComplete="off"
                        spellCheck={false}
                        disabled={busy || writeUncertain !== null}
                        rows={4}
                        onChange={(event) => setInstructions(event.target.value)}
                      />
                    </label>
                  ) : (
                    <div className="instruction-card__preview" aria-label="系统指令预览">
                      {instructions.trim() === '' ? (
                        <p className="config-muted-block">当前指令留空；创建后可随时在「系统指令」标签补充。</p>
                      ) : (
                        <ChatMarkdown source={instructions} />
                      )}
                    </div>
                  )}
                  <small className="create-instructions-hint">
                    系统指令与简介均可留空；填写名称与模型即可直接「创建并开始对话」。
                  </small>
                </div>

                {sharedSkills.length > 0 || skillIds.length > 0 ? (
                  <div className="create-skills-field">
                    <div className="create-skills-field__header">
                      <span>
                        <Boxes size={13} aria-hidden="true" />
                        共享 Skills（可选，创建时一并挂载）
                      </span>
                      <small>{skillIds.length} 项已选</small>
                    </div>
                    {sharedSkills.length > 0 ? (
                      <div className="create-skills-list" role="group" aria-label="选择共享 Skills">
                        {sharedSkills.map((skill) => {
                          const checked = skillIds.includes(skill.resourceId);
                          return (
                            <button
                              key={skill.resourceId}
                              type="button"
                              className={`create-skill-chip${checked ? ' is-selected' : ''}`}
                              aria-pressed={checked}
                              disabled={busy || writeUncertain !== null}
                              onClick={() => toggleSkill(skill.resourceId)}
                            >
                              {checked ? <Check size={12} aria-hidden="true" /> : null}
                              <span>{skill.name || skill.resourceId}</span>
                            </button>
                          );
                        })}
                      </div>
                    ) : null}
                    {hasIncompatibleSkills ? (
                      <div className="config-notice config-notice--attention" role="alert">
                        <AlertTriangle size={15} aria-hidden="true" />
                        <span>
                          当前所选 Runtime（
                          {previewBrandName ??
                            (runtime ? runtimeDisplayName(runtime.kind, runtime.brand) : '')}
                          ）不支持按需 Skill 投递；请先清空已选的 {skillIds.length} 个 Skill，或切换到支持 Skill 的 Runtime（如 OpenCode / Codex / Claude Code / Pi）。
                        </span>
                        <button
                          type="button"
                          className="quiet-button"
                          disabled={busy || writeUncertain !== null}
                          onClick={() => {
                            setSkillIds([]);
                            if (error !== null) setError(null);
                          }}
                        >
                          移除已选 Skills
                        </button>
                      </div>
                    ) : skillDeliveryNotice !== undefined ? (
                      <small className="create-instructions-hint" role="status">
                        {skillDeliveryNotice}
                      </small>
                    ) : null}
                  </div>
                ) : null}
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
                      <p>点选本机可用的 CLI 品牌；已登记安装秒速就绪，未登记候选项自动登记。</p>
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
                          void activateChoice(option, { flushSyncRender: true });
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
                          void inspect(runtime, undefined, { preserveCurrent: true, refresh: true })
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
                              onClick={() => void inspect(runtime, undefined, { refresh: true })}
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
                            void inspect(runtime, providerId || undefined, {
                              preserveCurrent: true,
                              refresh: true
                            });
                          } else if (choice !== undefined) {
                            void activateChoice(choice);
                          }
                        }}
                        onSelectProvider={(nextProvider) => {
                          if (runtime === null) return;
                          const picked = pickDefaultRuntimeModel(status?.models ?? [], nextProvider);
                          setLoginFallback(null);
                          commitModelSelection(
                            nextProvider,
                            picked.model?.modelId ?? '',
                            picked.effort
                          );
                          void inspect(runtime, nextProvider, {
                            preserveCurrent: true,
                            ...(status !== null ? { silentIfCached: true } : {})
                          });
                        }}
                        onSelectModel={(nextModel) => {
                          const nextEffort = reconcileEffortForModel(
                            currentEffortRef.current,
                            nextModel
                          );
                          commitModelSelection(
                            currentProviderId.current,
                            nextModel.modelId,
                            nextEffort
                          );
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
                            onChange={(nextEffort) => {
                              currentEffortRef.current = nextEffort;
                              setEffort(nextEffort);
                            }}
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
                                  <span>{authLabel(ownedStatus, runtime.kind)}</span>
                                  {ownedAuth?.status === 'present' ? (
                                    <span className="config-status config-status--observed">可用</span>
                                  ) : ownedAuth?.status === 'absent' ||
                                    ownedAuth?.status === 'invalid' ? (
                                    <span className="config-status config-status--unconfirmed">需登录</span>
                                  ) : (
                                    <span className="config-status">未确认</span>
                                  )}
                                </>
                              ) : (
                                <>
                                  <KeyRound size={14} aria-hidden="true" />
                                  <span>使用工作台 API Key</span>
                                  {selectedCredential ? (
                                    <span className="config-status config-status--observed">
                                      {selectedCredential.alias}
                                    </span>
                                  ) : (
                                    <span className="config-status config-status--unconfirmed">
                                      待选择密钥
                                    </span>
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

                          {nativeAuthNeedsAttention && ownedAuth?.status === 'absent' ? (
                            <div className="config-notice" role="status">
                              <Terminal size={15} aria-hidden="true" />
                              {ownedAuth.reasonCode === 'native_provider_env_missing' ? (
                                <span>
                                  当前宿主未提供环境变量{' '}
                                  {ownedAuth.requiredEnvKey ? (
                                    <code>{ownedAuth.requiredEnvKey}</code>
                                  ) : null}
                                  。请在宿主环境中配置后重新检查。
                                </span>
                              ) : (
                                <>
                                  <span>需要在终端完成官方登录，工作台不会收集账号密码。</span>
                                  {loginDisplay ? <code>{loginDisplay}</code> : null}
                                  {loginHint ? <span>{loginHint}</span> : null}
                                  {loginOwned && login ? loginHandoffButton(providerId, true) : null}
                                </>
                              )}
                              <button
                                type="button"
                                className="quiet-button"
                                onClick={() =>
                                  void inspect(runtime, providerId, {
                                    preserveCurrent: true,
                                    refresh: true
                                  })
                                }
                              >
                                {ownedAuth.reasonCode === 'native_provider_env_missing'
                                  ? '重新检查'
                                  : '已登录，重新检查'}
                              </button>
                            </div>
                          ) : null}

                          {nativeAuthNeedsAttention && ownedAuth?.status === 'invalid' ? (
                            <div className="config-notice" role="status">
                              <AlertTriangle size={15} aria-hidden="true" />
                              <span>本机登录需要重新认证；完成官方登录后重新检查。</span>
                              {loginDisplay ? <code>{loginDisplay}</code> : null}
                              {loginHint ? <span>{loginHint}</span> : null}
                              {loginOwned && login ? loginHandoffButton(providerId, true) : null}
                              <button
                                type="button"
                                className="quiet-button"
                                onClick={() =>
                                  void inspect(runtime, providerId, {
                                    preserveCurrent: true,
                                    refresh: true
                                  })
                                }
                              >
                                重新检查
                              </button>
                            </div>
                          ) : null}

                          {nativeAuthNeedsAttention && ownedAuth?.status === 'unknown' ? (
                            <div className="config-notice" role="status">
                              <AlertTriangle size={15} aria-hidden="true" />
                              <span>无法确认本机账号状态；不会把它当作未登录要求新密钥。</span>
                              {loginDisplay ? <code>{loginDisplay}</code> : null}
                              {loginOwned && login ? loginHandoffButton(providerId, false) : null}
                              <button
                                type="button"
                                className="quiet-button"
                                onClick={() =>
                                  void inspect(runtime, providerId, {
                                    preserveCurrent: true,
                                    refresh: true
                                  })
                                }
                              >
                                重新检查
                              </button>
                            </div>
                          ) : null}

                          {authMode === 'native_current' && ownedAuth === undefined ? (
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
            disabled={!canSubmit}
          >
            <MessageSquare size={14} aria-hidden="true" />
            {busy && submitMode === 'chat' ? '正在创建并打开对话…' : '创建并开始对话'}
          </button>
        </div>
      </footer>
    </section>
  );
}
