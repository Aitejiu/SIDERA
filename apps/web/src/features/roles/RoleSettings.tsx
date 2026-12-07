import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { AlertTriangle, ChevronRight, KeyRound, RefreshCw } from 'lucide-react';

import type {
  CredentialSummary,
  ModelSelection,
  ResolvedExecutionAssignment,
  RoleSummary,
  RuntimeConfigSummary,
  RuntimeInstallation,
  RuntimeNativeStatus,
  ThinkingSelection
} from '../chat/types.js';
import {
  chatApi,
  isMatchingCachedRuntimeStatus,
  listAllInputs
} from '../../shared/api/client.js';
import { StudioSelect } from '../../shared/ui/StudioSelect.js';
import {
  bumpObjectEditVersion,
  clearDraft,
  draftKey,
  readDraft,
  writeDraft
} from '../../app/objectDrafts.js';
import {
  beginObjectSave,
  completeObjectSave,
  type ObjectSaveToken,
  useObjectSaving
} from '../../app/objectSave.js';
import { missingLabel, modelLabel } from '../config/format.js';
import { ErrorNotice, SettingsCard, SettingsRow, StatusBadge } from '../config/layout.js';
import { ModelInspectionCard } from '../config/ModelInspectionCard.js';
import {
  classifyInstallationOrigin,
  filterCredentialsForProvider,
  formatRuntimeVersion,
  groupRuntimesByKind,
  runtimeDisplayName,
  supportsWorkbenchCredentialMode
} from '../runtimes/runtimeCatalog.js';
import {
  RuntimeBrandPicker,
  SearchableModelPicker,
  ThinkingEffortPills,
  buildRuntimeBrandGroups,
  formatEffortLabel,
  pickDefaultRuntimeModel,
  reconcileEffortForModel,
  runtimeChoiceKey
} from './RuntimeModelSelectors.js';

type Field =
  | 'name'
  | 'description'
  | 'runtime'
  | 'primaryModel'
  | 'primaryThinking'
  | 'auth'
  | 'runtimeConfigId'
  | 'model'
  | 'thinking';

type PrimaryAuthMode = 'native_current' | 'workbench_credential' | 'legacy';

const PRIMARY_FIELDS: readonly Field[] = ['runtime', 'primaryModel', 'primaryThinking', 'auth'];
const ADVANCED_FIELDS: readonly Field[] = ['runtimeConfigId', 'model', 'thinking'];

interface PendingCreatedConfigReceipt {
  readonly source: 'save' | 'preferred_switch';
  readonly configId: string;
  readonly configName: string;
  readonly configRevision: number;
  readonly runtimeId: string;
  readonly intent: string;
  readonly submittedDirty: readonly Field[];
  readonly submittedValues: RoleSettingsFormValues;
  readonly partialError?: string | null;
  readonly invalidatedReason?: string | null;
}

interface RoleSettingsFormValues {
  readonly name: string;
  readonly description: string;
  readonly selectedRuntimeId: string;
  readonly selectedProviderId: string;
  readonly selectedModelId: string;
  readonly selectedEffort: string;
  readonly selectedAuthSource: PrimaryAuthMode;
  readonly selectedCredentialId: string;
  readonly configSelection: string;
  readonly modelOverride: boolean;
  readonly providerId: string;
  readonly modelId: string;
  readonly variant: string;
  readonly thinkingOverride: boolean;
  readonly thinkingVariant: string;
}

interface RoleSettingsDraft extends RoleSettingsFormValues {
  readonly manualFallbackDirtyForRuntimeId?: string | null;
  readonly dirty: readonly Field[];
}

function pendingConfigDraftKey(roleId: string): string {
  return draftKey('role', roleId, 'pending-config');
}

const pendingReceiptListeners = new Map<string, Set<() => void>>();

type RoleStoreEvent =
  | { readonly type: 'save_error'; readonly message: string }
  | {
      readonly type: 'save_notice';
      readonly message: string;
      readonly config?: RuntimeConfigSummary;
    }
  | {
      readonly type: 'save_committed';
      readonly config?: RuntimeConfigSummary;
      readonly notice: string;
      readonly syncedForm: RoleSettingsFormValues;
      readonly remainingDraft: RoleSettingsDraft | null;
    };

const roleStoreEventListeners = new Map<string, Set<(event: RoleStoreEvent) => void>>();

function emitPendingReceipt(roleId: string): void {
  const pKey = pendingConfigDraftKey(roleId);
  for (const listener of pendingReceiptListeners.get(pKey) ?? []) {
    listener();
  }
}

function subscribePendingReceipt(roleId: string, listener: () => void): () => void {
  const pKey = pendingConfigDraftKey(roleId);
  const set = pendingReceiptListeners.get(pKey) ?? new Set<() => void>();
  set.add(listener);
  pendingReceiptListeners.set(pKey, set);
  return () => {
    set.delete(listener);
    if (set.size === 0) pendingReceiptListeners.delete(pKey);
  };
}

function readPendingReceipt(roleId: string): PendingCreatedConfigReceipt | null {
  return readDraft<PendingCreatedConfigReceipt>(pendingConfigDraftKey(roleId)) ?? null;
}

function writePendingReceipt(roleId: string, receipt: PendingCreatedConfigReceipt): void {
  writeDraft(pendingConfigDraftKey(roleId), receipt);
  emitPendingReceipt(roleId);
}

function clearPendingReceipt(roleId: string): void {
  clearDraft(pendingConfigDraftKey(roleId));
  emitPendingReceipt(roleId);
}

function usePendingCreatedConfig(roleId: string): PendingCreatedConfigReceipt | null {
  const subscribe = useCallback(
    (listener: () => void) => subscribePendingReceipt(roleId, listener),
    [roleId]
  );
  const getSnapshot = useCallback(() => readPendingReceipt(roleId), [roleId]);
  return useSyncExternalStore(subscribe, getSnapshot, () => null);
}

function subscribeRoleStoreEvents(
  roleKey: string,
  listener: (event: RoleStoreEvent) => void
): () => void {
  const set =
    roleStoreEventListeners.get(roleKey) ?? new Set<(event: RoleStoreEvent) => void>();
  set.add(listener);
  roleStoreEventListeners.set(roleKey, set);
  return () => {
    set.delete(listener);
    if (set.size === 0) roleStoreEventListeners.delete(roleKey);
  };
}

function emitRoleStoreEvent(roleKey: string, event: RoleStoreEvent): void {
  for (const listener of roleStoreEventListeners.get(roleKey) ?? []) {
    listener(event);
  }
}

function buildRuntimeConfigIntent(params: {
  readonly runtimeId: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly effort: string;
  readonly authSource: 'native_current' | 'workbench_credential' | undefined;
  readonly credentialIds: readonly string[];
}): string {
  return JSON.stringify({
    runtimeId: params.runtimeId,
    providerId: params.providerId,
    modelId: params.modelId,
    effort: params.effort,
    authSource: params.authSource ?? null,
    credentialIds: [...params.credentialIds]
  });
}

function intentFromRuntimeConfig(config: RuntimeConfigSummary): string {
  return buildRuntimeConfigIntent({
    runtimeId: config.runtimeId ?? '',
    providerId: config.model?.providerId ?? '',
    modelId: config.model?.modelId ?? '',
    effort: config.thinking?.variant ?? '',
    authSource: config.authSource,
    credentialIds: config.credentialIds
  });
}

function formValuesFromDraft(draft: RoleSettingsDraft): RoleSettingsFormValues {
  return {
    name: draft.name,
    description: draft.description,
    selectedRuntimeId: draft.selectedRuntimeId,
    selectedProviderId: draft.selectedProviderId,
    selectedModelId: draft.selectedModelId,
    selectedEffort: draft.selectedEffort,
    selectedAuthSource: draft.selectedAuthSource,
    selectedCredentialId: draft.selectedCredentialId,
    configSelection: draft.configSelection,
    modelOverride: draft.modelOverride,
    providerId: draft.providerId,
    modelId: draft.modelId,
    variant: draft.variant,
    thinkingOverride: draft.thinkingOverride,
    thinkingVariant: draft.thinkingVariant
  };
}

function fieldValuesEqual(
  field: Field,
  a: RoleSettingsFormValues,
  b: RoleSettingsFormValues
): boolean {
  switch (field) {
    case 'name':
      return a.name === b.name;
    case 'description':
      return a.description === b.description;
    case 'runtime':
      return a.selectedRuntimeId === b.selectedRuntimeId;
    case 'primaryModel':
      return (
        a.selectedProviderId === b.selectedProviderId &&
        a.selectedModelId === b.selectedModelId
      );
    case 'primaryThinking':
      return a.selectedEffort === b.selectedEffort;
    case 'auth':
      return (
        a.selectedAuthSource === b.selectedAuthSource &&
        a.selectedCredentialId === b.selectedCredentialId
      );
    case 'runtimeConfigId':
      return a.configSelection === b.configSelection;
    case 'model':
      return (
        a.modelOverride === b.modelOverride &&
        a.providerId === b.providerId &&
        a.modelId === b.modelId &&
        a.variant === b.variant
      );
    case 'thinking':
      return (
        a.thinkingOverride === b.thinkingOverride &&
        a.thinkingVariant === b.thinkingVariant
      );
  }
}

function assignFieldFromDraft(
  target: RoleSettingsFormValues,
  field: Field,
  source: RoleSettingsFormValues
): RoleSettingsFormValues {
  switch (field) {
    case 'name':
      return { ...target, name: source.name };
    case 'description':
      return { ...target, description: source.description };
    case 'runtime':
      return { ...target, selectedRuntimeId: source.selectedRuntimeId };
    case 'primaryModel':
      return {
        ...target,
        selectedProviderId: source.selectedProviderId,
        selectedModelId: source.selectedModelId
      };
    case 'primaryThinking':
      return { ...target, selectedEffort: source.selectedEffort };
    case 'auth':
      return {
        ...target,
        selectedAuthSource: source.selectedAuthSource,
        selectedCredentialId: source.selectedCredentialId
      };
    case 'runtimeConfigId':
      return { ...target, configSelection: source.configSelection };
    case 'model':
      return {
        ...target,
        modelOverride: source.modelOverride,
        providerId: source.providerId,
        modelId: source.modelId,
        variant: source.variant
      };
    case 'thinking':
      return {
        ...target,
        thinkingOverride: source.thinkingOverride,
        thinkingVariant: source.thinkingVariant
      };
  }
}

function settleCommittedDraft(params: {
  readonly draftKey: string;
  readonly finalRole: RoleSummary;
  readonly syncedConfig: RuntimeConfigSummary | undefined;
  readonly submittedDirty: ReadonlySet<Field>;
  readonly submittedValues: RoleSettingsFormValues;
  readonly fallbackCurrent: RoleSettingsFormValues;
  readonly fallbackDirty: ReadonlySet<Field>;
  readonly fallbackManualRuntimeId: string | null;
}): {
  readonly syncedForm: RoleSettingsFormValues;
  readonly remainingDraft: RoleSettingsDraft | null;
} {
  const committedBase = formFromRoleAndConfig(params.finalRole, params.syncedConfig);
  const storedLatest = readDraft<RoleSettingsDraft>(params.draftKey);
  const latestValues = storedLatest ? formValuesFromDraft(storedLatest) : params.fallbackCurrent;
  const latestDirty = storedLatest ? new Set<Field>(storedLatest.dirty) : params.fallbackDirty;

  // R2-02: Always strip only fields that belonged to submittedDirty and were not modified after submit,
  // preserving any pre-existing or concurrent unsubmitted dirty fields (e.g. name edited before preferred switch).
  const remainingDirtyList: Field[] = [];
  let merged = { ...committedBase };
  for (const field of latestDirty) {
    const unchangedSubmitted =
      params.submittedDirty.has(field) &&
      fieldValuesEqual(field, latestValues, params.submittedValues);
    if (!unchangedSubmitted) {
      remainingDirtyList.push(field);
      merged = assignFieldFromDraft(merged, field, latestValues);
    }
  }

  if (remainingDirtyList.length === 0) {
    clearDraft(params.draftKey);
    return { syncedForm: committedBase, remainingDraft: null };
  }

  const keepManualFallback =
    remainingDirtyList.includes('primaryModel') ||
    remainingDirtyList.includes('primaryThinking') ||
    remainingDirtyList.includes('runtime')
      ? (storedLatest?.manualFallbackDirtyForRuntimeId ?? params.fallbackManualRuntimeId)
      : null;

  const remainingDraft: RoleSettingsDraft = {
    ...merged,
    manualFallbackDirtyForRuntimeId: keepManualFallback,
    dirty: remainingDirtyList
  };
  writeDraft(params.draftKey, remainingDraft);
  return { syncedForm: merged, remainingDraft };
}

function hasUnlandedIdentityOrOverrideDiff(
  liveSelf: RoleSummary,
  submittedDirty: ReadonlySet<Field>,
  submittedValues: RoleSettingsFormValues,
  source: 'save' | 'preferred_switch'
): boolean {
  if (submittedDirty.has('name') && liveSelf.name !== submittedValues.name) return true;
  if (submittedDirty.has('description') && liveSelf.description !== submittedValues.description) {
    return true;
  }
  // R3-01: preferred_switch preserves existing role.model/thinking overrides; only save clears overrides.
  if (source === 'save') {
    const expectedModel = submittedDirty.has('model')
      ? modelOf(submittedValues)
      : undefined;
    const expectedThinking = submittedDirty.has('thinking')
      ? thinkingOf(submittedValues)
      : undefined;
    if (!sameModelSelection(liveSelf.model, expectedModel)) return true;
    if (!sameThinkingSelection(liveSelf.thinking, expectedThinking)) return true;
  }
  return false;
}

interface PrimarySelectionValidation {
  readonly valid: boolean;
  readonly reason: string | null;
}

function validatePrimarySelection(params: {
  readonly hasPrimaryRuntimeModelDirty: boolean;
  readonly hasPrimaryCatalogDirty: boolean;
  readonly selectedRuntimeId: string;
  readonly activeRuntime: RuntimeInstallation | undefined;
  readonly nativeLoading: boolean;
  readonly nativeError: string | null;
  readonly nativeStatus: RuntimeNativeStatus | null;
  readonly selectedProviderId: string;
  readonly selectedModelId: string;
  readonly selectedEffort: string;
  readonly manualFallbackDirtyForRuntimeId: string | null;
}): PrimarySelectionValidation {
  if (!params.hasPrimaryRuntimeModelDirty) {
    return { valid: true, reason: null };
  }
  if (params.selectedRuntimeId === '' || params.activeRuntime === undefined) {
    return { valid: false, reason: '请先选择一个已登记的 Runtime 安装。' };
  }
  if (params.hasPrimaryCatalogDirty && params.nativeLoading) {
    return {
      valid: false,
      reason: '正在加载当前 Runtime 的模型目录，请等待加载完成后再保存。'
    };
  }
  const catalogUnavailableForTarget =
    params.nativeError !== null ||
    (params.nativeStatus !== null &&
      params.nativeStatus.runtimeId === params.selectedRuntimeId &&
      params.nativeStatus.models.length === 0);
  if (
    params.hasPrimaryCatalogDirty &&
    catalogUnavailableForTarget &&
    params.manualFallbackDirtyForRuntimeId !== params.selectedRuntimeId
  ) {
    return {
      valid: false,
      reason:
        '当前 Runtime 模型目录不可用或为空；请展开「手动填写模型 / 思考」并显式填写目标 Provider 与模型后再保存。'
    };
  }
  const trimmedProvider = params.selectedProviderId.trim();
  const trimmedModel = params.selectedModelId.trim();
  const trimmedEffort = params.selectedEffort.trim();
  if (trimmedProvider === '' || trimmedModel === '') {
    return { valid: false, reason: '请选择或填写当前 Runtime 有效的 Provider 与模型。' };
  }
  if (params.hasPrimaryCatalogDirty) {
    const verifiedCatalogModel =
      params.nativeStatus !== null && params.nativeStatus.runtimeId === params.selectedRuntimeId
        ? params.nativeStatus.models.find(
            (item) => item.providerId === trimmedProvider && item.modelId === trimmedModel
          )
        : undefined;
    const catalogEffortValid =
      verifiedCatalogModel !== undefined &&
      (trimmedEffort === '' ||
        (verifiedCatalogModel.efforts ?? []).includes(trimmedEffort));
    const explicitManualFallbackValid =
      catalogUnavailableForTarget &&
      params.manualFallbackDirtyForRuntimeId === params.selectedRuntimeId;
    if (!catalogEffortValid && !explicitManualFallbackValid) {
      return {
        valid: false,
        reason: catalogUnavailableForTarget
          ? '当前 Runtime 模型目录不可用或为空；请展开「手动填写模型 / 思考」并显式填写目标 Provider 与模型后再保存。'
          : '所选模型或思考强度尚未匹配当前 Runtime 的实时目录；请等待目录核对或重新选择。'
      };
    }
  }
  return { valid: true, reason: null };
}

interface RoleSettingsProps {
  readonly role: RoleSummary;
  readonly roles?: readonly RoleSummary[];
  readonly configs: readonly RuntimeConfigSummary[];
  readonly runtimes: readonly RuntimeInstallation[];
  readonly runtimePreferences?: Readonly<Record<string, string>>;
  readonly runtimeStatuses?: Readonly<Record<string, RuntimeNativeStatus>>;
  readonly onRuntimeStatusUpdated?: (status: RuntimeNativeStatus) => void;
  readonly credentials: readonly CredentialSummary[];
  readonly credentialsLoading?: boolean;
  readonly credentialsError?: string | null;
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

function hasLegacyCredentials(config: RuntimeConfigSummary | undefined | null): boolean {
  return config !== undefined && config !== null && config.authSource === undefined && config.credentialIds.length > 0;
}

function configUsesCredentials(config: RuntimeConfigSummary | undefined | null): boolean {
  return (
    config !== undefined &&
    config !== null &&
    (config.authSource === 'workbench_credential' || config.credentialIds.length > 0)
  );
}

function formFromRoleAndConfig(
  role: RoleSummary,
  savedConfig: RuntimeConfigSummary | undefined
) {
  const effectiveModel =
    role.model ?? savedConfig?.model ?? savedConfig?.nativeDefaults?.model;
  const effectiveThinking =
    role.thinking?.variant ??
    savedConfig?.thinking?.variant ??
    savedConfig?.nativeDefaults?.thinking?.variant ??
    '';
  const selectedAuthSource: PrimaryAuthMode =
    savedConfig?.authSource === 'workbench_credential'
      ? 'workbench_credential'
      : hasLegacyCredentials(savedConfig)
        ? 'legacy'
        : 'native_current';
  return {
    name: role.name,
    description: role.description,
    selectedRuntimeId: savedConfig?.runtimeId ?? '',
    selectedProviderId: effectiveModel?.providerId ?? '',
    selectedModelId: effectiveModel?.modelId ?? '',
    selectedEffort: effectiveThinking,
    selectedAuthSource,
    selectedCredentialId: savedConfig?.credentialIds[0] ?? '',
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

function sameModelSelection(
  left: ModelSelection | undefined,
  right: ModelSelection | undefined
): boolean {
  if (left === undefined || right === undefined) return left === right;
  return (
    left.providerId === right.providerId &&
    left.modelId === right.modelId &&
    (left.variant ?? '') === (right.variant ?? '')
  );
}

function sameThinkingSelection(
  left: ThinkingSelection | undefined,
  right: ThinkingSelection | undefined
): boolean {
  if (left === undefined || right === undefined) return left === right;
  return left.variant === right.variant;
}

function nativeAuthBadge(status: RuntimeNativeStatus | null): {
  readonly tone: 'complete' | 'attention' | 'neutral';
  readonly label: string;
} {
  if (status?.auth === undefined) return { tone: 'neutral', label: '未检查' };
  switch (status.auth.status) {
    case 'present':
      return { tone: 'complete', label: '本机账号可用' };
    case 'absent':
      return { tone: 'attention', label: '未登录' };
    case 'invalid':
      return { tone: 'attention', label: '需重新认证' };
    default:
      return { tone: 'neutral', label: '状态未确认' };
  }
}

export function RoleSettings({
  role,
  roles = [],
  configs,
  runtimes,
  runtimePreferences = {},
  runtimeStatuses = {},
  onRuntimeStatusUpdated,
  credentials,
  credentialsLoading = false,
  credentialsError = null,
  onChanged,
  onConfigChanged,
  onOpenConnections
}: RoleSettingsProps) {
  const key = draftKey('role', role.roleId, 'settings');
  const savedConfig = configs.find((config) => config.runtimeConfigId === role.runtimeConfigId);
  const lastCommittedConfigRef = useRef<RuntimeConfigSummary | undefined>(undefined);
  const effectiveSavedConfig: RuntimeConfigSummary | undefined =
    savedConfig ??
    (lastCommittedConfigRef.current?.runtimeConfigId === role.runtimeConfigId
      ? lastCommittedConfigRef.current
      : undefined);
  const stored = readDraft<RoleSettingsDraft>(key);
  const initial = stored ?? { ...formFromRoleAndConfig(role, effectiveSavedConfig), dirty: [] };

  const [name, setName] = useState(initial.name);
  const [description, setDescription] = useState(initial.description);
  const [selectedRuntimeId, setSelectedRuntimeId] = useState(initial.selectedRuntimeId);
  const [selectedProviderId, setSelectedProviderId] = useState(initial.selectedProviderId);
  const [selectedModelId, setSelectedModelId] = useState(initial.selectedModelId);
  const [selectedEffort, setSelectedEffort] = useState(initial.selectedEffort);
  const [selectedAuthSource, setSelectedAuthSource] = useState<PrimaryAuthMode>(
    initial.selectedAuthSource
  );
  const [selectedCredentialId, setSelectedCredentialId] = useState(initial.selectedCredentialId);
  const [manualFallbackDirtyForRuntimeId, setManualFallbackDirtyForRuntimeId] = useState<
    string | null
  >(stored?.manualFallbackDirtyForRuntimeId ?? null);
  const pendingCreatedConfig = usePendingCreatedConfig(role.roleId);

  const [configSelection, setConfigSelection] = useState(initial.configSelection);
  const [modelOverride, setModelOverride] = useState(initial.modelOverride);
  const [providerId, setProviderId] = useState(initial.providerId);
  const [modelId, setModelId] = useState(initial.modelId);
  const [variant, setVariant] = useState(initial.variant);
  const [thinkingOverride, setThinkingOverride] = useState(initial.thinkingOverride);
  const [thinkingVariant, setThinkingVariant] = useState(initial.thinkingVariant);
  const [dirty, setDirty] = useState<ReadonlySet<Field>>(new Set(initial.dirty));

  const initialMatchedRuntime = runtimes.find(
    (item) => item.runtimeId === initial.selectedRuntimeId
  );
  const [nativeStatus, setNativeStatus] = useState<RuntimeNativeStatus | null>(() => {
    const candidate =
      initial.selectedRuntimeId !== '' ? runtimeStatuses[initial.selectedRuntimeId] : undefined;
    return isMatchingCachedRuntimeStatus(candidate, initialMatchedRuntime) ? candidate : null;
  });
  const latestNativeStatusRef = useRef<RuntimeNativeStatus | null>(nativeStatus);
  latestNativeStatusRef.current = nativeStatus;
  const commitNativeStatus = useCallback((next: RuntimeNativeStatus | null) => {
    latestNativeStatusRef.current = next;
    setNativeStatus(next);
  }, []);
  const runtimesRef = useRef(runtimes);
  runtimesRef.current = runtimes;
  const [nativeLoading, setNativeLoading] = useState(false);
  const [nativeError, setNativeError] = useState<string | null>(null);
  const [loginBusy, setLoginBusy] = useState(false);
  const [loginNotice, setLoginNotice] = useState<string | null>(null);
  const [loginError, setLoginError] = useState<string | null>(null);
  const runtimeStatusesRef = useRef(runtimeStatuses);
  runtimeStatusesRef.current = runtimeStatuses;
  const [manualFallbackOpen, setManualFallbackOpen] = useState(false);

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
  const statusSeqRef = useRef(0);
  const lastPublishedStatusRef = useRef<RuntimeNativeStatus | undefined>(undefined);
  const reconciledAppStatusRef = useRef<RuntimeNativeStatus | undefined>(undefined);
  const notifyRuntimeStatusUpdated = useCallback(
    (next: RuntimeNativeStatus) => {
      lastPublishedStatusRef.current = next;
      onRuntimeStatusUpdated?.(next);
    },
    [onRuntimeStatusUpdated]
  );
  const pendingAutoSelectRef = useRef<{ readonly runtimeId: string; readonly kind: string } | null>(
    null
  );
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      idleCheckSeqRef.current += 1;
      statusSeqRef.current += 1;
      setNativeLoading(false);
    };
  }, []);

  const saving = useObjectSaving(key);
  const busy = localBusy || switchPreferredBusy || saving;

  const form: RoleSettingsFormValues = {
    name,
    description,
    selectedRuntimeId,
    selectedProviderId,
    selectedModelId,
    selectedEffort,
    selectedAuthSource,
    selectedCredentialId,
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
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  const manualFallbackRef = useRef(manualFallbackDirtyForRuntimeId);
  manualFallbackRef.current = manualFallbackDirtyForRuntimeId;
  const dirtyList = Array.from(dirty);

  const applyFormValuesToState = useCallback((values: RoleSettingsFormValues) => {
    setName(values.name);
    setDescription(values.description);
    setSelectedRuntimeId(values.selectedRuntimeId);
    setSelectedProviderId(values.selectedProviderId);
    setSelectedModelId(values.selectedModelId);
    setSelectedEffort(values.selectedEffort);
    setSelectedAuthSource(values.selectedAuthSource);
    setSelectedCredentialId(values.selectedCredentialId);
    setConfigSelection(values.configSelection);
    setModelOverride(values.modelOverride);
    setProviderId(values.providerId);
    setModelId(values.modelId);
    setVariant(values.variant);
    setThinkingOverride(values.thinkingOverride);
    setThinkingVariant(values.thinkingVariant);
  }, []);

  // Cross-mount real-time sync for in-flight saves settling or failing while another instance mounted (R1-05, R2-02).
  useEffect(() => {
    return subscribeRoleStoreEvents(key, (event) => {
      if (!mountedRef.current) return;
      if (event.type === 'save_error') {
        setError(event.message);
        return;
      }
      if (event.type === 'save_notice') {
        if (event.config !== undefined) {
          lastCommittedConfigRef.current = event.config;
        }
        setError(null);
        setNotice(event.message);
        return;
      }
      if (event.config !== undefined) {
        lastCommittedConfigRef.current = event.config;
      }
      applyFormValuesToState(event.syncedForm);
      if (event.remainingDraft === null) {
        setManualFallbackDirtyForRuntimeId(null);
        setDirty(new Set());
      } else {
        setManualFallbackDirtyForRuntimeId(
          event.remainingDraft.manualFallbackDirtyForRuntimeId ?? null
        );
        setDirty(new Set(event.remainingDraft.dirty));
      }
      setError(null);
      setNotice(event.notice);
    });
  }, [applyFormValuesToState, key]);

  const saveDraft = (
    nextDirty: ReadonlySet<Field>,
    values: RoleSettingsFormValues = form,
    extras?: {
      readonly manualFallbackDirtyForRuntimeId?: string | null;
    }
  ) => {
    const list = Array.from(nextDirty);
    const nextFallbackRuntime =
      extras && 'manualFallbackDirtyForRuntimeId' in extras
        ? extras.manualFallbackDirtyForRuntimeId ?? null
        : manualFallbackRef.current;
    if (list.length === 0) {
      clearDraft(key);
      return;
    }
    writeDraft(key, {
      ...values,
      manualFallbackDirtyForRuntimeId: nextFallbackRuntime,
      dirty: list
    } satisfies RoleSettingsDraft);
  };

  useEffect(() => {
    if (readDraft<RoleSettingsDraft>(key) !== undefined || dirty.size > 0) return;
    applyFormValuesToState(formFromRoleAndConfig(role, effectiveSavedConfig));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, role.revision, effectiveSavedConfig?.runtimeConfigId, effectiveSavedConfig?.revision]);

  const { brandGroups } = useMemo(
    () => buildRuntimeBrandGroups(runtimes, runtimePreferences, null),
    [runtimePreferences, runtimes]
  );

  const activeRuntime = useMemo(
    () => runtimes.find((item) => item.runtimeId === selectedRuntimeId),
    [runtimes, selectedRuntimeId]
  );
  const selectedChoiceKey = activeRuntime
    ? runtimeChoiceKey(activeRuntime.kind, activeRuntime.executablePath)
    : '';

  const isStrictlyOlderCheckedAt = (incomingCheckedAt: string, existingCheckedAt: string): boolean => {
    const nextMs = Date.parse(incomingCheckedAt);
    const currMs = Date.parse(existingCheckedAt);
    return Number.isFinite(nextMs) && Number.isFinite(currMs)
      ? nextMs < currMs
      : incomingCheckedAt < existingCheckedAt;
  };

  const shouldCommitNativeStatus = useCallback(
    (
      targetRuntimeId: string,
      seq: number,
      candidate: RuntimeNativeStatus,
      options?: { readonly expectedProvider?: string; readonly forceRefresh?: boolean }
    ): boolean => {
      if (!mountedRef.current || seq !== statusSeqRef.current) return false;
      if (latest.current.selectedRuntimeId !== targetRuntimeId) return false;
      const liveRuntime = runtimesRef.current.find((item) => item.runtimeId === targetRuntimeId);
      if (!isMatchingCachedRuntimeStatus(candidate, liveRuntime)) return false;
      if (
        options?.expectedProvider !== undefined &&
        options.expectedProvider !== '' &&
        latest.current.selectedProviderId !== options.expectedProvider
      ) {
        return false;
      }
      if (options?.forceRefresh !== true) {
        const currentLocal = latestNativeStatusRef.current;
        if (
          currentLocal !== null &&
          currentLocal.runtimeId === targetRuntimeId &&
          isMatchingCachedRuntimeStatus(currentLocal, liveRuntime) &&
          isStrictlyOlderCheckedAt(candidate.checkedAt, currentLocal.checkedAt)
        ) {
          return false;
        }
        const currentApp = runtimeStatusesRef.current[targetRuntimeId];
        if (
          isMatchingCachedRuntimeStatus(currentApp, liveRuntime) &&
          isStrictlyOlderCheckedAt(candidate.checkedAt, currentApp.checkedAt)
        ) {
          return false;
        }
      }
      return true;
    },
    []
  );

  const applyNativeCatalogResult = useCallback(
    (
      result: RuntimeNativeStatus,
      targetRuntimeId: string,
      options?: {
        readonly providerHint?: string;
        readonly autoSelectDefault?: boolean;
        readonly nextKind?: string;
      }
    ): string => {
      commitNativeStatus(result);

      let effectiveProvider = options?.providerHint ?? latest.current.selectedProviderId;
      if (options?.autoSelectDefault === true) {
        pendingAutoSelectRef.current = null;
        const picked = pickDefaultRuntimeModel(result.models);
        effectiveProvider = picked.providerId;
        const nextModelId = picked.model?.modelId ?? '';
        const nextEffort = picked.effort;
        const nextKind =
          options.nextKind ??
          runtimes.find((r) => r.runtimeId === targetRuntimeId)?.kind;
        const supportsCred =
          nextKind === undefined ||
          supportsWorkbenchCredentialMode(nextKind, effectiveProvider || undefined);
        // Preserve legacy mode so R1-03 compatibility checks run cleanly at save time.
        const nextAuthSource: PrimaryAuthMode =
          latest.current.selectedAuthSource === 'legacy'
            ? 'legacy'
            : supportsCred
              ? latest.current.selectedAuthSource
              : 'native_current';
        const eligibleCreds = filterCredentialsForProvider(
          credentials.filter((c) => c.source !== 'native_account'),
          effectiveProvider
        ).visible;
        const nextCredId =
          nextAuthSource === 'workbench_credential' &&
          eligibleCreds.some((c) => c.credentialId === latest.current.selectedCredentialId)
            ? latest.current.selectedCredentialId
            : nextAuthSource === 'legacy'
              ? latest.current.selectedCredentialId
              : '';

        latest.current = {
          ...latest.current,
          selectedRuntimeId: targetRuntimeId,
          selectedProviderId: effectiveProvider,
          selectedModelId: nextModelId,
          selectedEffort: nextEffort,
          selectedAuthSource: nextAuthSource,
          selectedCredentialId: nextCredId
        };
        setSelectedProviderId(effectiveProvider);
        setSelectedModelId(nextModelId);
        setSelectedEffort(nextEffort);
        setSelectedAuthSource(nextAuthSource);
        setSelectedCredentialId(nextCredId);
        setManualFallbackDirtyForRuntimeId(null);
        const prevDirty = dirtyRef.current;
        const nextDirty = new Set(prevDirty);
        nextDirty.add('runtime');
        nextDirty.add('primaryModel');
        nextDirty.add('primaryThinking');
        if (
          latest.current.selectedAuthSource !== 'legacy' &&
          (!supportsCred || nextCredId !== latest.current.selectedCredentialId)
        ) {
          nextDirty.add('auth');
        }
        setDirty(nextDirty);
        saveDraft(
          nextDirty,
          {
            ...latest.current,
            selectedRuntimeId: targetRuntimeId,
            selectedProviderId: effectiveProvider,
            selectedModelId: nextModelId,
            selectedEffort: nextEffort,
            selectedAuthSource: nextAuthSource,
            selectedCredentialId: nextCredId
          },
          { manualFallbackDirtyForRuntimeId: null }
        );
      } else if (
        effectiveProvider === '' &&
        latest.current.selectedModelId === '' &&
        result.models.length > 0
      ) {
        const picked = pickDefaultRuntimeModel(result.models);
        effectiveProvider = picked.providerId;
        latest.current = {
          ...latest.current,
          selectedProviderId: picked.providerId,
          selectedModelId: picked.model?.modelId ?? '',
          selectedEffort: picked.effort
        };
        setSelectedProviderId(picked.providerId);
        setSelectedModelId(picked.model?.modelId ?? '');
        setSelectedEffort(picked.effort);
      }
      return effectiveProvider;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [commitNativeStatus, credentials, runtimes]
  );

  const loadNativeCatalog = useCallback(
    async (
      targetRuntimeId: string,
      options?: {
        readonly providerHint?: string;
        readonly autoSelectDefault?: boolean;
        readonly nextKind?: string;
        readonly refresh?: boolean;
      }
    ) => {
      if (targetRuntimeId === '') {
        commitNativeStatus(null);
        setNativeLoading(false);
        setNativeError(null);
        return;
      }
      const seq = ++statusSeqRef.current;
      const forceRefresh = options?.refresh === true;
      const matchedRuntime = runtimesRef.current.find((item) => item.runtimeId === targetRuntimeId);
      const rawCached = !forceRefresh ? runtimeStatusesRef.current[targetRuntimeId] : undefined;
      const cached = isMatchingCachedRuntimeStatus(rawCached, matchedRuntime)
        ? rawCached
        : undefined;

      if (cached !== undefined) {
        setNativeError(null);
        setNativeLoading(false);
        const effectiveProvider = applyNativeCatalogResult(cached, targetRuntimeId, options);
        if (effectiveProvider === '' || cached.auth?.providerId === effectiveProvider) {
          return;
        }
        try {
          const withAuth = await chatApi.nativeStatus(targetRuntimeId, effectiveProvider);
          if (
            !shouldCommitNativeStatus(targetRuntimeId, seq, withAuth, {
              expectedProvider: effectiveProvider
            })
          ) {
            return;
          }
          commitNativeStatus(withAuth);
          notifyRuntimeStatusUpdated(withAuth);
        } catch {
          // Keep cached models rendered if background provider auth projection fails.
        }
        return;
      }

      setNativeLoading(true);
      setNativeError(null);
      try {
        const providerHint =
          options?.providerHint && options.providerHint !== '' ? options.providerHint : undefined;
        const result = await chatApi.nativeStatus(
          targetRuntimeId,
          providerHint,
          ...(forceRefresh ? ([{ refresh: true }] as const) : ([] as const))
        );
        if (
          !shouldCommitNativeStatus(targetRuntimeId, seq, result, {
            ...(providerHint === undefined ? {} : { expectedProvider: providerHint }),
            forceRefresh
          })
        ) {
          return;
        }
        notifyRuntimeStatusUpdated(result);
        const effectiveProvider = applyNativeCatalogResult(result, targetRuntimeId, options);

        if (
          effectiveProvider !== '' &&
          result.auth?.providerId !== effectiveProvider
        ) {
          const withAuth = await chatApi.nativeStatus(targetRuntimeId, effectiveProvider);
          if (
            !shouldCommitNativeStatus(targetRuntimeId, seq, withAuth, {
              expectedProvider: effectiveProvider
            })
          ) {
            return;
          }
          commitNativeStatus(withAuth);
          notifyRuntimeStatusUpdated(withAuth);
        }
      } catch (err) {
        if (
          !mountedRef.current ||
          seq !== statusSeqRef.current ||
          latest.current.selectedRuntimeId !== targetRuntimeId
        ) {
          return;
        }
        commitNativeStatus(null);
        setNativeError(err instanceof Error ? err.message : String(err));
      } finally {
        if (mountedRef.current && seq === statusSeqRef.current) {
          setNativeLoading(false);
        }
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [applyNativeCatalogResult, commitNativeStatus, notifyRuntimeStatusUpdated, shouldCommitNativeStatus]
  );

  const openNativeLogin = async () => {
    if (selectedRuntimeId === '' || loginBusy || busy) return;
    setLoginBusy(true);
    setLoginNotice(null);
    setLoginError(null);
    try {
      const result = await chatApi.openRuntimeLogin(
        selectedRuntimeId,
        selectedProviderId || undefined
      );
      if (result.status === 'opened') {
        setLoginNotice(
          '已在前台终端打开官方登录；完成登录后请点击「已登录，重新检查」。'
        );
      } else if (result.status === 'busy') {
        setLoginNotice('已有一个登录动作在运行；请先完成或关闭该终端，再重新检查。');
      } else if (result.status === 'unavailable') {
        setLoginNotice('当前宿主无法打开交互式终端；请复制下方命令到本机终端运行。');
      } else if (result.status === 'not_needed') {
        setLoginNotice('当前状态已不需要重新登录；请点击重新检查。');
      } else {
        setLoginNotice('该安装或 Provider 没有可用的官方登录动作。');
      }
    } catch (loginFailure) {
      setLoginError(
        loginFailure instanceof Error ? loginFailure.message : String(loginFailure)
      );
    } finally {
      setLoginBusy(false);
    }
  };

  const copyNativeLogin = async () => {
    const command = nativeStatus?.login?.display;
    if (command === undefined || command === '') {
      setLoginError('当前账号状态没有提供可复制的登录命令。');
      return;
    }
    try {
      await navigator.clipboard.writeText(command);
      setLoginNotice('登录命令已复制；请在终端运行后重新检查。');
      setLoginError(null);
    } catch {
      setLoginNotice('复制失败；请手动选择上方命令。');
    }
  };

  const recheckNativeLogin = () => {
    if (selectedRuntimeId === '') return;
    setLoginNotice(null);
    setLoginError(null);
    void loadNativeCatalog(selectedRuntimeId, {
      providerHint: selectedProviderId || undefined,
      refresh: true
    });
  };

  // Automatically fetch native models & auth whenever selectedRuntimeId or runtimes change (StrictMode-safe).
  useEffect(() => {
    if (selectedRuntimeId === '' || !runtimes.some((r) => r.runtimeId === selectedRuntimeId)) {
      commitNativeStatus(null);
      setNativeLoading(false);
      setNativeError(null);
      return;
    }
    const pendingAuto = pendingAutoSelectRef.current;
    if (pendingAuto !== null && pendingAuto.runtimeId === selectedRuntimeId) {
      void loadNativeCatalog(selectedRuntimeId, {
        autoSelectDefault: true,
        nextKind: pendingAuto.kind
      });
    } else {
      void loadNativeCatalog(selectedRuntimeId, {
        providerHint: latest.current.selectedProviderId || undefined,
        autoSelectDefault: false
      });
    }
    return () => {
      statusSeqRef.current += 1;
      setNativeLoading(false);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runtimes, selectedRuntimeId]);

  // Reflect fresher App.runtimeStatuses snapshots while RoleSettings stays open, preserving valid user model/effort selections.
  useEffect(() => {
    if (
      selectedRuntimeId === '' ||
      activeRuntime === undefined ||
      nativeLoading ||
      busy ||
      pendingAutoSelectRef.current !== null
    ) {
      return;
    }
    const rawCached = runtimeStatuses[selectedRuntimeId];
    if (!isMatchingCachedRuntimeStatus(rawCached, activeRuntime)) return;
    if (
      rawCached === nativeStatus ||
      rawCached === lastPublishedStatusRef.current ||
      reconciledAppStatusRef.current === rawCached
    ) {
      return;
    }
    if (nativeStatus !== null && isStrictlyOlderCheckedAt(rawCached.checkedAt, nativeStatus.checkedAt)) {
      return;
    }
    reconciledAppStatusRef.current = rawCached;
    statusSeqRef.current += 1;
    setNativeError(null);

    const curProvider = latest.current.selectedProviderId;
    const curModelId = latest.current.selectedModelId;
    const curEffort = latest.current.selectedEffort;
    let effectiveProvider = curProvider;

    if (curModelId !== '' && rawCached.models.length > 0) {
      const keptModel = rawCached.models.find(
        (m) => m.providerId === curProvider && m.modelId === curModelId
      );
      if (keptModel !== undefined) {
        const nextEffort = reconcileEffortForModel(curEffort, keptModel);
        if (nextEffort !== curEffort) {
          latest.current = { ...latest.current, selectedEffort: nextEffort };
          setSelectedEffort(nextEffort);
        }
      } else {
        const picked = pickDefaultRuntimeModel(
          rawCached.models,
          curProvider !== '' ? curProvider : undefined
        );
        effectiveProvider = picked.providerId;
        const nextModelId = picked.model?.modelId ?? '';
        latest.current = {
          ...latest.current,
          selectedProviderId: picked.providerId,
          selectedModelId: nextModelId,
          selectedEffort: picked.effort
        };
        setSelectedProviderId(picked.providerId);
        setSelectedModelId(nextModelId);
        setSelectedEffort(picked.effort);
      }
      commitNativeStatus(rawCached);
    } else {
      effectiveProvider = applyNativeCatalogResult(rawCached, selectedRuntimeId, {
        ...(curProvider !== '' ? { providerHint: curProvider } : {}),
        autoSelectDefault: false
      });
    }

    if (effectiveProvider !== '' && rawCached.auth?.providerId !== effectiveProvider) {
      const capturedSeq = statusSeqRef.current;
      const targetRuntimeId = selectedRuntimeId;
      void chatApi
        .nativeStatus(targetRuntimeId, effectiveProvider)
        .then((withAuth) => {
          if (
            !shouldCommitNativeStatus(targetRuntimeId, capturedSeq, withAuth, {
              expectedProvider: effectiveProvider
            })
          ) {
            return;
          }
          commitNativeStatus(withAuth);
          notifyRuntimeStatusUpdated(withAuth);
        })
        .catch(() => undefined);
    }
  }, [
    activeRuntime,
    applyNativeCatalogResult,
    busy,
    commitNativeStatus,
    nativeLoading,
    nativeStatus,
    notifyRuntimeStatusUpdated,
    runtimeStatuses,
    selectedRuntimeId,
    shouldCommitNativeStatus
  ]);

  const resolve = async (revision: number) => {
    setResolveLoading(true);
    try {
      const next = await chatApi.resolveRole(role.roleId, revision);
      if (!mountedRef.current) return;
      setResolution(next);
      setResolveError(null);
    } catch (resolveFailure) {
      if (!mountedRef.current) return;
      setResolution(null);
      setResolveError(
        resolveFailure instanceof Error ? resolveFailure.message : String(resolveFailure)
      );
    } finally {
      if (mountedRef.current) setResolveLoading(false);
    }
  };

  useEffect(() => {
    void resolve(role.revision);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [role.roleId, role.revision]);

  useEffect(() => {
    setLoginNotice(null);
    setLoginError(null);
  }, [role.roleId]);

  const selectedModelEntry = useMemo(
    () =>
      (nativeStatus?.models ?? []).find(
        (m) => m.providerId === selectedProviderId && m.modelId === selectedModelId
      ),
    [nativeStatus, selectedModelId, selectedProviderId]
  );
  const selectedModelEfforts = selectedModelEntry?.efforts ?? [];

  const nativeOnlyTarget =
    activeRuntime !== undefined &&
    !supportsWorkbenchCredentialMode(activeRuntime.kind, selectedProviderId || undefined);

  const primaryCredentialSummary = useMemo(
    () =>
      filterCredentialsForProvider(
        credentials.filter((credential) => credential.source !== 'native_account'),
        selectedProviderId || undefined
      ),
    [credentials, selectedProviderId]
  );
  const eligiblePrimaryCredentials = primaryCredentialSummary.visible;
  const selectedPrimaryCredential = eligiblePrimaryCredentials.find(
    (c) => c.credentialId === selectedCredentialId
  );

  // Preferred-version upgrade strictly anchors to the SAVED role binding, never unsaved form draft.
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

  const hasPrimaryRuntimeModelDirty = PRIMARY_FIELDS.some((field) => dirty.has(field));
  const hasPrimaryCatalogDirty =
    dirty.has('runtime') || dirty.has('primaryModel') || dirty.has('primaryThinking');
  const hasAdvancedConfigDirty = ADVANCED_FIELDS.some((field) => dirty.has(field));

  const changeConfig = (next: string) => {
    bumpObjectEditVersion(key);
    setConfigSelection(next);
    setConfigNoticeFor(null);
    const nextDirty = new Set(dirty).add('runtimeConfigId');
    setDirty(nextDirty);
    saveDraft(nextDirty, { ...form, configSelection: next });
  };

  const clearAdvancedOverridesForPrimaryChange = (): Partial<RoleSettingsFormValues> => {
    const patch: {
      modelOverride?: boolean;
      providerId?: string;
      modelId?: string;
      variant?: string;
      thinkingOverride?: boolean;
      thinkingVariant?: string;
    } = {};
    if (modelOverride) {
      setModelOverride(false);
      setProviderId('');
      setModelId('');
      setVariant('');
      patch.modelOverride = false;
      patch.providerId = '';
      patch.modelId = '';
      patch.variant = '';
    }
    if (thinkingOverride) {
      setThinkingOverride(false);
      setThinkingVariant('');
      patch.thinkingOverride = false;
      patch.thinkingVariant = '';
    }
    return patch;
  };

  const handleSelectRuntimeBrand = (nextRuntimeId: string, nextKind: string) => {
    if (nextRuntimeId === selectedRuntimeId) return;
    bumpObjectEditVersion(key);
    const advancedPatch = clearAdvancedOverridesForPrimaryChange();
    // R1-02: Immediately invalidate stale model/provider/effort/status before probing the new runtime.
    pendingAutoSelectRef.current = { runtimeId: nextRuntimeId, kind: nextKind };
    setSelectedRuntimeId(nextRuntimeId);
    setSelectedProviderId('');
    setSelectedModelId('');
    setSelectedEffort('');
    setNativeStatus(null);
    setNativeError(null);
    setNativeLoading(true);
    setManualFallbackOpen(false);
    setManualFallbackDirtyForRuntimeId(null);
    setLoginNotice(null);
    setLoginError(null);
    setError(null);
    setNotice(null);
    const nextDirty = new Set(dirty);
    nextDirty.delete('model');
    nextDirty.delete('thinking');
    nextDirty.add('runtime');
    nextDirty.add('primaryModel');
    nextDirty.add('primaryThinking');
    setDirty(nextDirty);
    saveDraft(
      nextDirty,
      {
        ...form,
        ...advancedPatch,
        selectedRuntimeId: nextRuntimeId,
        selectedProviderId: '',
        selectedModelId: '',
        selectedEffort: ''
      },
      { manualFallbackDirtyForRuntimeId: null }
    );
  };

  const handleSelectPrimaryProvider = (nextProvider: string) => {
    bumpObjectEditVersion(key);
    const advancedPatch = clearAdvancedOverridesForPrimaryChange();
    const picked = pickDefaultRuntimeModel(nativeStatus?.models ?? [], nextProvider);
    const nextModelId = picked.model?.modelId ?? '';
    const nextEffort = picked.effort;
    const supportsCred =
      activeRuntime === undefined ||
      supportsWorkbenchCredentialMode(activeRuntime.kind, nextProvider || undefined);
    const nextAuthSource: PrimaryAuthMode =
      selectedAuthSource === 'legacy'
        ? 'legacy'
        : supportsCred
          ? selectedAuthSource
          : 'native_current';
    const nextCreds = filterCredentialsForProvider(
      credentials.filter((c) => c.source !== 'native_account'),
      nextProvider
    ).visible;
    const nextCredId =
      nextAuthSource === 'workbench_credential' &&
      nextCreds.some((c) => c.credentialId === selectedCredentialId)
        ? selectedCredentialId
        : nextAuthSource === 'legacy'
          ? selectedCredentialId
          : '';

    latest.current = {
      ...latest.current,
      selectedProviderId: nextProvider,
      selectedModelId: nextModelId,
      selectedEffort: nextEffort,
      selectedAuthSource: nextAuthSource,
      selectedCredentialId: nextCredId
    };
    setSelectedProviderId(nextProvider);
    setSelectedModelId(nextModelId);
    setSelectedEffort(nextEffort);
    setSelectedAuthSource(nextAuthSource);
    setSelectedCredentialId(nextCredId);
    setManualFallbackDirtyForRuntimeId(null);
    const nextDirty = new Set(dirty);
    nextDirty.delete('model');
    nextDirty.delete('thinking');
    nextDirty.add('primaryModel');
    nextDirty.add('primaryThinking');
    if (
      selectedAuthSource !== 'legacy' &&
      (nextAuthSource !== selectedAuthSource || nextCredId !== selectedCredentialId)
    ) {
      nextDirty.add('auth');
    }
    setDirty(nextDirty);
    saveDraft(
      nextDirty,
      {
        ...form,
        ...advancedPatch,
        selectedProviderId: nextProvider,
        selectedModelId: nextModelId,
        selectedEffort: nextEffort,
        selectedAuthSource: nextAuthSource,
        selectedCredentialId: nextCredId
      },
      { manualFallbackDirtyForRuntimeId: null }
    );
    if (selectedRuntimeId !== '') {
      void loadNativeCatalog(selectedRuntimeId, {
        providerHint: nextProvider,
        autoSelectDefault: false
      });
    }
  };

  const handleSelectPrimaryModel = (nextModel: NonNullable<typeof selectedModelEntry>) => {
    bumpObjectEditVersion(key);
    const advancedPatch = clearAdvancedOverridesForPrimaryChange();
    const nextEffort = reconcileEffortForModel(selectedEffort, nextModel);
    latest.current = {
      ...latest.current,
      selectedProviderId: nextModel.providerId,
      selectedModelId: nextModel.modelId,
      selectedEffort: nextEffort
    };
    setSelectedProviderId(nextModel.providerId);
    setSelectedModelId(nextModel.modelId);
    setSelectedEffort(nextEffort);
    setManualFallbackDirtyForRuntimeId(null);
    const nextDirty = new Set(dirty);
    nextDirty.delete('model');
    nextDirty.delete('thinking');
    nextDirty.add('primaryModel');
    if (nextEffort !== selectedEffort) {
      nextDirty.add('primaryThinking');
    }
    setDirty(nextDirty);
    saveDraft(
      nextDirty,
      {
        ...form,
        ...advancedPatch,
        selectedProviderId: nextModel.providerId,
        selectedModelId: nextModel.modelId,
        selectedEffort: nextEffort
      },
      { manualFallbackDirtyForRuntimeId: null }
    );
  };

  const handleSelectPrimaryEffort = (nextEffort: string) => {
    bumpObjectEditVersion(key);
    const advancedPatch = clearAdvancedOverridesForPrimaryChange();
    setSelectedEffort(nextEffort);
    const nextDirty = new Set(dirty);
    nextDirty.delete('model');
    nextDirty.delete('thinking');
    nextDirty.add('primaryThinking');
    setDirty(nextDirty);
    saveDraft(nextDirty, { ...form, ...advancedPatch, selectedEffort: nextEffort });
  };

  const resetToSaved = () => {
    bumpObjectEditVersion(key);
    const baseline = formFromRoleAndConfig(role, effectiveSavedConfig);
    pendingAutoSelectRef.current = null;
    applyFormValuesToState(baseline);
    setManualFallbackOpen(false);
    setManualFallbackDirtyForRuntimeId(null);
    clearPendingReceipt(role.roleId);
    setDirty(new Set());
    clearDraft(key);
    setError(null);
  };

  const confirmRecreateFromInvalidatedReceipt = () => {
    clearPendingReceipt(role.roleId);
    setError(null);
    setNotice('已确认放弃失效的待绑定配置回执；请再次点击保存或切换版本以当前设置重新创建配置。');
  };

  const discardPendingReceipt = () => {
    clearPendingReceipt(role.roleId);
    setError(null);
    setNotice('已清除待绑定运行配置回执；未提交的表单修改仍保留。');
  };

  const primarySelectionValidation = validatePrimarySelection({
    hasPrimaryRuntimeModelDirty,
    hasPrimaryCatalogDirty,
    selectedRuntimeId,
    activeRuntime,
    nativeLoading,
    nativeError,
    nativeStatus,
    selectedProviderId,
    selectedModelId,
    selectedEffort,
    manualFallbackDirtyForRuntimeId
  });

  type BuildTargetSpecResult =
    | {
        readonly ok: true;
        readonly runtimeId: string;
        readonly clonedName: string;
        readonly clonedDescription: string;
        readonly model?: ModelSelection;
        readonly thinking?: ThinkingSelection | null;
        readonly authSource?: 'native_current' | 'workbench_credential';
        readonly credentialIds: readonly string[];
        readonly nativeDefaults?: RuntimeConfigSummary['nativeDefaults'];
        readonly identityPatch: Record<string, unknown>;
        readonly intent: string;
        readonly successMessage: string;
      }
    | {
        readonly ok: false;
        readonly notice?: string;
        readonly error?: string;
        readonly liveConfigToNotify?: RuntimeConfigSummary;
      };

  const buildPrimarySaveSpec = (params: {
    readonly liveSelf: RoleSummary;
    readonly liveConfig: RuntimeConfigSummary | null;
    readonly snapshotValues: RoleSettingsFormValues;
    readonly snapshotDirty: ReadonlySet<Field>;
    readonly targetRuntime: RuntimeInstallation;
    readonly submittedCredentialId?: string;
  }): BuildTargetSpecResult => {
    const { liveSelf, liveConfig, snapshotValues, snapshotDirty, targetRuntime } = params;
    const trimmedProvider = snapshotValues.selectedProviderId.trim();
    const trimmedModel = snapshotValues.selectedModelId.trim();
    const trimmedEffort = snapshotValues.selectedEffort.trim();

    let resolvedAuthSource: 'native_current' | 'workbench_credential' | undefined;
    let resolvedCredentialIds: readonly string[] = [];
    const targetSupportsCred = supportsWorkbenchCredentialMode(
      targetRuntime.kind,
      trimmedProvider
    );

    if (snapshotDirty.has('auth')) {
      if (
        snapshotValues.selectedAuthSource === 'workbench_credential' &&
        params.submittedCredentialId !== undefined
      ) {
        resolvedAuthSource = 'workbench_credential';
        resolvedCredentialIds = [params.submittedCredentialId];
      } else {
        resolvedAuthSource = 'native_current';
        resolvedCredentialIds = [];
      }
    } else if (liveConfig === null) {
      resolvedAuthSource = 'native_current';
      resolvedCredentialIds = [];
    } else if (liveConfig.authSource === 'native_current') {
      resolvedAuthSource = 'native_current';
      resolvedCredentialIds = [];
    } else if (
      liveConfig.authSource === 'workbench_credential' ||
      hasLegacyCredentials(liveConfig)
    ) {
      const sameRuntimeAndProvider =
        liveConfig.runtimeId === snapshotValues.selectedRuntimeId &&
        (liveConfig.model?.providerId ?? '') === trimmedProvider;
      if (!sameRuntimeAndProvider && !targetSupportsCred) {
        return {
          ok: false,
          error: '目标 Runtime 或 Provider 不支持原凭据模式，请在「认证方式」显式选择新的认证方式后再保存。'
        };
      }
      const compatibleCredSet = new Set(
        filterCredentialsForProvider(
          credentials.filter((c) => c.source !== 'native_account'),
          trimmedProvider
        ).visible.map((c) => c.credentialId)
      );
      const allCompatible =
        sameRuntimeAndProvider ||
        liveConfig.credentialIds.every((id) => compatibleCredSet.has(id));
      if (!allCompatible) {
        return {
          ok: false,
          error: `原有凭据与目标 Provider（${trimmedProvider}）不兼容；请在「认证方式」显式重新选择凭据或切换为本机登录。`
        };
      }
      resolvedAuthSource = liveConfig.authSource;
      resolvedCredentialIds = [...liveConfig.credentialIds];
    } else {
      resolvedAuthSource = undefined;
      resolvedCredentialIds = [];
    }

    const nextModel: ModelSelection = {
      providerId: trimmedProvider,
      modelId: trimmedModel
    };
    const nextThinking: ThinkingSelection | null =
      trimmedEffort !== '' ? { variant: trimmedEffort } : null;

    const identityPatch: Record<string, unknown> = {};
    if (snapshotDirty.has('name')) identityPatch.name = snapshotValues.name;
    if (snapshotDirty.has('description')) identityPatch.description = snapshotValues.description;
    const advancedModel = snapshotDirty.has('model') ? modelOf(snapshotValues) : undefined;
    const advancedThinking = snapshotDirty.has('thinking')
      ? thinkingOf(snapshotValues)
      : undefined;
    if (advancedModel !== undefined) identityPatch.model = advancedModel;
    else if (liveSelf.model !== undefined) identityPatch.model = null;
    if (advancedThinking !== undefined) identityPatch.thinking = advancedThinking;
    else if (liveSelf.thinking !== undefined) identityPatch.thinking = null;

    const intent = buildRuntimeConfigIntent({
      runtimeId: snapshotValues.selectedRuntimeId,
      providerId: trimmedProvider,
      modelId: trimmedModel,
      effort: trimmedEffort,
      authSource: resolvedAuthSource,
      credentialIds: resolvedCredentialIds
    });

    const clonedName = `${(snapshotDirty.has('name') ? snapshotValues.name : liveSelf.name).trim() || '智能体'} · ${runtimeDisplayName(targetRuntime.kind, targetRuntime.brand)}`.slice(
      0,
      200
    );

    return {
      ok: true,
      runtimeId: snapshotValues.selectedRuntimeId,
      clonedName,
      clonedDescription: (snapshotDirty.has('description')
        ? snapshotValues.description
        : liveSelf.description
      ).trim(),
      model: nextModel,
      thinking: nextThinking,
      ...(resolvedAuthSource === undefined ? {} : { authSource: resolvedAuthSource }),
      credentialIds: resolvedCredentialIds,
      identityPatch,
      intent,
      successMessage: `已为本智能体创建独立运行配置并保存切换（${runtimeDisplayName(targetRuntime.kind, targetRuntime.brand)} · ${nextModel.providerId} / ${nextModel.modelId}${nextThinking ? ` · 思考：${formatEffortLabel(nextThinking.variant)}` : ''}）。`
    };
  };

  const buildPreferredSwitchSpec = (params: {
    readonly liveSelf: RoleSummary;
    readonly liveConfig: RuntimeConfigSummary | null;
    readonly preferredRuntime: RuntimeInstallation;
    readonly snapshotValues?: RoleSettingsFormValues;
    readonly snapshotDirty?: ReadonlySet<Field>;
  }): BuildTargetSpecResult => {
    const { liveSelf, liveConfig, preferredRuntime, snapshotValues, snapshotDirty } = params;
    if (liveConfig === null) {
      return {
        ok: false,
        error: '无法读取当前运行配置的最新修订，已阻止写入；请稍后重试。'
      };
    }
    if (liveConfig.archived) {
      return {
        ok: false,
        error: '当前运行配置已归档，无法切换运行时版本。',
        liveConfigToNotify: liveConfig
      };
    }
    if (liveConfig.runtimeId === preferredRuntime.runtimeId) {
      return {
        ok: false,
        notice: '当前运行配置已指向本机首选版本。',
        liveConfigToNotify: liveConfig
      };
    }

    const identityPatch: Record<string, unknown> = {};
    if (snapshotValues !== undefined && snapshotDirty !== undefined) {
      if (snapshotDirty.has('name')) identityPatch.name = snapshotValues.name;
      if (snapshotDirty.has('description')) identityPatch.description = snapshotValues.description;
    }

    const intent = buildRuntimeConfigIntent({
      runtimeId: preferredRuntime.runtimeId,
      providerId: liveConfig.model?.providerId ?? '',
      modelId: liveConfig.model?.modelId ?? '',
      effort: liveConfig.thinking?.variant ?? '',
      authSource: liveConfig.authSource,
      credentialIds: liveConfig.credentialIds
    });

    const clonedName = `${liveSelf.name || liveConfig.name || '智能体'} · ${runtimeDisplayName(preferredRuntime.kind, preferredRuntime.brand)} ${formatRuntimeVersion(preferredRuntime.version)}`.slice(
      0,
      200
    );

    return {
      ok: true,
      runtimeId: preferredRuntime.runtimeId,
      clonedName,
      clonedDescription: liveConfig.description,
      ...(liveConfig.model === undefined ? {} : { model: liveConfig.model }),
      ...(liveConfig.thinking === undefined ? {} : { thinking: liveConfig.thinking }),
      ...(liveConfig.authSource === undefined ? {} : { authSource: liveConfig.authSource }),
      credentialIds: liveConfig.credentialIds,
      ...(liveConfig.nativeDefaults === undefined
        ? {}
        : { nativeDefaults: liveConfig.nativeDefaults }),
      identityPatch,
      intent,
      successMessage: `已为本智能体创建独立运行配置并切换至本机首选版本 ${formatRuntimeVersion(preferredRuntime.version)}（${classifyInstallationOrigin(preferredRuntime.executablePath).label}）；其它智能体不受影响。`
    };
  };

  const executeCloneAndRebind = async (plan: {
    readonly source: 'save' | 'preferred_switch';
    readonly token: ObjectSaveToken;
    readonly expectedRole: RoleSummary;
    readonly expectedConfig: RuntimeConfigSummary | undefined;
    readonly submittedValues: RoleSettingsFormValues;
    readonly submittedDirty: ReadonlySet<Field>;
    readonly submittedManualFallbackRuntimeId: string | null;
    readonly idleBusyMessage: string;
    readonly setBusyFlag: (busy: boolean) => void;
    readonly beforeStage2Check?: () => string | null;
    readonly buildSpec: (params: {
      readonly liveSelf: RoleSummary;
      readonly liveConfig: RuntimeConfigSummary | null;
    }) => BuildTargetSpecResult;
  }) => {
    const {
      source,
      token,
      expectedRole,
      expectedConfig,
      submittedValues,
      submittedDirty,
      submittedManualFallbackRuntimeId,
      idleBusyMessage,
      setBusyFlag,
      beforeStage2Check,
      buildSpec
    } = plan;
    const roleKey = draftKey('role', expectedRole.roleId, 'settings');
    let settled = false;
    setBusyFlag(true);
    setError(null);
    setNotice(null);

    const reportError = (msg: string) => {
      if (mountedRef.current) setError(msg);
      emitRoleStoreEvent(roleKey, { type: 'save_error', message: msg });
    };

    try {
      // Stage 1: Frontend best-effort UX idle check before writing
      const liveIdle = await checkRoleIdleLive(expectedRole.roleId);
      if (mountedRef.current) setIdleStatus(liveIdle);
      if (liveIdle !== 'idle') {
        reportError(idleBusyMessage);
        return;
      }

      if (beforeStage2Check) {
        const preCheckError = beforeStage2Check();
        if (preCheckError !== null) {
          reportError(preCheckError);
          return;
        }
      }

      const configIdToRead =
        source === 'preferred_switch'
          ? expectedConfig?.runtimeConfigId
          : expectedRole.runtimeConfigId;

      // Stage 2: Fresh role binding/revision & config revision read immediately before writing
      const [liveRoles, liveConfig] = await Promise.all([
        chatApi.listRoles(true).catch(() => null),
        configIdToRead !== undefined
          ? chatApi.getRuntimeConfig(configIdToRead).catch(() => null)
          : Promise.resolve(null)
      ]);

      if (liveRoles === null) {
        reportError('无法确认当前智能体与运行配置的最新绑定状态，已阻止写入；请稍后重试。');
        return;
      }
      const liveSelf = liveRoles.find((candidate) => candidate.roleId === expectedRole.roleId);
      if (liveSelf === undefined || liveSelf.archived) {
        if (liveSelf !== undefined) onChanged(liveSelf);
        reportError('当前智能体已归档或不存在，无法继续保存。');
        return;
      }

      const storedReceipt = readPendingReceipt(expectedRole.roleId);
      if (storedReceipt?.invalidatedReason != null) {
        reportError(storedReceipt.invalidatedReason);
        return;
      }

      // Check R1-05 / R3-01 ambiguous Step 2 outcome FIRST (before already-preferred early returns!):
      // if the role on server is ALREADY bound to storedReceipt.configId:
      if (storedReceipt !== null && liveSelf.runtimeConfigId === storedReceipt.configId) {
        const boundCfg =
          (await chatApi.getRuntimeConfig(storedReceipt.configId).catch(() => null)) ??
          configs.find((c) => c.runtimeConfigId === storedReceipt.configId);
        if (boundCfg !== undefined && boundCfg !== null) {
          onConfigChanged?.(boundCfg);
          lastCommittedConfigRef.current = boundCfg;
        }
        const pendingMatchesBound =
          boundCfg === undefined ||
          boundCfg === null ||
          (!boundCfg.archived &&
            boundCfg.revision === storedReceipt.configRevision &&
            intentFromRuntimeConfig(boundCfg) === storedReceipt.intent);
        if (pendingMatchesBound) {
          let currentMatchesReceiptIntent = false;
          if (source === 'preferred_switch') {
            currentMatchesReceiptIntent = storedReceipt.source === 'preferred_switch';
          } else {
            const candidateSpec = buildSpec({
              liveSelf,
              liveConfig: liveConfig ?? boundCfg ?? null
            });
            currentMatchesReceiptIntent =
              candidateSpec.ok && candidateSpec.intent === storedReceipt.intent;
          }

          if (!currentMatchesReceiptIntent) {
            // R1-05 (B vs A): Previously created config A already landed on server, while user switched to new intent B.
            // Clear expired receipt for A (zero duplicate PATCH on A), preserve B's draft & dirty completely intact!
            clearPendingReceipt(expectedRole.roleId);
            if (liveSelf.revision !== expectedRole.revision) {
              completeObjectSave(token);
              settled = true;
              const syncNotice = `检测到先前配置「${storedReceipt.configName}」已在服务端绑定（已同步最新修订 ${liveSelf.revision}）；当前新修改的草稿已保留，请再次点击保存提交新配置。`;
              emitRoleStoreEvent(roleKey, {
                type: 'save_notice',
                ...(boundCfg ? { config: boundCfg } : {}),
                message: syncNotice
              });
              if (mountedRef.current) setNotice(syncNotice);
              onChanged(liveSelf);
              if (mountedRef.current) void resolve(liveSelf.revision);
              return;
            }
            // Revision already up-to-date -> fall through cleanly to create & bind new selection B!
          } else {
            const origSubmittedDirty = new Set<Field>(storedReceipt.submittedDirty);
            const origSubmittedValues = storedReceipt.submittedValues;
            const hasOrigUnlanded = hasUnlandedIdentityOrOverrideDiff(
              liveSelf,
              origSubmittedDirty,
              origSubmittedValues,
              storedReceipt.source
            );
            const hasRetryUnlanded =
              hasOrigUnlanded ||
              hasUnlandedIdentityOrOverrideDiff(
                liveSelf,
                submittedDirty,
                submittedValues,
                source
              );

            if (!hasRetryUnlanded) {
              clearPendingReceipt(expectedRole.roleId);
              completeObjectSave(token);
              settled = true;
              const successMessage = `检测到待绑定配置「${storedReceipt.configName}」已在服务端绑定，已完成同步，未重复写入。`;
              const { syncedForm, remainingDraft } = settleCommittedDraft({
                draftKey: roleKey,
                finalRole: liveSelf,
                syncedConfig: boundCfg ?? undefined,
                submittedDirty: origSubmittedDirty,
                submittedValues: origSubmittedValues,
                fallbackCurrent: latest.current,
                fallbackDirty: dirtyRef.current,
                fallbackManualRuntimeId: submittedManualFallbackRuntimeId
              });
              const fullNotice =
                remainingDraft === null ? successMessage : `${successMessage} 你之后的编辑仍保留，未提交。`;
              emitRoleStoreEvent(roleKey, {
                type: 'save_committed',
                ...(boundCfg ? { config: boundCfg } : {}),
                notice: fullNotice,
                syncedForm,
                remainingDraft
              });
              onChanged(liveSelf);
              if (mountedRef.current) void resolve(liveSelf.revision);
              return;
            }
            // Binding landed during uncertain Step 2, while user added/kept unlanded identity diffs:
            if (liveSelf.revision !== expectedRole.revision) {
              clearPendingReceipt(expectedRole.roleId);
              const primaryOnlySubmitted = new Set<Field>(
                Array.from(origSubmittedDirty).filter((f) => PRIMARY_FIELDS.includes(f))
              );
              completeObjectSave(token);
              settled = true;
              const infoMsg = `检测到待绑定配置「${storedReceipt.configName}」已在服务端生效（已刷新修订 ${liveSelf.revision}）；剩余未提交修改已保留，请再次点击保存提交。`;
              const { syncedForm, remainingDraft } = settleCommittedDraft({
                draftKey: roleKey,
                finalRole: liveSelf,
                syncedConfig: boundCfg ?? undefined,
                submittedDirty: primaryOnlySubmitted,
                submittedValues: origSubmittedValues,
                fallbackCurrent: latest.current,
                fallbackDirty: dirtyRef.current,
                fallbackManualRuntimeId: submittedManualFallbackRuntimeId
              });
              emitRoleStoreEvent(roleKey, {
                type: 'save_committed',
                ...(boundCfg ? { config: boundCfg } : {}),
                notice: infoMsg,
                syncedForm,
                remainingDraft
              });
              onChanged(liveSelf);
              if (mountedRef.current) void resolve(liveSelf.revision);
              return;
            }
          }
        } else {
          // Bound on server, but target config itself has since been modified/archived externally
          clearPendingReceipt(expectedRole.roleId);
          onChanged(liveSelf);
          reportError(
            `检测到智能体已绑定配置「${storedReceipt.configName}」，但该配置已被外部修改或归档；已刷新最新状态并保留你的草稿，请核对后再操作。`
          );
          return;
        }
      }

      if (
        liveSelf.runtimeConfigId !== expectedRole.runtimeConfigId ||
        liveSelf.revision !== expectedRole.revision
      ) {
        onChanged(liveSelf);
        reportError('当前智能体绑定或修订已变更，已刷新最新状态并保留你的未保存草稿，请核对后再试。');
        return;
      }
      if (configIdToRead !== undefined && liveConfig === null) {
        reportError('无法读取当前运行配置的最新修订，已阻止写入；请稍后重试。');
        return;
      }
      // R1-03: Check full liveConfig.revision drift (not just runtimeId!)
      if (
        liveConfig !== null &&
        expectedConfig !== undefined &&
        (liveConfig.revision !== expectedConfig.revision ||
          liveConfig.runtimeId !== expectedConfig.runtimeId)
      ) {
        onConfigChanged?.(liveConfig);
        reportError(
          '当前运行配置已被其它操作更新（修订已变更），已刷新最新状态并保留你的未保存草稿，请核对后再保存。'
        );
        return;
      }
      // R1-03: Fail-closed against fresh liveConfig when credentials are involved
      if (configUsesCredentials(liveConfig) && (credentialsLoading || credentialsError !== null)) {
        reportError(
          credentialsLoading
            ? '凭据元数据仍在加载，已阻止涉及凭据的配置保存或切换；请稍候再试。'
            : '凭据元数据读取失败，已阻止涉及凭据的配置保存或切换；请先恢复连接目录后再试。'
        );
        return;
      }

      const spec = buildSpec({ liveSelf, liveConfig });
      if (!spec.ok) {
        if (spec.liveConfigToNotify) onConfigChanged?.(spec.liveConfigToNotify);
        if (spec.notice) {
          if (mountedRef.current) setNotice(spec.notice);
        } else {
          reportError(spec.error ?? '保存参数无效，已阻止写入。');
        }
        return;
      }

      // Re-read receipt fresh from external store (not closure!) before Step 1 vs reuse decision.
      const freshReceipt = readPendingReceipt(expectedRole.roleId);
      if (freshReceipt?.invalidatedReason != null) {
        reportError(freshReceipt.invalidatedReason);
        return;
      }

      const reusableReceipt =
        freshReceipt !== null && freshReceipt.intent === spec.intent ? freshReceipt : null;

      let targetConfigId: string;
      let targetConfigName: string;
      let targetConfigRevision: number;
      let activeReceipt: PendingCreatedConfigReceipt;
      let targetConfigObj: RuntimeConfigSummary;

      if (reusableReceipt !== null) {
        // R2-01: Verify the pending created config still exists, is unarchived, matches revision, and has not drifted externally.
        const existingTarget = await chatApi
          .getRuntimeConfig(reusableReceipt.configId)
          .catch(() => null);
        if (existingTarget === null) {
          const reason = `无法读取待绑定运行配置「${reusableReceipt.configName}」的最新状态（可能已被删除或读取失败）；已阻止绑定，当前草稿已保留。请点击「确认以当前设置重新创建新配置」后再创建。`;
          writePendingReceipt(expectedRole.roleId, {
            ...reusableReceipt,
            invalidatedReason: reason,
            partialError: reason
          });
          reportError(reason);
          return;
        }
        if (existingTarget.archived) {
          onConfigChanged?.(existingTarget);
          const reason = `待绑定运行配置「${reusableReceipt.configName}」已被归档；已阻止绑定以防使用已归档配置，当前草稿已保留。请点击「确认以当前设置重新创建新配置」后再创建。`;
          writePendingReceipt(expectedRole.roleId, {
            ...reusableReceipt,
            invalidatedReason: reason,
            partialError: reason
          });
          reportError(reason);
          return;
        }
        if (
          existingTarget.revision !== reusableReceipt.configRevision ||
          intentFromRuntimeConfig(existingTarget) !== reusableReceipt.intent
        ) {
          onConfigChanged?.(existingTarget);
          const reason = `待绑定运行配置「${reusableReceipt.configName}」已被其它操作改写（修订或模型/认证配置已漂移）；已阻止绑定且不会静默重建，当前草稿已保留。请确认后点击「确认以当前设置重新创建新配置」。`;
          writePendingReceipt(expectedRole.roleId, {
            ...reusableReceipt,
            invalidatedReason: reason,
            partialError: reason
          });
          reportError(reason);
          return;
        }
        targetConfigObj = existingTarget;
        targetConfigId = existingTarget.runtimeConfigId;
        targetConfigName = existingTarget.name || existingTarget.runtimeConfigId;
        targetConfigRevision = existingTarget.revision;
        activeReceipt = reusableReceipt;
      } else {
        // Step 1: Create dedicated isolated RuntimeConfig
        const created = await chatApi.createRuntimeConfig({
          name: spec.clonedName,
          description: spec.clonedDescription,
          runtimeId: spec.runtimeId,
          ...(spec.model === undefined ? {} : { model: spec.model }),
          ...(spec.thinking === undefined ? {} : { thinking: spec.thinking }),
          ...(spec.authSource === undefined ? {} : { authSource: spec.authSource }),
          ...(spec.credentialIds.length > 0 ? { credentialIds: [...spec.credentialIds] } : {}),
          ...(spec.nativeDefaults === undefined ? {} : { nativeDefaults: spec.nativeDefaults })
        });
        targetConfigObj = created;
        targetConfigId = created.runtimeConfigId;
        targetConfigName = created.name || created.runtimeConfigId;
        targetConfigRevision = created.revision;
        activeReceipt = {
          source,
          configId: targetConfigId,
          configName: targetConfigName,
          configRevision: targetConfigRevision,
          runtimeId: spec.runtimeId,
          intent: spec.intent,
          submittedDirty: Array.from(submittedDirty),
          submittedValues,
          partialError: null,
          invalidatedReason: null
        };
        // Persist & notify immediately (do NOT touch RoleSettingsDraft so concurrent identity edits remain intact!)
        writePendingReceipt(expectedRole.roleId, activeReceipt);
        onConfigChanged?.(created);
      }

      // Step 2 (R1-05): Always finish updateRole unconditionally even if unmounted!
      let finalRole: RoleSummary;
      try {
        const shouldSendConfigId = liveSelf.runtimeConfigId !== targetConfigId;
        finalRole = await chatApi.updateRole(liveSelf.roleId, liveSelf.revision, {
          ...spec.identityPatch,
          ...(shouldSendConfigId ? { runtimeConfigId: targetConfigId } : {})
        } as never);
      } catch (roleUpdateError) {
        const errMsg =
          roleUpdateError instanceof Error ? roleUpdateError.message : String(roleUpdateError);
        const partialMsg = `已创建独立运行配置「${targetConfigName}」，但更新智能体绑定失败（${errMsg}）。请点击「重新读取当前修订」核对后再次重试完成绑定，不会重复创建。`;
        writePendingReceipt(expectedRole.roleId, {
          ...activeReceipt,
          partialError: partialMsg
        });
        reportError(partialMsg);
        return;
      }

      // Clean settlement across unmounted / remounted instances (R1-05, R2-02)
      clearPendingReceipt(expectedRole.roleId);
      completeObjectSave(token);
      settled = true;

      const syncedConfig = targetConfigObj;
      lastCommittedConfigRef.current = syncedConfig;
      const { syncedForm, remainingDraft } = settleCommittedDraft({
        draftKey: roleKey,
        finalRole,
        syncedConfig,
        submittedDirty,
        submittedValues,
        fallbackCurrent: latest.current,
        fallbackDirty: dirtyRef.current,
        fallbackManualRuntimeId: submittedManualFallbackRuntimeId
      });
      const fullNotice =
        remainingDraft === null ? spec.successMessage : `${spec.successMessage} 你之后的编辑仍保留，未提交。`;
      emitRoleStoreEvent(roleKey, {
        type: 'save_committed',
        config: syncedConfig,
        notice: fullNotice,
        syncedForm,
        remainingDraft
      });
      onChanged(finalRole);
      if (mountedRef.current) {
        void resolve(finalRole.revision);
      }
    } catch (saveError) {
      if (!settled) completeObjectSave(token);
      reportError(saveError instanceof Error ? saveError.message : String(saveError));
    } finally {
      if (!settled) completeObjectSave(token);
      if (mountedRef.current) setBusyFlag(false);
    }
  };

  const save = async () => {
    const latestReceipt = readPendingReceipt(role.roleId);
    const hasPendingAction = latestReceipt !== null;
    if (busy || (dirty.size === 0 && !hasPendingAction) || role.archived) return;

    if (latestReceipt?.invalidatedReason != null) {
      setError(latestReceipt.invalidatedReason);
      return;
    }

    // Snapshot form values & dirty set at submit start (R2-02)
    const snapshotValues: RoleSettingsFormValues = { ...latest.current };
    const snapshotDirty = new Set<Field>(dirty);
    const snapshotManualFallbackRuntimeId = manualFallbackRef.current;

    // Retrying an unresolved preferred_switch receipt directly from sticky Save button (dirty may be empty or contain identity fields only)
    if (
      !hasPrimaryRuntimeModelDirty &&
      !hasAdvancedConfigDirty &&
      latestReceipt !== null &&
      latestReceipt.source === 'preferred_switch'
    ) {
      const involvesCreds =
        configUsesCredentials(effectiveSavedConfig) || latestReceipt.intent.includes('workbench_credential');
      if (involvesCreds && credentialsLoading) {
        setError('凭据元数据仍在加载，已阻止凭据相关保存；请稍候再试。');
        return;
      }
      if (involvesCreds && credentialsError !== null) {
        setError('凭据元数据读取失败，已阻止凭据相关保存；请先恢复连接目录后再试。');
        return;
      }
      const preferredTarget = runtimes.find((r) => r.runtimeId === latestReceipt.runtimeId);
      if (!preferredTarget) {
        setError('无法定位待绑定首选版本对应的 Runtime 安装，请先放弃回执或重新选择。');
        return;
      }
      const token = beginObjectSave(key);
      if (token === null) {
        setError('保存或切换正在进行中，请稍候。');
        return;
      }
      await executeCloneAndRebind({
        source: 'preferred_switch',
        token,
        expectedRole: role,
        expectedConfig: effectiveSavedConfig,
        submittedValues: snapshotValues,
        submittedDirty: snapshotDirty,
        submittedManualFallbackRuntimeId: snapshotManualFallbackRuntimeId,
        idleBusyMessage:
          '当前智能体存在进行中或待处理的工作（或空闲状态未确认），请待空闲后再绑定运行配置。',
        setBusyFlag: setLocalBusy,
        buildSpec: ({ liveSelf, liveConfig }) =>
          buildPreferredSwitchSpec({
            liveSelf,
            liveConfig,
            preferredRuntime: preferredTarget,
            snapshotValues,
            snapshotDirty
          })
      });
      return;
    }

    // Path 1: Primary Runtime / Model / Thinking / Auth mutation
    // R1-01 (Main architectural decision): Always create a dedicated RuntimeConfig and optimistically rebind this role.
    if (hasPrimaryRuntimeModelDirty) {
      const validation = validatePrimarySelection({
        hasPrimaryRuntimeModelDirty,
        hasPrimaryCatalogDirty,
        selectedRuntimeId: snapshotValues.selectedRuntimeId,
        activeRuntime,
        nativeLoading,
        nativeError,
        nativeStatus,
        selectedProviderId: snapshotValues.selectedProviderId,
        selectedModelId: snapshotValues.selectedModelId,
        selectedEffort: snapshotValues.selectedEffort,
        manualFallbackDirtyForRuntimeId: snapshotManualFallbackRuntimeId
      });
      if (!validation.valid) {
        setError(validation.reason ?? '请选择或填写有效的 Runtime、模型与思考强度。');
        return;
      }

      const targetRuntime = activeRuntime!;
      const trimmedProvider = snapshotValues.selectedProviderId.trim();

      // R1-03: Fail-closed whenever credentials are involved (including legacy authSource===undefined with credentialIds).
      const involvesCredentials =
        snapshotDirty.has('auth') ||
        snapshotValues.selectedAuthSource === 'workbench_credential' ||
        snapshotValues.selectedAuthSource === 'legacy' ||
        configUsesCredentials(effectiveSavedConfig);
      if (involvesCredentials && credentialsLoading) {
        setError('凭据元数据仍在加载，已阻止凭据相关保存；请稍候再试。');
        return;
      }
      if (involvesCredentials && credentialsError !== null) {
        setError('凭据元数据读取失败，已阻止凭据相关保存；请先恢复连接目录后再试。');
        return;
      }
      if (
        snapshotDirty.has('auth') &&
        snapshotValues.selectedAuthSource === 'workbench_credential' &&
        !supportsWorkbenchCredentialMode(targetRuntime.kind, trimmedProvider)
      ) {
        setError('当前 Runtime 或 Provider 不支持工作台 API Key 模式，请改用本机当前账号。');
        return;
      }
      if (
        snapshotDirty.has('auth') &&
        snapshotValues.selectedAuthSource === 'workbench_credential' &&
        selectedPrimaryCredential === undefined
      ) {
        setError('工作台 API Key 模式需要选择一个适用于当前 Provider 的有效密钥。');
        return;
      }
      if (
        snapshotDirty.has('model') &&
        snapshotValues.modelOverride &&
        modelOf(snapshotValues) === undefined
      ) {
        setError('模型覆盖需要同时填写 providerId 与 modelId；或取消覆盖让角色跟随运行配置。');
        return;
      }
      if (
        snapshotDirty.has('thinking') &&
        snapshotValues.thinkingOverride &&
        thinkingOf(snapshotValues) === undefined
      ) {
        setError('思考覆盖需要填写 variant；或取消覆盖让角色跟随运行配置。');
        return;
      }

      const primaryDirty: Set<Field> = new Set(
        [...snapshotDirty].filter((field) => field !== 'runtimeConfigId')
      );

      const token = beginObjectSave(key);
      if (token === null) {
        setError('保存或切换正在进行中，请稍候。');
        return;
      }
      await executeCloneAndRebind({
        source: 'save',
        token,
        expectedRole: role,
        expectedConfig: effectiveSavedConfig,
        submittedValues: snapshotValues,
        submittedDirty: primaryDirty,
        submittedManualFallbackRuntimeId: snapshotManualFallbackRuntimeId,
        idleBusyMessage:
          '当前智能体存在进行中或待处理的工作（或空闲状态未确认），请待空闲后再保存运行与模型变更。',
        setBusyFlag: setLocalBusy,
        buildSpec: ({ liveSelf, liveConfig }) =>
          buildPrimarySaveSpec({
            liveSelf,
            liveConfig,
            snapshotValues,
            snapshotDirty: primaryDirty,
            targetRuntime,
            submittedCredentialId: selectedPrimaryCredential?.credentialId
          })
      });
      return;
    }

    // Path 2: Role-only edits (identity and/or advanced shared-config/override fields)
    const model = snapshotValues.modelOverride ? modelOf(snapshotValues) : null;
    const thinking = snapshotValues.thinkingOverride ? thinkingOf(snapshotValues) : null;
    if (snapshotDirty.has('model') && snapshotValues.modelOverride && model === undefined) {
      setError('模型覆盖需要同时填写 providerId 与 modelId；或取消覆盖让角色跟随运行配置。');
      return;
    }
    if (snapshotDirty.has('thinking') && snapshotValues.thinkingOverride && thinking === undefined) {
      setError('思考覆盖需要填写 variant；或取消覆盖让角色跟随运行配置。');
      return;
    }
    const patch: Record<string, unknown> = {};
    if (snapshotDirty.has('name')) patch.name = snapshotValues.name;
    if (snapshotDirty.has('description')) patch.description = snapshotValues.description;
    if (snapshotDirty.has('runtimeConfigId')) {
      patch.runtimeConfigId =
        snapshotValues.configSelection === '' ? null : snapshotValues.configSelection;
    }
    if (snapshotDirty.has('model')) patch.model = model ?? null;
    if (snapshotDirty.has('thinking')) patch.thinking = thinking ?? null;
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
      completeObjectSave(token);
      settled = true;
      const nextConfig =
        configs.find((c) => c.runtimeConfigId === next.runtimeConfigId) ??
        (lastCommittedConfigRef.current?.runtimeConfigId === next.runtimeConfigId
          ? lastCommittedConfigRef.current
          : undefined);
      const { syncedForm, remainingDraft } = settleCommittedDraft({
        draftKey: key,
        finalRole: next,
        syncedConfig: nextConfig,
        submittedDirty: snapshotDirty,
        submittedValues: snapshotValues,
        fallbackCurrent: latest.current,
        fallbackDirty: dirtyRef.current,
        fallbackManualRuntimeId: snapshotManualFallbackRuntimeId
      });
      const baseMsg = `已保存提交时的修订 ${next.revision}`;
      const fullNotice =
        remainingDraft === null
          ? `已保存修订 ${next.revision}。`
          : `${baseMsg}；你之后的编辑仍保留，未提交。`;
      emitRoleStoreEvent(key, {
        type: 'save_committed',
        ...(nextConfig ? { config: nextConfig } : {}),
        notice: fullNotice,
        syncedForm,
        remainingDraft
      });
      onChanged(next);
      if (mountedRef.current) {
        void resolve(next.revision);
      }
    } catch (saveError) {
      if (!settled) completeObjectSave(token);
      const msg = saveError instanceof Error ? saveError.message : String(saveError);
      if (mountedRef.current) setError(msg);
      emitRoleStoreEvent(key, { type: 'save_error', message: msg });
    } finally {
      if (!settled) completeObjectSave(token);
      if (mountedRef.current) setLocalBusy(false);
    }
  };

  const reload = async () => {
    try {
      const next = await chatApi.getRole(role.roleId);
      const currentReceipt = readPendingReceipt(role.roleId);
      if (currentReceipt !== null && currentReceipt.partialError && !currentReceipt.invalidatedReason) {
        writePendingReceipt(role.roleId, { ...currentReceipt, partialError: null });
      }
      onChanged(next);
      setError(null);
      setNotice(`已读取当前修订 ${next.revision}；你的未保存输入仍保留，请核对后再保存。`);
    } catch (reloadError) {
      setError(reloadError instanceof Error ? reloadError.message : String(reloadError));
    }
  };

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

    const latestReceipt = readPendingReceipt(role.roleId);
    if (latestReceipt?.invalidatedReason != null) {
      setError(latestReceipt.invalidatedReason);
      return;
    }

    // R1-03: Fail-closed entry check against savedConfig when credentials are involved.
    if (configUsesCredentials(savedConfig) && credentialsLoading) {
      setError('凭据元数据仍在加载，已阻止涉及凭据的运行时版本切换；请稍候再试。');
      return;
    }
    if (configUsesCredentials(savedConfig) && credentialsError !== null) {
      setError('凭据元数据读取失败，已阻止涉及凭据的运行时版本切换；请先恢复连接目录后再试。');
      return;
    }

    const token = beginObjectSave(key);
    if (token === null) {
      setError('保存或切换正在进行中，请稍候。');
      return;
    }
    const snapshotValues: RoleSettingsFormValues = { ...latest.current };
    const targetPreferred = preferredForSavedBrand;

    await executeCloneAndRebind({
      source: 'preferred_switch',
      token,
      expectedRole: role,
      expectedConfig: savedConfig,
      submittedValues: snapshotValues,
      submittedDirty: new Set<Field>(),
      submittedManualFallbackRuntimeId: manualFallbackRef.current,
      idleBusyMessage:
        '当前智能体存在进行中或待处理的工作（或空闲状态未确认），请待空闲后再切换运行时版本。',
      setBusyFlag: setSwitchPreferredBusy,
      beforeStage2Check: () =>
        latest.current.configSelection !== (role.runtimeConfigId ?? '')
          ? '运行配置草稿已修改，请先保存或放弃更改后再切换运行时版本。'
          : null,
      buildSpec: ({ liveSelf, liveConfig }) =>
        buildPreferredSwitchSpec({
          liveSelf,
          liveConfig,
          preferredRuntime: targetPreferred
        })
    });
  };

  const selectedConfig = configs.find((config) => config.runtimeConfigId === configSelection);
  const configChanged = configSelection !== (role.runtimeConfigId ?? '');
  const showOverrideNotice =
    configChanged && modelOverride && configNoticeFor !== configSelection;
  const inspectionModel =
    selectedProviderId.trim() !== '' && selectedModelId.trim() !== ''
      ? { providerId: selectedProviderId.trim(), modelId: selectedModelId.trim() }
      : modelOf({ modelOverride, providerId, modelId, variant });
  const inspectionThinking =
    selectedEffort.trim() !== ''
      ? { variant: selectedEffort.trim() }
      : thinkingOf({ thinkingOverride, thinkingVariant });
  const inspectionKey = [
    selectedRuntimeId || selectedConfig?.runtimeId || '',
    inspectionModel?.providerId ?? '',
    inspectionModel?.modelId ?? '',
    inspectionThinking?.variant ?? ''
  ].join('|');

  const authBadge = nativeAuthBadge(nativeStatus);
  const nativeNeedsLogin =
    selectedAuthSource === 'native_current' &&
    !nativeLoading &&
    (nativeStatus?.auth?.status === 'absent' ||
      nativeStatus?.auth?.status === 'invalid' ||
      nativeStatus?.auth?.status === 'unknown' ||
      nativeStatus?.nativeStore?.status === 'missing');
  const nativeLoginActionAvailable = nativeStatus?.loginAction?.available === true;
  const nativeLoginCommand = nativeStatus?.login?.display;
  const defaultAdvancedOpen =
    runtimes.length === 0 || role.model !== undefined || role.thinking !== undefined;

  const effectiveError = error ?? pendingCreatedConfig?.partialError ?? null;

  return (
    <div className="settings-layout">
      <div className="settings-layout__main">
        {effectiveError ? <ErrorNotice message={effectiveError} /> : null}
        {pendingCreatedConfig !== null ? (
          <div className="config-notice config-notice--attention" role="status">
            <AlertTriangle size={15} aria-hidden="true" />
            <span>
              {pendingCreatedConfig.invalidatedReason != null
                ? `待绑定运行配置「${pendingCreatedConfig.configName}」已失效，已阻止自动绑定或静默重建。`
                : `已创建待绑定运行配置「${pendingCreatedConfig.configName}」；核对或重新读取当前修订后再次点击${pendingCreatedConfig.source === 'preferred_switch' ? '「切换至首选版本」或「保存角色设置」' : '「保存角色设置」'}，将直接复用此配置完成绑定，不会重复创建。`}
            </span>
            {pendingCreatedConfig.invalidatedReason != null ? (
              <button
                type="button"
                className="quiet-button"
                disabled={busy}
                onClick={confirmRecreateFromInvalidatedReceipt}
              >
                确认以当前设置重新创建新配置
              </button>
            ) : (
              <button
                type="button"
                className="quiet-button"
                disabled={busy}
                onClick={discardPendingReceipt}
              >
                放弃此回执
              </button>
            )}
            <button
              type="button"
              className="quiet-button"
              disabled={busy}
              onClick={() => void reload()}
            >
              重新读取当前修订
            </button>
          </div>
        ) : null}
        {notice ? (
          <p className="config-success" role="status">
            {notice}
          </p>
        ) : null}

        <SettingsCard title="基本身份" description="智能体名称与简介仅影响当前智能体。">
          <SettingsRow label="名称" hint="最多 200 字符">
            <input
              aria-label="名称"
              value={name}
              autoComplete="off"
              maxLength={200}
              onChange={(event) => {
                bumpObjectEditVersion(key);
                setName(event.target.value);
                const nextDirty = new Set(dirty).add('name');
                setDirty(nextDirty);
                saveDraft(nextDirty, { ...form, name: event.target.value });
              }}
            />
          </SettingsRow>
          <SettingsRow label="说明" hint="最多 4,000 字符">
            <textarea
              aria-label="说明"
              value={description}
              autoComplete="off"
              maxLength={4000}
              rows={2}
              onChange={(event) => {
                bumpObjectEditVersion(key);
                setDescription(event.target.value);
                const nextDirty = new Set(dirty).add('description');
                setDirty(nextDirty);
                saveDraft(nextDirty, { ...form, description: event.target.value });
              }}
            />
          </SettingsRow>
        </SettingsCard>

        {/* Unified Runtime, Model, Thinking & Auth Card */}
        <SettingsCard
          title="运行时与模型"
          description="自由切换本机 Runtime、模型与思考强度。保存更改会为当前智能体生成独立运行配置并安全切换，不影响其它智能体。"
          actions={
            selectedRuntimeId !== '' ? (
              <button
                type="button"
                className="quiet-button"
                disabled={nativeLoading || busy}
                onClick={() =>
                  void loadNativeCatalog(selectedRuntimeId, {
                    providerHint: selectedProviderId || undefined,
                    autoSelectDefault: false,
                    refresh: true
                  })
                }
              >
                <RefreshCw size={13} aria-hidden="true" />
                刷新模型目录
              </button>
            ) : undefined
          }
        >
          <div className="settings-runtime-stack">
            {savedRuntime && preferredForSavedBrand && savedConfig && !savedConfig.archived ? (
              <div className="config-notice" role="status">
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

            {hasPrimaryRuntimeModelDirty &&
            (idleStatus === 'busy' || idleStatus === 'unconfirmed') ? (
              <div className="config-notice config-notice--attention" role="status">
                <AlertTriangle size={15} aria-hidden="true" />
                <span>
                  当前智能体存在进行中或待处理的工作（或空闲状态未确认），请待空闲后再保存运行与模型变更。
                </span>
                <button
                  type="button"
                  className="quiet-button"
                  onClick={() => void recheckIdle()}
                  disabled={busy}
                >
                  重新核验空闲状态
                </button>
              </div>
            ) : null}

            {sharedByOtherRoles.length > 0 && hasPrimaryRuntimeModelDirty ? (
              <div className="config-notice" role="status">
                <span>
                  当前运行配置与 {sharedByOtherRoles.length} 个其它智能体共享；保存时将自动为本智能体创建独立配置，不会影响其它智能体。
                </span>
              </div>
            ) : null}

            {brandGroups.length > 0 ? (
              <div className="settings-subblock">
                <span className="settings-subblock__label">Runtime</span>
                <RuntimeBrandPicker
                  brandGroups={brandGroups}
                  selectedKey={selectedChoiceKey}
                  disabled={busy}
                  ariaLabel="切换智能体 Runtime"
                  onSelectOption={(option) => {
                    if (option.runtimeId) {
                      handleSelectRuntimeBrand(option.runtimeId, option.kind);
                    }
                  }}
                />
              </div>
            ) : (
              <p className="config-muted-block" role="status">
                暂无已登记的本机 Runtime；可在“运行时”目录登记，或在下方“高级选项”选择运行配置。
              </p>
            )}

            {selectedRuntimeId !== '' ? (
              <>
                <div className="settings-subblock">
                  <div className="settings-subblock__head">
                    <span className="settings-subblock__label">模型</span>
                    {(nativeError !== null || (!nativeLoading && (nativeStatus?.models.length ?? 0) === 0)) ? (
                      <button
                        type="button"
                        className="config-link"
                        onClick={() => setManualFallbackOpen((open) => !open)}
                      >
                        {manualFallbackOpen ? '收起手动填写' : '手动填写模型 / 思考'}
                      </button>
                    ) : null}
                  </div>
                  <SearchableModelPicker
                    models={nativeStatus?.models ?? []}
                    providerId={selectedProviderId}
                    modelId={selectedModelId}
                    disabled={busy}
                    loading={nativeLoading}
                    error={nativeError}
                    onRetry={() =>
                      void loadNativeCatalog(selectedRuntimeId, {
                        providerHint: selectedProviderId || undefined,
                        autoSelectDefault: false,
                        refresh: true
                      })
                    }
                    onSelectProvider={handleSelectPrimaryProvider}
                    onSelectModel={handleSelectPrimaryModel}
                    emptyMessage="当前 Runtime 未返回可用模型目录，可展开手动填写兜底。"
                  />

                  {manualFallbackOpen ? (
                    <div className="config-form config-form--grid" style={{ marginTop: 10 }}>
                      <label className="field">
                        <span>手动 Provider</span>
                        <input
                          aria-label="手动 Provider"
                          value={selectedProviderId}
                          autoComplete="off"
                          disabled={busy}
                          spellCheck={false}
                          onChange={(event) => {
                            bumpObjectEditVersion(key);
                            setSelectedProviderId(event.target.value);
                            setManualFallbackDirtyForRuntimeId(selectedRuntimeId);
                            const nextDirty = new Set(dirty).add('primaryModel');
                            setDirty(nextDirty);
                            saveDraft(
                              nextDirty,
                              { ...form, selectedProviderId: event.target.value },
                              { manualFallbackDirtyForRuntimeId: selectedRuntimeId }
                            );
                          }}
                        />
                      </label>
                      <label className="field">
                        <span>手动 Model</span>
                        <input
                          aria-label="手动 Model"
                          value={selectedModelId}
                          autoComplete="off"
                          disabled={busy}
                          spellCheck={false}
                          onChange={(event) => {
                            bumpObjectEditVersion(key);
                            setSelectedModelId(event.target.value);
                            setManualFallbackDirtyForRuntimeId(selectedRuntimeId);
                            const nextDirty = new Set(dirty).add('primaryModel');
                            setDirty(nextDirty);
                            saveDraft(
                              nextDirty,
                              { ...form, selectedModelId: event.target.value },
                              { manualFallbackDirtyForRuntimeId: selectedRuntimeId }
                            );
                          }}
                        />
                      </label>
                      <label className="field">
                        <span>手动思考档位（可选）</span>
                        <input
                          aria-label="手动思考档位"
                          value={selectedEffort}
                          autoComplete="off"
                          disabled={busy}
                          spellCheck={false}
                          onChange={(event) => {
                            bumpObjectEditVersion(key);
                            setSelectedEffort(event.target.value);
                            const nextDirty = new Set(dirty).add('primaryThinking');
                            setDirty(nextDirty);
                            const markFallback =
                              !dirty.has('runtime') && !dirty.has('primaryModel')
                                ? selectedRuntimeId
                                : manualFallbackDirtyForRuntimeId;
                            if (markFallback !== manualFallbackDirtyForRuntimeId) {
                              setManualFallbackDirtyForRuntimeId(markFallback);
                            }
                            saveDraft(
                              nextDirty,
                              { ...form, selectedEffort: event.target.value },
                              { manualFallbackDirtyForRuntimeId: markFallback }
                            );
                          }}
                        />
                      </label>
                    </div>
                  ) : null}
                </div>

                {selectedModelEfforts.length > 0 && !nativeLoading ? (
                  <div className="settings-subblock">
                    <div className="settings-subblock__head">
                      <span className="settings-subblock__label">思考强度</span>
                      {selectedModelEntry?.defaultEffort ? (
                        <small className="config-muted">
                          模型默认：{formatEffortLabel(selectedModelEntry.defaultEffort)}
                        </small>
                      ) : null}
                    </div>
                    <ThinkingEffortPills
                      efforts={selectedModelEfforts}
                      value={selectedEffort}
                      {...(selectedModelEntry?.defaultEffort === undefined
                        ? {}
                        : { defaultEffort: selectedModelEntry.defaultEffort })}
                      disabled={busy}
                      onChange={handleSelectPrimaryEffort}
                    />
                  </div>
                ) : null}

                {/* Auth Mode & Credentials */}
                <div className="settings-subblock">
                  <span className="settings-subblock__label">认证方式</span>
                  <div className="settings-auth-row">
                    <div className="segmented" role="radiogroup" aria-label="认证方式">
                      <button
                        type="button"
                        role="radio"
                        aria-checked={selectedAuthSource === 'native_current'}
                        disabled={busy}
                        onClick={() => {
                          bumpObjectEditVersion(key);
                          setSelectedAuthSource('native_current');
                          setSelectedCredentialId('');
                          const nextDirty = new Set(dirty).add('auth');
                          setDirty(nextDirty);
                          saveDraft(nextDirty, {
                            ...form,
                            selectedAuthSource: 'native_current',
                            selectedCredentialId: ''
                          });
                        }}
                      >
                        沿用 CLI 本机登录
                      </button>
                      {!nativeOnlyTarget ? (
                        <button
                          type="button"
                          role="radio"
                          aria-checked={selectedAuthSource === 'workbench_credential'}
                          disabled={busy}
                          onClick={() => {
                            bumpObjectEditVersion(key);
                            setSelectedAuthSource('workbench_credential');
                            const nextDirty = new Set(dirty).add('auth');
                            setDirty(nextDirty);
                            saveDraft(nextDirty, {
                              ...form,
                              selectedAuthSource: 'workbench_credential'
                            });
                          }}
                        >
                          使用工作台 API Key
                        </button>
                      ) : null}
                    </div>
                    {selectedAuthSource === 'native_current' ? (
                      <StatusBadge tone={authBadge.tone}>{authBadge.label}</StatusBadge>
                    ) : selectedAuthSource === 'legacy' ? (
                      <StatusBadge tone="neutral">
                        沿用旧版凭据配置（{savedConfig?.credentialIds.length ?? 0} 个凭据）
                      </StatusBadge>
                    ) : null}
                  </div>

                  {nativeNeedsLogin ? (
                    <div
                      className="settings-login-inline"
                      role="group"
                      aria-label="本机账号登录"
                    >
                      <div className="settings-login-inline__copy">
                        <strong>本机账号需要处理</strong>
                        <span>
                          可在此打开官方登录或复制终端命令；打开登录向导不等于登录成功，完成后请重新检查。
                        </span>
                      </div>
                      <div className="settings-login-inline__actions">
                        {nativeLoginActionAvailable ? (
                          <button
                            type="button"
                            className="quiet-button"
                            disabled={busy || loginBusy || nativeLoading}
                            onClick={() => void openNativeLogin()}
                          >
                            {loginBusy ? '正在打开…' : '打开官方登录'}
                          </button>
                        ) : null}
                        {nativeLoginCommand !== undefined ? (
                          <button
                            type="button"
                            className="quiet-button"
                            disabled={busy}
                            onClick={() => void copyNativeLogin()}
                          >
                            复制登录命令
                          </button>
                        ) : null}
                        <button
                          type="button"
                          className="quiet-button"
                          disabled={busy || nativeLoading}
                          onClick={recheckNativeLogin}
                        >
                          已登录，重新检查
                        </button>
                      </div>
                      {nativeLoginCommand !== undefined ? (
                        <code className="settings-login-inline__command">
                          {nativeLoginCommand}
                        </code>
                      ) : null}
                      {nativeStatus?.login?.hint !== undefined ? (
                        <span className="settings-login-inline__hint">
                          {nativeStatus.login.hint}
                        </span>
                      ) : null}
                      {loginNotice !== null ? (
                        <span className="settings-login-inline__notice">{loginNotice}</span>
                      ) : null}
                      {loginError !== null ? (
                        <span className="settings-login-inline__error" role="alert">
                          {loginError}
                        </span>
                      ) : null}
                    </div>
                  ) : null}

                  {selectedAuthSource === 'workbench_credential' && !nativeOnlyTarget ? (
                    <div className="settings-credential-panel">
                      {credentialsLoading ? (
                        <p className="config-notice" role="status">
                          正在加载凭据元数据；完成前禁止保存凭据变更。
                        </p>
                      ) : credentialsError ? (
                        <ErrorNotice
                          message={`凭据元数据读取失败（已阻止修改凭据）：${credentialsError}`}
                        />
                      ) : eligiblePrimaryCredentials.length === 0 ? (
                        <div className="config-notice" role="status">
                          <KeyRound size={14} aria-hidden="true" />
                          <span>
                            {primaryCredentialSummary.hiddenCount > 0 && selectedProviderId !== ''
                              ? `当前没有适用于 ${selectedProviderId} 的工作台 API Key（已隐藏 ${primaryCredentialSummary.hiddenCount} 个其它供应商密钥）。`
                              : '还没有可用的工作台 API Key。'}
                          </span>
                          {onOpenConnections ? (
                            <button
                              type="button"
                              className="quiet-button"
                              onClick={onOpenConnections}
                            >
                              管理连接与凭据
                            </button>
                          ) : null}
                        </div>
                      ) : (
                        <>
                          <div className="field">
                            <span>工作台 API Key</span>
                            <StudioSelect
                              ariaLabel="工作台 API Key"
                              placeholder="选择凭据"
                              value={selectedCredentialId}
                              disabled={busy}
                              searchable
                              options={eligiblePrimaryCredentials.map((credential) => ({
                                value: credential.credentialId,
                                label: `${credential.alias} · v${credential.version}`,
                                description: credential.providerId ?? '未限定供应商'
                              }))}
                              onChange={(credentialId) => {
                                bumpObjectEditVersion(key);
                                setSelectedCredentialId(credentialId);
                                const nextDirty = new Set(dirty).add('auth');
                                setDirty(nextDirty);
                                saveDraft(nextDirty, {
                                  ...form,
                                  selectedCredentialId: credentialId
                                });
                              }}
                            />
                          </div>
                          {primaryCredentialSummary.hiddenCount > 0 && selectedProviderId !== '' ? (
                            <p className="config-footnote">
                              已按 {selectedProviderId} 过滤，共隐藏{' '}
                              {primaryCredentialSummary.hiddenCount} 个其它供应商密钥。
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
                        </>
                      )}
                    </div>
                  ) : null}
                </div>
              </>
            ) : null}
          </div>
        </SettingsCard>

        {/* Advanced Collapsible Section: Shared RuntimeConfig, Manual Overrides, Model Inspection */}
        <details className="settings-advanced" open={defaultAdvancedOpen || undefined}>
          <summary className="settings-advanced__summary">
            <ChevronRight size={14} className="settings-advanced__chevron" aria-hidden="true" />
            <span>高级选项：复用共享运行配置、手动覆写与模型检查</span>
          </summary>
          <div className="settings-advanced__body">
            <SettingsCard
              title="共享运行配置与覆写"
              description="可直接切换绑定的共享运行配置，或管理角色级模型/思考覆写。"
            >
              <SettingsRow label="运行配置" hint="切换不会自动改写模型或思考覆盖">
                <StudioSelect
                  ariaLabel="角色运行配置"
                  placeholder="不关联（缺少运行配置）"
                  value={configSelection}
                  searchable
                  options={[
                    { value: '', label: '不关联（缺少运行配置）' },
                    ...configs.map((config) => ({
                      value: config.runtimeConfigId,
                      label: config.name || config.runtimeConfigId,
                      description: config.archived ? '已归档' : undefined,
                      badge: config.archived ? '已归档' : undefined
                    }))
                  ]}
                  onChange={(runtimeConfigId) => changeConfig(runtimeConfigId)}
                />
              </SettingsRow>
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
                      saveDraft(nextDirty, { ...form, modelOverride: false, configSelection });
                      setConfigNoticeFor(configSelection);
                    }}
                  >
                    清除覆盖
                  </button>
                </div>
              ) : null}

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
                      saveDraft(nextDirty, { ...form, modelOverride: event.target.checked });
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
                      autoComplete="off"
                      onChange={(event) => {
                        bumpObjectEditVersion(key);
                        setProviderId(event.target.value);
                        const nextDirty = new Set(dirty).add('model');
                        setDirty(nextDirty);
                        saveDraft(nextDirty, { ...form, providerId: event.target.value });
                      }}
                      placeholder="例如 opencode-go"
                      spellCheck={false}
                    />
                  </label>
                  <label className="field">
                    <span>Model</span>
                    <input
                      value={modelId}
                      autoComplete="off"
                      onChange={(event) => {
                        bumpObjectEditVersion(key);
                        setModelId(event.target.value);
                        const nextDirty = new Set(dirty).add('model');
                        setDirty(nextDirty);
                        saveDraft(nextDirty, { ...form, modelId: event.target.value });
                      }}
                      placeholder="例如 deepseek-v4.1-flash"
                      spellCheck={false}
                    />
                  </label>
                  <label className="field">
                    <span>Variant（可选）</span>
                    <input
                      value={variant}
                      autoComplete="off"
                      onChange={(event) => {
                        bumpObjectEditVersion(key);
                        setVariant(event.target.value);
                        const nextDirty = new Set(dirty).add('model');
                        setDirty(nextDirty);
                        saveDraft(nextDirty, { ...form, variant: event.target.value });
                      }}
                      placeholder="例如 max"
                      spellCheck={false}
                    />
                  </label>
                </div>
              ) : null}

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
                      saveDraft(nextDirty, { ...form, thinkingOverride: event.target.checked });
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
                      autoComplete="off"
                      onChange={(event) => {
                        bumpObjectEditVersion(key);
                        setThinkingVariant(event.target.value);
                        const nextDirty = new Set(dirty).add('thinking');
                        setDirty(nextDirty);
                        saveDraft(nextDirty, { ...form, thinkingVariant: event.target.value });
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
              runtimeId={selectedRuntimeId || selectedConfig?.runtimeId}
              scopeId={role.roleId}
              credentials={credentials}
              initialModel={inspectionModel}
              initialThinking={inspectionThinking?.variant}
            />
          </div>
        </details>

        {!primarySelectionValidation.valid &&
        primarySelectionValidation.reason ? (
          <p className="config-notice config-notice--attention" role="status">
            <AlertTriangle size={15} aria-hidden="true" />
            <span>{primarySelectionValidation.reason}</span>
          </p>
        ) : null}

        <div className="config-actions config-actions--sticky">
          <span className="config-dirty-note" role="status">
            {dirty.size === 0
              ? pendingCreatedConfig !== null
                ? '存在待绑定运行配置，可重试完成绑定'
                : '没有未保存修改'
              : `未保存字段：${dirtyList.map(fieldLabel).join('、')}`}
          </span>
          <button
            type="button"
            className="quiet-button"
            onClick={resetToSaved}
            disabled={busy || (dirty.size === 0 && pendingCreatedConfig === null)}
          >
            放弃未保存修改
          </button>
          <button
            type="button"
            className="primary-button"
            onClick={() => void save()}
            disabled={
              busy ||
              (dirty.size === 0 && pendingCreatedConfig === null) ||
              role.archived ||
              pendingCreatedConfig?.invalidatedReason != null ||
              !primarySelectionValidation.valid
            }
          >
            {busy ? '正在保存…' : '保存角色设置'}
          </button>
        </div>
      </div>

      <aside className="settings-layout__aside" aria-label="有效设置">
        <h2 className="config-section__title">有效设置</h2>
        <p className="config-section__hint">来自已保存修订的公开 resolve；未保存更改在点击保存后生效。</p>
        {resolveLoading ? (
          <p role="status">正在读取有效设置…</p>
        ) : resolveError ? (
          <ErrorNotice
            message={`有效设置未核验：${resolveError}`}
            onRetry={() => void resolve(role.revision)}
          />
        ) : resolution ? (
          <dl className="config-facts">
            <div>
              <dt>模型</dt>
              <dd className="config-mono">{modelLabel(resolution.settings.model)}</dd>
            </div>
            <div>
              <dt>模型来源</dt>
              <dd>{sourceLabel(resolution.fieldSources.model)}</dd>
            </div>
            <div>
              <dt>思考</dt>
              <dd>
                {resolution.settings.thinking?.variant
                  ? formatEffortLabel(resolution.settings.thinking.variant)
                  : '默认'}
              </dd>
            </div>
            <div>
              <dt>思考来源</dt>
              <dd>{sourceLabel(resolution.fieldSources.thinking)}</dd>
            </div>
            <div>
              <dt>认证来源</dt>
              <dd>
                {resolution.settings.authSource === 'native_current'
                  ? 'CLI 本机当前账号'
                  : resolution.settings.authSource === 'workbench_credential'
                    ? '工作台 API Key'
                    : '旧版配置（未声明）'}
              </dd>
            </div>
            <div>
              <dt>状态</dt>
              <dd>
                <StatusBadge tone={resolution.runnable ? 'complete' : 'attention'}>
                  {resolution.runnable ? '已就绪' : '待补配置'}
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
      </aside>
    </div>
  );
}

function fieldLabel(field: Field): string {
  const labels: Record<Field, string> = {
    name: '名称',
    description: '说明',
    runtime: 'Runtime',
    primaryModel: '模型',
    primaryThinking: '思考强度',
    auth: '认证方式',
    runtimeConfigId: '运行配置',
    model: '模型覆盖',
    thinking: '思考覆盖'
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
