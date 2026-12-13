import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ArrowLeft } from 'lucide-react';

import type {
  CredentialSummary,
  RoleSummary,
  RuntimeConfigSummary,
  RuntimeInstallation,
  RuntimeNativeStatus,
  RuntimeUpdateExecutionResult,
  RuntimeUpdateInfo
} from '../chat/types.js';
import { chatApi } from '../../shared/api/client.js';
import { ErrorNotice, LoadingState } from '../config/layout.js';
import { groupRuntimesByKind, selectVisibleBrandInstallations } from './runtimeCatalog.js';
import { runtimeTitle } from './RuntimesPage.js';
import {
  RuntimeWorkspacePane,
  deriveRuntimeUpdateInfoFromResult
} from './RuntimeWorkspacePane.js';
import {
  getRuntimeHubSnapshot,
  reconcileRuntimeHubParentProps,
  registerRuntimeHubChangedCallback,
  subscribeRuntimeHub
} from './runtimeHubStore.js';

interface RuntimeDetailPageProps {
  readonly runtimeId: string;
  readonly runtimes?: readonly RuntimeInstallation[];
  readonly runtimePreferences?: Readonly<Record<string, string>>;
  readonly settingPreferredKinds?: ReadonlySet<string>;
  readonly configs: readonly RuntimeConfigSummary[];
  readonly credentials: readonly CredentialSummary[];
  readonly roles?: readonly RoleSummary[];
  readonly runtimeStatuses?: Readonly<Record<string, RuntimeNativeStatus>>;
  readonly onBack: () => void;
  readonly onOpenRuntime?: (runtimeId: string) => void;
  readonly onSetPreferredRuntime?: (kind: string, runtimeId: string) => Promise<void> | void;
  readonly onOpenRole?: (roleId: string) => void;
  readonly onCreateAgentForRuntime?: (runtimeId: string) => void;
  readonly onOpenRuntimeConfig: (runtimeConfigId: string) => void;
  readonly onOpenRuntimeConfigs?: () => void;
  readonly onObjectTitle: (title: string) => void;
  readonly onChanged?: () => Promise<void> | void;
}

const pendingDetailUpdateResults = new Map<string, RuntimeUpdateExecutionResult>();

export function RuntimeDetailPage({
  runtimeId,
  runtimes = [],
  runtimePreferences = {},
  settingPreferredKinds,
  configs,
  credentials,
  roles,
  runtimeStatuses = {},
  onBack,
  onOpenRuntime,
  onSetPreferredRuntime,
  onOpenRole,
  onCreateAgentForRuntime,
  onOpenRuntimeConfig,
  onOpenRuntimeConfigs,
  onObjectTitle,
  onChanged
}: RuntimeDetailPageProps) {
  const hub = useSyncExternalStore(subscribeRuntimeHub, getRuntimeHubSnapshot);
  const [runtime, setRuntime] = useState<RuntimeInstallation | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [updateInfo, setUpdateInfo] = useState<RuntimeUpdateInfo | null>(null);
  const [initialUpdateResult] = useState<RuntimeUpdateExecutionResult | null>(
    () => pendingDetailUpdateResults.get(runtimeId) ?? null
  );
  const [activeUpdateResult, setActiveUpdateResult] =
    useState<RuntimeUpdateExecutionResult | null>(initialUpdateResult);
  const pageMountedRef = useRef(true);
  const request = useRef(0);
  const updateRequest = useRef(0);

  useEffect(() => {
    if (!onChanged) return undefined;
    return registerRuntimeHubChangedCallback(() => {
      void onChanged();
    });
  }, [onChanged]);

  useEffect(() => {
    reconcileRuntimeHubParentProps(runtimes, runtimePreferences);
  }, [runtimePreferences, runtimes]);

  useEffect(() => {
    pageMountedRef.current = true;
    return () => {
      pageMountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (
      initialUpdateResult !== null &&
      pendingDetailUpdateResults.get(runtimeId) === initialUpdateResult
    ) {
      pendingDetailUpdateResults.delete(runtimeId);
    }
  }, [initialUpdateResult, runtimeId]);

  const loadUpdate = useCallback(
    async (refresh = false, signal?: AbortSignal) => {
      if (typeof chatApi.getRuntimeUpdate !== 'function') return;
      const reqId = ++updateRequest.current;
      try {
        const next = await chatApi.getRuntimeUpdate(runtimeId, { refresh }, signal);
        if (signal?.aborted || reqId !== updateRequest.current) return;
        if (next && typeof next === 'object' && next.runtimeId === runtimeId) {
          setUpdateInfo(next);
        }
      } catch {
        // Silent failure on background single-instance update probe.
      }
    },
    [runtimeId]
  );

  const load = useCallback(
    async (options?: { readonly background?: boolean }) => {
      const requestId = ++request.current;
      if (!options?.background) {
        setLoading(true);
      }
      setError(null);
      try {
        const next = await chatApi.getRuntime(runtimeId);
        if (requestId !== request.current || next.runtimeId !== runtimeId) return;
        setRuntime(next);
        onObjectTitle(runtimeTitle(next));
      } catch (loadError) {
        if (requestId !== request.current) return;
        if (!options?.background) {
          setRuntime(null);
          setError(loadError instanceof Error ? loadError.message : String(loadError));
        }
      } finally {
        if (requestId === request.current && !options?.background) {
          setLoading(false);
        }
      }
    },
    [onObjectTitle, runtimeId]
  );

  useEffect(() => {
    setRuntime(null);
    setError(null);
    setUpdateInfo(null);
    const controller = new AbortController();
    void load();
    void loadUpdate(false, controller.signal);
    return () => {
      request.current += 1;
      updateRequest.current += 1;
      controller.abort();
    };
  }, [load, loadUpdate]);

  const handleUpdateCompleted = useCallback(
    (result: RuntimeUpdateExecutionResult) => {
      if (!pageMountedRef.current) return;
      updateRequest.current += 1;
      if (result.updatedRuntimeId !== runtimeId) {
        if (onOpenRuntime) {
          pendingDetailUpdateResults.set(result.updatedRuntimeId, result);
          onOpenRuntime(result.updatedRuntimeId);
        } else {
          setActiveUpdateResult(result);
          setRuntime(result.installation);
          onObjectTitle(runtimeTitle(result.installation));
          setUpdateInfo((prev) => deriveRuntimeUpdateInfoFromResult(result, prev));
        }
        return;
      }
      setActiveUpdateResult(result);
      setRuntime(result.installation);
      onObjectTitle(runtimeTitle(result.installation));
      setUpdateInfo((prev) => deriveRuntimeUpdateInfoFromResult(result, prev));
      void load({ background: true });
    },
    [load, onObjectTitle, onOpenRuntime, runtimeId]
  );

  const effectiveRuntimes = useMemo(() => {
    const byId = new Map(runtimes.map((item) => [item.runtimeId, item] as const));
    for (const [id, inst] of Object.entries(hub.optimisticInstallations)) {
      byId.set(id, inst);
    }
    if (runtime !== null) {
      byId.set(runtime.runtimeId, hub.optimisticInstallations[runtime.runtimeId] ?? runtime);
    }
    if (activeUpdateResult?.installation) {
      byId.set(activeUpdateResult.installation.runtimeId, activeUpdateResult.installation);
    }
    return [...byId.values()];
  }, [activeUpdateResult, hub.optimisticInstallations, runtime, runtimes]);

  const effectivePreferences = useMemo(() => {
    const mergedBase =
      Object.keys(hub.optimisticPreferences).length === 0
        ? runtimePreferences
        : { ...runtimePreferences, ...hub.optimisticPreferences };
    const targetRuntimeId = runtime?.runtimeId ?? runtimeId;
    if (
      activeUpdateResult === null ||
      !activeUpdateResult.preferenceMigrated ||
      activeUpdateResult.updatedRuntimeId !== targetRuntimeId
    ) {
      return mergedBase;
    }
    const kind = activeUpdateResult.installation.kind;
    const parentPref = mergedBase[kind];
    if (parentPref === undefined || parentPref === activeUpdateResult.runtimeId) {
      return {
        ...mergedBase,
        [kind]: activeUpdateResult.updatedRuntimeId
      };
    }
    return mergedBase;
  }, [
    activeUpdateResult,
    hub.optimisticPreferences,
    runtime?.runtimeId,
    runtimeId,
    runtimePreferences
  ]);

  const effectiveConfigs = useMemo(() => {
    if (
      activeUpdateResult === null ||
      activeUpdateResult.migratedRuntimeConfigIds.length === 0
    ) {
      return configs;
    }
    const migratedSet = new Set(activeUpdateResult.migratedRuntimeConfigIds);
    return configs.map((config) =>
      migratedSet.has(config.runtimeConfigId) &&
      config.runtimeId === activeUpdateResult.runtimeId
        ? { ...config, runtimeId: activeUpdateResult.updatedRuntimeId }
        : config
    );
  }, [activeUpdateResult, configs]);

  const brandGroup = useMemo(() => {
    if (runtime === null) return null;
    return (
      groupRuntimesByKind(
        effectiveRuntimes.filter((item) => item.kind === runtime.kind),
        effectivePreferences
      )[0] ?? null
    );
  }, [effectivePreferences, effectiveRuntimes, runtime]);

  const visibleSameKindRuntimes = useMemo(() => {
    if (runtime === null) return [];
    if (brandGroup === null) return [runtime];
    return selectVisibleBrandInstallations({
      installations: brandGroup.installations,
      preferredRuntimeId: brandGroup.preferred.runtimeId,
      configs: effectiveConfigs,
      ...(roles === undefined ? {} : { roles }),
      activeRuntimeId: runtime.runtimeId
    }).visible;
  }, [brandGroup, effectiveConfigs, roles, runtime]);

  const effectiveRuntime =
    runtime === null ? null : (hub.optimisticInstallations[runtime.runtimeId] ?? runtime);
  const resolvedUpdateInfo = updateInfo ?? hub.updatesById[runtimeId] ?? null;

  if (loading) {
    return (
      <section className="config-page">
        <LoadingState label="正在读取运行时…" />
      </section>
    );
  }
  if (error || effectiveRuntime === null) {
    return (
      <section className="config-page">
        <button type="button" className="config-back" onClick={onBack}>
          <ArrowLeft size={14} aria-hidden="true" />
          返回运行时目录
        </button>
        <ErrorNotice
          message={error ?? '找不到这个运行时。'}
          onRetry={() => void load()}
          retryLabel="重新读取"
        />
      </section>
    );
  }

  return (
    <section className="config-page runtime-detail" aria-labelledby="runtime-title">
      <div className="config-breadcrumb">
        <button type="button" className="config-link" onClick={onBack}>
          运行时
        </button>
        <span aria-hidden="true">/</span>
        <span>{runtimeTitle(effectiveRuntime)}</span>
      </div>

      <RuntimeWorkspacePane
        runtime={effectiveRuntime}
        cachedStatus={runtimeStatuses[effectiveRuntime.runtimeId]}
        sameKindRuntimes={visibleSameKindRuntimes}
        preferredRuntimeId={brandGroup?.preferred.runtimeId ?? effectiveRuntime.runtimeId}
        settingPreferred={settingPreferredKinds?.has(effectiveRuntime.kind) ?? false}
        updateInfo={resolvedUpdateInfo}
        updateInfosById={hub.updatesById}
        initialUpdateResult={initialUpdateResult}
        configs={effectiveConfigs}
        credentials={credentials}
        {...(roles === undefined ? {} : { roles })}
        headingLevel="h1"
        {...(onOpenRuntime === undefined ? {} : { onSelectRuntime: onOpenRuntime })}
        {...(onSetPreferredRuntime === undefined ? {} : { onSetPreferredRuntime })}
        {...(onOpenRole === undefined ? {} : { onOpenRole })}
        {...(onCreateAgentForRuntime === undefined ? {} : { onCreateAgentForRuntime })}
        onOpenRuntimeConfig={onOpenRuntimeConfig}
        {...(onOpenRuntimeConfigs === undefined ? {} : { onOpenRuntimeConfigs })}
        onRefreshDetail={() => {
          void load();
          void loadUpdate(true);
        }}
        onUpdateCompleted={handleUpdateCompleted}
        refreshing={loading}
      />
    </section>
  );
}
