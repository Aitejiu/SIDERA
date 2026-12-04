import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
  readonly configId: string;
  readonly configName: string;
  readonly intent: string;
}

interface RoleSettingsDraft {
  readonly name: string;
  readonly description: string;
  readonly selectedRuntimeId: string;
  readonly selectedProviderId: string;
  readonly selectedModelId: string;
  readonly selectedEffort: string;
  readonly selectedAuthSource: PrimaryAuthMode;
  readonly selectedCredentialId: string;
  readonly manualFallbackDirtyForRuntimeId?: string | null;
  readonly pendingCreatedConfigId?: string;
  readonly pendingCreatedConfigName?: string;
  readonly pendingIntent?: string;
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
  credentials,
  credentialsLoading = false,
  credentialsError = null,
  onChanged,
  onConfigChanged,
  onOpenConnections
}: RoleSettingsProps) {
  const key = draftKey('role', role.roleId, 'settings');
  const savedConfig = configs.find((config) => config.runtimeConfigId === role.runtimeConfigId);
  const stored = readDraft<RoleSettingsDraft>(key);
  const initial = stored ?? { ...formFromRoleAndConfig(role, savedConfig), dirty: [] };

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
  const [pendingCreatedConfig, setPendingCreatedConfig] =
    useState<PendingCreatedConfigReceipt | null>(() =>
      stored?.pendingCreatedConfigId && stored.pendingIntent
        ? {
            configId: stored.pendingCreatedConfigId,
            configName: stored.pendingCreatedConfigName ?? stored.pendingCreatedConfigId,
            intent: stored.pendingIntent
          }
        : null
    );

  const [configSelection, setConfigSelection] = useState(initial.configSelection);
  const [modelOverride, setModelOverride] = useState(initial.modelOverride);
  const [providerId, setProviderId] = useState(initial.providerId);
  const [modelId, setModelId] = useState(initial.modelId);
  const [variant, setVariant] = useState(initial.variant);
  const [thinkingOverride, setThinkingOverride] = useState(initial.thinkingOverride);
  const [thinkingVariant, setThinkingVariant] = useState(initial.thinkingVariant);
  const [dirty, setDirty] = useState<ReadonlySet<Field>>(new Set(initial.dirty));

  const [nativeStatus, setNativeStatus] = useState<RuntimeNativeStatus | null>(null);
  const [nativeLoading, setNativeLoading] = useState(false);
  const [nativeError, setNativeError] = useState<string | null>(null);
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

  const form = {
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
  const dirtyList = Array.from(dirty);

  const saveDraft = (
    nextDirty: ReadonlySet<Field>,
    values = form,
    extras?: {
      readonly manualFallbackDirtyForRuntimeId?: string | null;
      readonly pendingCreatedConfig?: PendingCreatedConfigReceipt | null;
    }
  ) => {
    const list = Array.from(nextDirty);
    const nextFallbackRuntime =
      extras && 'manualFallbackDirtyForRuntimeId' in extras
        ? extras.manualFallbackDirtyForRuntimeId ?? null
        : manualFallbackDirtyForRuntimeId;
    const nextPending =
      extras && 'pendingCreatedConfig' in extras
        ? extras.pendingCreatedConfig ?? null
        : pendingCreatedConfig;
    if (list.length === 0 && nextPending === null) {
      clearDraft(key);
      return;
    }
    writeDraft(key, {
      ...values,
      manualFallbackDirtyForRuntimeId: nextFallbackRuntime,
      ...(nextPending === null
        ? {}
        : {
            pendingCreatedConfigId: nextPending.configId,
            pendingCreatedConfigName: nextPending.configName,
            pendingIntent: nextPending.intent
          }),
      dirty: list
    } satisfies RoleSettingsDraft);
  };

  useEffect(() => {
    if (readDraft<RoleSettingsDraft>(key) !== undefined || dirty.size > 0) return;
    const next = formFromRoleAndConfig(role, savedConfig);
    setName(next.name);
    setDescription(next.description);
    setSelectedRuntimeId(next.selectedRuntimeId);
    setSelectedProviderId(next.selectedProviderId);
    setSelectedModelId(next.selectedModelId);
    setSelectedEffort(next.selectedEffort);
    setSelectedAuthSource(next.selectedAuthSource);
    setSelectedCredentialId(next.selectedCredentialId);
    setConfigSelection(next.configSelection);
    setModelOverride(next.modelOverride);
    setProviderId(next.providerId);
    setModelId(next.modelId);
    setVariant(next.variant);
    setThinkingOverride(next.thinkingOverride);
    setThinkingVariant(next.thinkingVariant);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, role.revision, savedConfig?.runtimeConfigId, savedConfig?.revision]);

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

  const loadNativeCatalog = useCallback(
    async (
      targetRuntimeId: string,
      options?: {
        readonly providerHint?: string;
        readonly autoSelectDefault?: boolean;
        readonly nextKind?: string;
      }
    ) => {
      if (targetRuntimeId === '') {
        setNativeStatus(null);
        setNativeLoading(false);
        setNativeError(null);
        return;
      }
      const seq = ++statusSeqRef.current;
      setNativeLoading(true);
      setNativeError(null);
      try {
        const result = await chatApi.nativeStatus(
          targetRuntimeId,
          options?.providerHint && options.providerHint !== '' ? options.providerHint : undefined
        );
        if (!mountedRef.current || seq !== statusSeqRef.current) return;
        setNativeStatus(result);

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

          setSelectedProviderId(effectiveProvider);
          setSelectedModelId(nextModelId);
          setSelectedEffort(nextEffort);
          setSelectedAuthSource(nextAuthSource);
          setSelectedCredentialId(nextCredId);
          setManualFallbackDirtyForRuntimeId(null);
          setDirty((prev) => {
            const next = new Set(prev);
            next.add('runtime');
            next.add('primaryModel');
            next.add('primaryThinking');
            if (
              latest.current.selectedAuthSource !== 'legacy' &&
              (!supportsCred || nextCredId !== latest.current.selectedCredentialId)
            ) {
              next.add('auth');
            }
            saveDraft(
              next,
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
            return next;
          });
        } else if (
          effectiveProvider === '' &&
          latest.current.selectedModelId === '' &&
          result.models.length > 0
        ) {
          const picked = pickDefaultRuntimeModel(result.models);
          effectiveProvider = picked.providerId;
          setSelectedProviderId(picked.providerId);
          setSelectedModelId(picked.model?.modelId ?? '');
          setSelectedEffort(picked.effort);
        }

        if (
          effectiveProvider !== '' &&
          result.auth?.providerId !== effectiveProvider
        ) {
          const withAuth = await chatApi.nativeStatus(targetRuntimeId, effectiveProvider);
          if (!mountedRef.current || seq !== statusSeqRef.current) return;
          setNativeStatus(withAuth);
        }
      } catch (err) {
        if (!mountedRef.current || seq !== statusSeqRef.current) return;
        setNativeStatus(null);
        setNativeError(err instanceof Error ? err.message : String(err));
      } finally {
        if (mountedRef.current && seq === statusSeqRef.current) {
          setNativeLoading(false);
        }
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [credentials, runtimes]
  );

  // Automatically fetch native models & auth whenever selectedRuntimeId or runtimes change (StrictMode-safe).
  useEffect(() => {
    if (selectedRuntimeId === '' || !runtimes.some((r) => r.runtimeId === selectedRuntimeId)) {
      setNativeStatus(null);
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
  const hasPrimaryAdvancedConflict = hasPrimaryRuntimeModelDirty && hasAdvancedConfigDirty;

  const changeConfig = (next: string) => {
    bumpObjectEditVersion(key);
    setConfigSelection(next);
    setConfigNoticeFor(null);
    const nextDirty = new Set(dirty).add('runtimeConfigId');
    setDirty(nextDirty);
    saveDraft(nextDirty, { ...form, configSelection: next });
  };

  const discardAdvancedChanges = () => {
    bumpObjectEditVersion(key);
    const baseline = formFromRoleAndConfig(role, savedConfig);
    setConfigSelection(baseline.configSelection);
    setModelOverride(baseline.modelOverride);
    setProviderId(baseline.providerId);
    setModelId(baseline.modelId);
    setVariant(baseline.variant);
    setThinkingOverride(baseline.thinkingOverride);
    setThinkingVariant(baseline.thinkingVariant);
    setConfigNoticeFor(null);
    const nextDirty = new Set(dirty);
    for (const field of ADVANCED_FIELDS) nextDirty.delete(field);
    setDirty(nextDirty);
    setError(null);
    saveDraft(nextDirty, {
      ...form,
      configSelection: baseline.configSelection,
      modelOverride: baseline.modelOverride,
      providerId: baseline.providerId,
      modelId: baseline.modelId,
      variant: baseline.variant,
      thinkingOverride: baseline.thinkingOverride,
      thinkingVariant: baseline.thinkingVariant
    });
  };

  const discardPrimaryChanges = () => {
    bumpObjectEditVersion(key);
    const baseline = formFromRoleAndConfig(role, savedConfig);
    pendingAutoSelectRef.current = null;
    setSelectedRuntimeId(baseline.selectedRuntimeId);
    setSelectedProviderId(baseline.selectedProviderId);
    setSelectedModelId(baseline.selectedModelId);
    setSelectedEffort(baseline.selectedEffort);
    setSelectedAuthSource(baseline.selectedAuthSource);
    setSelectedCredentialId(baseline.selectedCredentialId);
    setManualFallbackOpen(false);
    setManualFallbackDirtyForRuntimeId(null);
    setPendingCreatedConfig(null);
    const nextDirty = new Set(dirty);
    for (const field of PRIMARY_FIELDS) nextDirty.delete(field);
    setDirty(nextDirty);
    setError(null);
    saveDraft(
      nextDirty,
      {
        ...form,
        selectedRuntimeId: baseline.selectedRuntimeId,
        selectedProviderId: baseline.selectedProviderId,
        selectedModelId: baseline.selectedModelId,
        selectedEffort: baseline.selectedEffort,
        selectedAuthSource: baseline.selectedAuthSource,
        selectedCredentialId: baseline.selectedCredentialId
      },
      { manualFallbackDirtyForRuntimeId: null, pendingCreatedConfig: null }
    );
  };

  const handleSelectRuntimeBrand = (nextRuntimeId: string, nextKind: string) => {
    if (nextRuntimeId === selectedRuntimeId) return;
    bumpObjectEditVersion(key);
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
    setError(null);
    setNotice(null);
    const nextDirty = new Set(dirty);
    nextDirty.add('runtime');
    nextDirty.add('primaryModel');
    nextDirty.add('primaryThinking');
    setDirty(nextDirty);
    saveDraft(
      nextDirty,
      {
        ...form,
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

    setSelectedProviderId(nextProvider);
    setSelectedModelId(nextModelId);
    setSelectedEffort(nextEffort);
    setSelectedAuthSource(nextAuthSource);
    setSelectedCredentialId(nextCredId);
    setManualFallbackDirtyForRuntimeId(null);
    const nextDirty = new Set(dirty);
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
    const nextEffort = reconcileEffortForModel(selectedEffort, nextModel);
    setSelectedProviderId(nextModel.providerId);
    setSelectedModelId(nextModel.modelId);
    setSelectedEffort(nextEffort);
    setManualFallbackDirtyForRuntimeId(null);
    const nextDirty = new Set(dirty);
    nextDirty.add('primaryModel');
    if (nextEffort !== selectedEffort) {
      nextDirty.add('primaryThinking');
    }
    setDirty(nextDirty);
    saveDraft(
      nextDirty,
      {
        ...form,
        selectedProviderId: nextModel.providerId,
        selectedModelId: nextModel.modelId,
        selectedEffort: nextEffort
      },
      { manualFallbackDirtyForRuntimeId: null }
    );
  };

  const handleSelectPrimaryEffort = (nextEffort: string) => {
    bumpObjectEditVersion(key);
    setSelectedEffort(nextEffort);
    const nextDirty = new Set(dirty).add('primaryThinking');
    setDirty(nextDirty);
    saveDraft(nextDirty, { ...form, selectedEffort: nextEffort });
  };

  const save = async () => {
    if (busy || dirty.size === 0 || role.archived) return;

    // R1-06: Block ambiguous mixed edits across primary Runtime/Model form and advanced overrides.
    if (hasPrimaryAdvancedConflict) {
      setError('主表单（运行时与模型）与高级选项同时存在未保存修改，请先放弃其中一侧修改后再保存。');
      return;
    }

    // Path 1: Primary Runtime / Model / Thinking / Auth mutation
    // R1-01 (Main architectural decision): Always create a dedicated RuntimeConfig and optimistically rebind this role.
    if (hasPrimaryRuntimeModelDirty) {
      if (selectedRuntimeId === '' || activeRuntime === undefined) {
        setError('请先选择一个已登记的 Runtime 安装。');
        return;
      }

      // R1-02: Never save while catalog is loading or with stale/unverified values from a previous runtime.
      if (hasPrimaryCatalogDirty && nativeLoading) {
        setError('正在加载当前 Runtime 的模型目录，请等待加载完成后再保存。');
        return;
      }

      const trimmedProvider = selectedProviderId.trim();
      const trimmedModel = selectedModelId.trim();
      const trimmedEffort = selectedEffort.trim();
      if (trimmedProvider === '' || trimmedModel === '') {
        setError('请选择或填写当前 Runtime 有效的 Provider 与模型。');
        return;
      }

      if (hasPrimaryCatalogDirty) {
        const verifiedCatalogModel =
          nativeStatus !== null && nativeStatus.runtimeId === selectedRuntimeId
            ? nativeStatus.models.find(
                (item) => item.providerId === trimmedProvider && item.modelId === trimmedModel
              )
            : undefined;
        const catalogEffortValid =
          verifiedCatalogModel !== undefined &&
          (trimmedEffort === '' ||
            (verifiedCatalogModel.efforts ?? []).includes(trimmedEffort));
        const catalogUnavailableForTarget =
          nativeError !== null ||
          (nativeStatus !== null &&
            nativeStatus.runtimeId === selectedRuntimeId &&
            nativeStatus.models.length === 0);
        const explicitManualFallbackValid =
          catalogUnavailableForTarget &&
          manualFallbackDirtyForRuntimeId === selectedRuntimeId;
        if (!catalogEffortValid && !explicitManualFallbackValid) {
          setError(
            catalogUnavailableForTarget
              ? '当前 Runtime 模型目录不可用；请展开「手动填写模型 / 思考」并显式填写目标 Provider 与模型后再保存。'
              : '所选模型或思考强度尚未匹配当前 Runtime 的实时目录；请等待目录核对或重新选择。'
          );
          return;
        }
      }

      // R1-03: Fail-closed whenever credentials are involved (including legacy authSource===undefined with credentialIds).
      const involvesCredentials =
        dirty.has('auth') ||
        selectedAuthSource === 'workbench_credential' ||
        selectedAuthSource === 'legacy' ||
        configUsesCredentials(savedConfig);
      if (involvesCredentials && credentialsLoading) {
        setError('凭据元数据仍在加载，已阻止凭据相关保存；请稍候再试。');
        return;
      }
      if (involvesCredentials && credentialsError !== null) {
        setError('凭据元数据读取失败，已阻止凭据相关保存；请先恢复连接目录后再试。');
        return;
      }
      if (
        dirty.has('auth') &&
        selectedAuthSource === 'workbench_credential' &&
        !supportsWorkbenchCredentialMode(activeRuntime.kind, trimmedProvider)
      ) {
        setError('当前 Runtime 或 Provider 不支持工作台 API Key 模式，请改用本机当前账号。');
        return;
      }
      if (
        dirty.has('auth') &&
        selectedAuthSource === 'workbench_credential' &&
        selectedPrimaryCredential === undefined
      ) {
        setError('工作台 API Key 模式需要选择一个适用于当前 Provider 的有效密钥。');
        return;
      }

      const token = beginObjectSave(key);
      if (token === null) {
        setError('保存或切换正在进行中，请稍候。');
        return;
      }
      let settled = false;
      setLocalBusy(true);
      setError(null);
      setNotice(null);
      try {
        // Stage 1: Frontend best-effort UX idle check before writing
        const liveIdle = await checkRoleIdleLive(role.roleId);
        if (mountedRef.current) setIdleStatus(liveIdle);
        if (liveIdle !== 'idle') {
          if (mountedRef.current) {
            setError(
              '当前智能体存在进行中或待处理的工作（或空闲状态未确认），请待空闲后再保存运行与模型变更。'
            );
          }
          return;
        }

        // Stage 2: Fresh role binding/revision & config revision read immediately before writing
        const [liveRoles, liveConfig] = await Promise.all([
          chatApi.listRoles(true).catch(() => null),
          role.runtimeConfigId !== undefined
            ? chatApi.getRuntimeConfig(role.runtimeConfigId).catch(() => null)
            : Promise.resolve(null)
        ]);

        if (liveRoles === null) {
          if (mountedRef.current) {
            setError('无法确认当前智能体与运行配置的最新绑定状态，已阻止写入；请稍后重试。');
          }
          return;
        }
        const liveSelf = liveRoles.find((candidate) => candidate.roleId === role.roleId);
        if (
          liveSelf === undefined ||
          liveSelf.archived ||
          liveSelf.runtimeConfigId !== role.runtimeConfigId ||
          liveSelf.revision !== role.revision
        ) {
          if (liveSelf !== undefined) onChanged(liveSelf);
          if (mountedRef.current) {
            setError('当前智能体绑定或修订已变更，已刷新最新状态并保留你的未保存草稿，请核对后再试。');
          }
          return;
        }
        if (role.runtimeConfigId !== undefined && liveConfig === null) {
          if (mountedRef.current) {
            setError('无法读取当前运行配置的最新修订，已阻止写入；请稍后重试。');
          }
          return;
        }
        // R1-03: Check full liveConfig.revision drift (not just runtimeId!) so concurrent auth/credential/model updates block & preserve draft.
        if (
          liveConfig !== null &&
          savedConfig !== undefined &&
          (liveConfig.revision !== savedConfig.revision ||
            liveConfig.runtimeId !== savedConfig.runtimeId)
        ) {
          onConfigChanged?.(liveConfig);
          if (mountedRef.current) {
            setError('当前运行配置已被其它操作更新（修订已变更），已刷新最新状态并保留你的未保存草稿，请核对后再保存。');
          }
          return;
        }

        // Re-check credentials fail-closed against fresh liveConfig
        if (configUsesCredentials(liveConfig) && (credentialsLoading || credentialsError !== null)) {
          if (mountedRef.current) {
            setError('凭据元数据未就绪或读取失败，已阻止涉及凭据的配置保存；请先恢复连接目录后再试。');
          }
          return;
        }

        // Resolve authSource & credentialIds preserving legacy semantics when auth was not edited (R1-03).
        let resolvedAuthSource: 'native_current' | 'workbench_credential' | undefined;
        let resolvedCredentialIds: readonly string[] = [];
        const targetSupportsCred = supportsWorkbenchCredentialMode(
          activeRuntime.kind,
          trimmedProvider
        );

        if (dirty.has('auth')) {
          if (selectedAuthSource === 'workbench_credential') {
            if (!targetSupportsCred) {
              if (mountedRef.current) {
                setError('当前 Runtime 或 Provider 不支持工作台 API Key 模式，请改用本机当前账号。');
              }
              return;
            }
            if (selectedPrimaryCredential === undefined) {
              if (mountedRef.current) {
                setError('工作台 API Key 模式需要选择一个适用于当前 Provider 的有效密钥。');
              }
              return;
            }
            resolvedAuthSource = 'workbench_credential';
            resolvedCredentialIds = [selectedPrimaryCredential.credentialId];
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
            liveConfig.runtimeId === selectedRuntimeId &&
            (liveConfig.model?.providerId ?? '') === trimmedProvider;
          if (!sameRuntimeAndProvider && !targetSupportsCred) {
            if (mountedRef.current) {
              setError('目标 Runtime 或 Provider 不支持原凭据模式，请在「认证方式」显式选择新的认证方式后再保存。');
            }
            return;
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
            if (mountedRef.current) {
              setError(
                `原有凭据与目标 Provider（${trimmedProvider}）不兼容；请在「认证方式」显式重新选择凭据或切换为本机登录。`
              );
            }
            return;
          }
          resolvedAuthSource = liveConfig.authSource; // Preserves undefined for legacy configs!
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
        if (dirty.has('name')) identityPatch.name = name;
        if (dirty.has('description')) identityPatch.description = description;
        if (liveSelf.model !== undefined) identityPatch.model = null;
        if (liveSelf.thinking !== undefined) identityPatch.thinking = null;

        // Canonical intent for R1-05 partial-success config reuse across 409 / retries.
        const submittedIntent = JSON.stringify({
          runtimeId: selectedRuntimeId,
          providerId: trimmedProvider,
          modelId: trimmedModel,
          effort: trimmedEffort,
          authSource: resolvedAuthSource ?? null,
          credentialIds: resolvedCredentialIds
        });

        const reusableReceipt =
          pendingCreatedConfig !== null && pendingCreatedConfig.intent === submittedIntent
            ? pendingCreatedConfig
            : null;

        let targetConfigId: string;
        let targetConfigName: string;
        let createdConfigObj: RuntimeConfigSummary | undefined;

        if (reusableReceipt !== null) {
          targetConfigId = reusableReceipt.configId;
          targetConfigName = reusableReceipt.configName;
        } else {
          // Step 1: Always create a dedicated isolated RuntimeConfig (R1-01)
          const clonedName = `${(dirty.has('name') ? name : liveSelf.name).trim() || '智能体'} · ${runtimeDisplayName(activeRuntime.kind, activeRuntime.brand)}`.slice(
            0,
            200
          );
          const created = await chatApi.createRuntimeConfig({
            name: clonedName,
            description: (dirty.has('description') ? description : liveSelf.description).trim(),
            runtimeId: selectedRuntimeId,
            model: nextModel,
            ...(nextThinking === null ? {} : { thinking: nextThinking }),
            ...(resolvedAuthSource === undefined ? {} : { authSource: resolvedAuthSource }),
            ...(resolvedCredentialIds.length > 0
              ? { credentialIds: [...resolvedCredentialIds] }
              : {})
          });
          createdConfigObj = created;
          targetConfigId = created.runtimeConfigId;
          targetConfigName = created.name || created.runtimeConfigId;

          const receipt: PendingCreatedConfigReceipt = {
            configId: targetConfigId,
            configName: targetConfigName,
            intent: submittedIntent
          };
          // Persist partial-success receipt immediately in draft before Step 2 (R1-05)
          saveDraft(dirty, latest.current, { pendingCreatedConfig: receipt });
          if (mountedRef.current) setPendingCreatedConfig(receipt);
          onConfigChanged?.(created);
        }

        // Step 2 (R1-05): Proceed unconditionally even if component unmounted (e.g. switched tabs)!
        let finalRole: RoleSummary;
        try {
          finalRole = await chatApi.updateRole(liveSelf.roleId, liveSelf.revision, {
            ...identityPatch,
            runtimeConfigId: targetConfigId
          } as never);
        } catch (roleUpdateError) {
          const errMsg =
            roleUpdateError instanceof Error ? roleUpdateError.message : String(roleUpdateError);
          const partialMsg = `已创建独立运行配置「${targetConfigName}」，但更新智能体绑定失败（${errMsg}）。请点击「重新读取当前修订」核对后再次保存，届时将直接复用该已建配置完成绑定，不会重复创建。`;
          if (mountedRef.current) {
            setError(partialMsg);
          }
          return;
        }

        onChanged(finalRole);
        const settlement = completeObjectSave(token);
        settled = true;
        const successMessage = `已为本智能体创建独立运行配置并保存切换（${runtimeDisplayName(activeRuntime.kind, activeRuntime.brand)} · ${nextModel.providerId} / ${nextModel.modelId}${nextThinking ? ` · 思考：${formatEffortLabel(nextThinking.variant)}` : ''}）。`;

        const syncedConfig =
          createdConfigObj ??
          configs.find((item) => item.runtimeConfigId === targetConfigId);

        if (!settlement.editedSince) {
          clearDraft(key);
          if (mountedRef.current) {
            const synced = formFromRoleAndConfig(finalRole, syncedConfig);
            setName(synced.name);
            setDescription(synced.description);
            setSelectedRuntimeId(synced.selectedRuntimeId);
            setSelectedProviderId(synced.selectedProviderId);
            setSelectedModelId(synced.selectedModelId);
            setSelectedEffort(synced.selectedEffort);
            setSelectedAuthSource(synced.selectedAuthSource);
            setSelectedCredentialId(synced.selectedCredentialId);
            setManualFallbackDirtyForRuntimeId(null);
            setPendingCreatedConfig(null);
            setConfigSelection(synced.configSelection);
            setModelOverride(synced.modelOverride);
            setProviderId(synced.providerId);
            setModelId(synced.modelId);
            setVariant(synced.variant);
            setThinkingOverride(synced.thinkingOverride);
            setThinkingVariant(synced.thinkingVariant);
            setDirty(new Set());
            setNotice(successMessage);
          }
        } else {
          // Clear consumed pending receipt while preserving post-submit edits
          saveDraft(dirty, latest.current, { pendingCreatedConfig: null });
          if (mountedRef.current) {
            setPendingCreatedConfig(null);
            setNotice(`${successMessage} 你之后的编辑仍保留，未提交。`);
          }
        }
        if (mountedRef.current) {
          void resolve(finalRole.revision);
        }
      } catch (saveError) {
        if (!settled) completeObjectSave(token);
        if (mountedRef.current) {
          setError(saveError instanceof Error ? saveError.message : String(saveError));
        }
      } finally {
        if (!settled) completeObjectSave(token);
        if (mountedRef.current) setLocalBusy(false);
      }
      return;
    }

    // Path 2: Role-only edits (identity and/or advanced shared-config/override fields)
    const model = modelOverride ? modelOf(form) : null;
    const thinking = thinkingOverride ? thinkingOf(form) : null;
    if (dirty.has('model') && modelOverride && model === undefined) {
      setError('模型覆盖需要同时填写 providerId 与 modelId；或取消覆盖让角色跟随运行配置。');
      return;
    }
    if (dirty.has('thinking') && thinkingOverride && thinking === undefined) {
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
      const nextConfig = configs.find((c) => c.runtimeConfigId === next.runtimeConfigId);
      if (!settlement.editedSince) {
        const synced = formFromRoleAndConfig(next, nextConfig);
        setName(synced.name);
        setDescription(synced.description);
        setSelectedRuntimeId(synced.selectedRuntimeId);
        setSelectedProviderId(synced.selectedProviderId);
        setSelectedModelId(synced.selectedModelId);
        setSelectedEffort(synced.selectedEffort);
        setSelectedAuthSource(synced.selectedAuthSource);
        setSelectedCredentialId(synced.selectedCredentialId);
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
        const current = formFromRoleAndConfig(next, nextConfig);
        const now = latest.current;
        const nextDirty = new Set<Field>();
        if (now.name !== current.name) nextDirty.add('name');
        if (now.description !== current.description) nextDirty.add('description');
        if (now.configSelection !== current.configSelection) nextDirty.add('runtimeConfigId');
        const currentModel = modelOf(current);
        const draftModel = modelOf(now);
        if (
          (currentModel === undefined) !== (draftModel === undefined) ||
          (currentModel &&
            draftModel &&
            (currentModel.providerId !== draftModel.providerId ||
              currentModel.modelId !== draftModel.modelId ||
              currentModel.variant !== draftModel.variant))
        ) {
          nextDirty.add('model');
        }
        if (
          current.thinkingOverride !== now.thinkingOverride ||
          current.thinkingVariant !== now.thinkingVariant
        ) {
          nextDirty.add('thinking');
        }
        setDirty(nextDirty);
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
      if (
        liveConfig.revision !== savedConfig.revision ||
        liveConfig.runtimeId !== savedConfig.runtimeId
      ) {
        onConfigChanged?.(liveConfig);
        if (mountedRef.current) {
          setError('当前运行配置已被其它操作更新，已刷新最新状态，请核对后再试。');
        }
        return;
      }

      // R1-01: Always clone a dedicated RuntimeConfig & optimistically rebind this role (never in-place PATCH existing RuntimeConfig).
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
      onConfigChanged?.(created);
      // R1-05: Never abort Step 2 on unmount; complete role rebind and settle save token cleanly.
      try {
        const updatedRole = await chatApi.updateRole(liveSelf.roleId, liveSelf.revision, {
          runtimeConfigId: created.runtimeConfigId
        });
        onChanged(updatedRole);
        const settlement = completeObjectSave(token);
        settled = true;
        if (mountedRef.current) {
          if (!settlement.editedSince) {
            setConfigSelection(created.runtimeConfigId);
            setSelectedRuntimeId(created.runtimeId ?? '');
          }
          setNotice(
            `已为本智能体创建独立运行配置并切换至本机首选版本 ${formatRuntimeVersion(preferredForSavedBrand.version)}（${classifyInstallationOrigin(preferredForSavedBrand.executablePath).label}）；其它智能体不受影响。`
          );
          void resolve(updatedRole.revision);
        }
      } catch (roleUpdateError) {
        if (mountedRef.current) {
          setError(
            `已创建独立运行配置「${created.name}」，但更新本智能体绑定失败：${roleUpdateError instanceof Error ? roleUpdateError.message : String(roleUpdateError)}（原配置未被修改）。`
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
  const defaultAdvancedOpen =
    runtimes.length === 0 || role.model !== undefined || role.thinking !== undefined;

  return (
    <div className="settings-layout">
      <div className="settings-layout__main">
        {error ? <ErrorNotice message={error} /> : null}
        {pendingCreatedConfig !== null ? (
          <div className="config-notice config-notice--attention" role="status">
            <AlertTriangle size={15} aria-hidden="true" />
            <span>
              已创建待绑定运行配置「{pendingCreatedConfig.configName}」；核对或重新读取当前修订后再次点击保存，将直接复用此配置完成绑定，不会重复创建。
            </span>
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
                    autoSelectDefault: false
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
                        autoSelectDefault: false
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
                          <label className="field">
                            <span>工作台 API Key</span>
                            <select
                              aria-label="工作台 API Key"
                              value={selectedCredentialId}
                              disabled={busy}
                              onChange={(event) => {
                                bumpObjectEditVersion(key);
                                setSelectedCredentialId(event.target.value);
                                const nextDirty = new Set(dirty).add('auth');
                                setDirty(nextDirty);
                                saveDraft(nextDirty, {
                                  ...form,
                                  selectedCredentialId: event.target.value
                                });
                              }}
                            >
                              <option value="">选择凭据</option>
                              {eligiblePrimaryCredentials.map((credential) => (
                                <option
                                  key={credential.credentialId}
                                  value={credential.credentialId}
                                >
                                  {credential.alias} ·{' '}
                                  {credential.providerId ?? '未限定供应商'} · v{credential.version}
                                </option>
                              ))}
                            </select>
                          </label>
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

        {hasPrimaryAdvancedConflict ? (
          <div className="config-notice config-notice--attention" role="alert">
            <AlertTriangle size={15} aria-hidden="true" />
            <span>
              主表单（运行时与模型）与高级选项（共享运行配置或覆写）同时存在未保存修改，无法混合提交。请先放弃其中一侧修改后再保存。
            </span>
            <button
              type="button"
              className="quiet-button"
              disabled={busy}
              onClick={discardAdvancedChanges}
            >
              放弃高级项修改
            </button>
            <button
              type="button"
              className="quiet-button"
              disabled={busy}
              onClick={discardPrimaryChanges}
            >
              放弃主表单修改
            </button>
          </div>
        ) : null}

        <div className="config-actions config-actions--sticky">
          <span className="config-dirty-note" role="status">
            {dirty.size === 0 ? '没有未保存修改' : `未保存字段：${dirtyList.map(fieldLabel).join('、')}`}
          </span>
          <button
            type="button"
            className="quiet-button"
            onClick={() => {
              const next = formFromRoleAndConfig(role, savedConfig);
              pendingAutoSelectRef.current = null;
              setName(next.name);
              setDescription(next.description);
              setSelectedRuntimeId(next.selectedRuntimeId);
              setSelectedProviderId(next.selectedProviderId);
              setSelectedModelId(next.selectedModelId);
              setSelectedEffort(next.selectedEffort);
              setSelectedAuthSource(next.selectedAuthSource);
              setSelectedCredentialId(next.selectedCredentialId);
              setManualFallbackOpen(false);
              setManualFallbackDirtyForRuntimeId(null);
              setPendingCreatedConfig(null);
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
              dirty.size === 0 ||
              role.archived ||
              hasPrimaryAdvancedConflict ||
              (hasPrimaryCatalogDirty && nativeLoading)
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
