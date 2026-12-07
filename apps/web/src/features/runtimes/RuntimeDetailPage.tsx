import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft } from 'lucide-react';

import type {
  CredentialSummary,
  RoleSummary,
  RuntimeConfigSummary,
  RuntimeInstallation,
  RuntimeNativeStatus
} from '../chat/types.js';
import { chatApi } from '../../shared/api/client.js';
import { ErrorNotice, LoadingState } from '../config/layout.js';
import { groupRuntimesByKind } from './runtimeCatalog.js';
import { runtimeTitle } from './RuntimesPage.js';
import { RuntimeWorkspacePane } from './RuntimeWorkspacePane.js';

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
}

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
  onObjectTitle
}: RuntimeDetailPageProps) {
  const [runtime, setRuntime] = useState<RuntimeInstallation | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const request = useRef(0);

  const load = useCallback(async () => {
    const requestId = ++request.current;
    setLoading(true);
    setError(null);
    try {
      const next = await chatApi.getRuntime(runtimeId);
      if (requestId !== request.current || next.runtimeId !== runtimeId) return;
      setRuntime(next);
      onObjectTitle(runtimeTitle(next));
    } catch (loadError) {
      if (requestId !== request.current) return;
      setRuntime(null);
      setError(loadError instanceof Error ? loadError.message : String(loadError));
    } finally {
      if (requestId === request.current) setLoading(false);
    }
  }, [onObjectTitle, runtimeId]);

  useEffect(() => {
    setRuntime(null);
    setError(null);
    void load();
    return () => {
      request.current += 1;
    };
  }, [load]);

  const brandGroup = useMemo(() => {
    if (runtime === null) return null;
    const pool = runtimes.some((item) => item.runtimeId === runtime.runtimeId)
      ? runtimes
      : [runtime, ...runtimes];
    return (
      groupRuntimesByKind(
        pool.filter((item) => item.kind === runtime.kind),
        runtimePreferences
      )[0] ?? null
    );
  }, [runtime, runtimePreferences, runtimes]);

  if (loading) {
    return (
      <section className="config-page">
        <LoadingState label="正在读取运行时…" />
      </section>
    );
  }
  if (error || runtime === null) {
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
        <span>{runtimeTitle(runtime)}</span>
      </div>

      <RuntimeWorkspacePane
        runtime={runtime}
        cachedStatus={runtimeStatuses[runtime.runtimeId]}
        sameKindRuntimes={brandGroup?.installations ?? [runtime]}
        preferredRuntimeId={brandGroup?.preferred.runtimeId ?? runtime.runtimeId}
        settingPreferred={settingPreferredKinds?.has(runtime.kind) ?? false}
        configs={configs}
        credentials={credentials}
        {...(roles === undefined ? {} : { roles })}
        headingLevel="h1"
        {...(onOpenRuntime === undefined ? {} : { onSelectRuntime: onOpenRuntime })}
        {...(onSetPreferredRuntime === undefined ? {} : { onSetPreferredRuntime })}
        {...(onOpenRole === undefined ? {} : { onOpenRole })}
        {...(onCreateAgentForRuntime === undefined ? {} : { onCreateAgentForRuntime })}
        onOpenRuntimeConfig={onOpenRuntimeConfig}
        {...(onOpenRuntimeConfigs === undefined ? {} : { onOpenRuntimeConfigs })}
        onRefreshDetail={() => void load()}
        refreshing={loading}
      />
    </section>
  );
}
