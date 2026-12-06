import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type {
  ExecutionPermissionMode,
  ModelSelection,
  ResourceRef,
  RoleDraft,
  RoleSummary,
  RuntimeConfigSummary,
  RuntimeInstallation,
  RuntimeNativeStatus,
  ThinkingSelection
} from '../chat/types.js';
import { ApiError, chatApi } from '../../shared/api/client.js';
import { runtimeDisplayName } from '../runtimes/runtimeCatalog.js';

export type RoleFieldPatch = {
  name?: string;
  description?: string;
  instructions?: string;
  avatar?: string | null;
  runtimeConfigId?: string | null;
  model?: ModelSelection | null;
  thinking?: ThinkingSelection | null;
  permissionMode?: ExecutionPermissionMode | null;
};

export interface RolePatchOptions {
  /** Send now instead of waiting for the text debounce window. */
  readonly immediate?: boolean;
}

export interface RoleAutoSaveQueueOptions {
  readonly role: RoleSummary;
  readonly configs?: readonly RuntimeConfigSummary[];
  readonly runtimes?: readonly RuntimeInstallation[];
  readonly runtimeStatuses?: Readonly<Record<string, RuntimeNativeStatus>>;
  readonly debounceMs?: number;
  readonly onRoleChanged?: (role: RoleSummary) => void;
  readonly onConfigChanged?: (config: RuntimeConfigSummary) => void;
  readonly onRuntimeStatusUpdated?: (status: RuntimeNativeStatus) => void;
}

export type RoleAutoSaveStatus = 'idle' | 'saving' | 'saved' | 'error';

interface ResourceTransform {
  readonly apply: (resources: readonly ResourceRef[]) => readonly ResourceRef[];
}

interface QueueOperation {
  readonly fields: RoleFieldPatch;
  readonly transforms: readonly ResourceTransform[];
}

const EMPTY_OPERATION: QueueOperation = { fields: {}, transforms: [] };

function hasWork(operation: QueueOperation): boolean {
  return Object.keys(operation.fields).length > 0 || operation.transforms.length > 0;
}

function mergeOperations(
  first: QueueOperation,
  second: QueueOperation
): QueueOperation {
  return {
    fields: { ...first.fields, ...second.fields },
    transforms: [...first.transforms, ...second.transforms]
  };
}

function applyFields(role: RoleSummary, fields: RoleFieldPatch): RoleSummary {
  const next: Record<string, unknown> = { ...role };
  for (const [key, value] of Object.entries(fields)) {
    if (key === 'avatar' && value === null) {
      delete next.avatar;
      continue;
    }
    next[key] = value;
  }
  return next as unknown as RoleSummary;
}

function applyOperation(role: RoleSummary, operation: QueueOperation): RoleSummary {
  let next = applyFields(role, operation.fields);
  if (operation.transforms.length > 0) {
    let resources = next.resources;
    for (const transform of operation.transforms) resources = transform.apply(resources);
    next = { ...next, resources };
  }
  return next;
}

function draftFrom(base: RoleSummary, operation: QueueOperation): RoleDraft {
  const draft: Record<string, unknown> = { ...operation.fields };
  if (operation.transforms.length > 0) {
    let resources = base.resources;
    for (const transform of operation.transforms) resources = transform.apply(resources);
    draft.resources = resources;
  }
  return draft as RoleDraft;
}

function applyResourceRefs(
  resources: readonly ResourceRef[],
  ref: ResourceRef,
  enabled: boolean
): readonly ResourceRef[] {
  const without = resources.filter((item) => item.resourceId !== ref.resourceId);
  return enabled ? [...without, { resourceId: ref.resourceId, revision: ref.revision }] : without;
}

function defaultModelFromStatus(
  status: RuntimeNativeStatus | undefined
): ModelSelection | null {
  if (status === undefined || status.models.length === 0) return null;
  const chosen =
    status.models.find((model) => model.isDefault === true) ?? status.models[0]!;
  return { providerId: chosen.providerId, modelId: chosen.modelId };
}

/**
 * One serial mutation lane per role. Text edits debounce, but every mutation
 * (rename, runtime switch, skill toggle, MCP toggle) is merged into the same
 * queue and submitted with the latest confirmed revision. A stale-revision
 * 409 transparently re-reads the role once and retries; only a second failure
 * rolls the failed fields back and surfaces an inline retry.
 */
export function useRoleAutoSaveQueue({
  role: initialRole,
  configs = [],
  runtimes = [],
  runtimeStatuses = {},
  debounceMs = 600,
  onRoleChanged,
  onConfigChanged,
  onRuntimeStatusUpdated
}: RoleAutoSaveQueueOptions) {
  const [role, setRole] = useState<RoleSummary>(initialRole);
  const [status, setStatus] = useState<RoleAutoSaveStatus>('idle');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const roleRef = useRef<RoleSummary>(initialRole);
  const baseRef = useRef<RoleSummary>(initialRole);
  const pendingRef = useRef<QueueOperation>(EMPTY_OPERATION);
  const inFlightOpRef = useRef<QueueOperation>(EMPTY_OPERATION);
  const failedOpRef = useRef<QueueOperation>(EMPTY_OPERATION);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inFlightRef = useRef(false);
  const drainPromiseRef = useRef<Promise<RoleSummary | null> | null>(null);
  const mountedRef = useRef(true);
  const debounceRef = useRef(debounceMs);
  debounceRef.current = debounceMs;
  const configsRef = useRef(configs);
  configsRef.current = configs;
  const runtimesRef = useRef(runtimes);
  runtimesRef.current = runtimes;
  const statusesRef = useRef(runtimeStatuses);
  statusesRef.current = runtimeStatuses;
  const onRoleChangedRef = useRef(onRoleChanged);
  onRoleChangedRef.current = onRoleChanged;
  const onConfigChangedRef = useRef(onConfigChanged);
  onConfigChangedRef.current = onConfigChanged;
  const onRuntimeStatusUpdatedRef = useRef(onRuntimeStatusUpdated);
  onRuntimeStatusUpdatedRef.current = onRuntimeStatusUpdated;

  const updateLocal = useCallback((next: RoleSummary) => {
    roleRef.current = next;
    if (mountedRef.current) setRole(next);
  }, []);

  const settleStatus = useCallback((next: RoleAutoSaveStatus, message?: string | null) => {
    if (!mountedRef.current) return;
    setStatus(next);
    setErrorMessage(message ?? null);
  }, []);

  const optimisticFromBase = useCallback(
    (): RoleSummary =>
      applyOperation(
        applyOperation(baseRef.current, inFlightOpRef.current),
        pendingRef.current
      ),
    []
  );

  const runDrain = useCallback(async (): Promise<RoleSummary | null> => {
    if (inFlightRef.current) {
      return drainPromiseRef.current ?? roleRef.current;
    }
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (!hasWork(pendingRef.current)) {
      return baseRef.current;
    }
    inFlightRef.current = true;
    const promise = (async (): Promise<RoleSummary | null> => {
      let failed = false;
      while (hasWork(pendingRef.current)) {
        const operation = pendingRef.current;
        pendingRef.current = EMPTY_OPERATION;
        inFlightOpRef.current = operation;
        settleStatus('saving');
        let retried = false;
        for (;;) {
          try {
            const response = await chatApi.updateRole(
              baseRef.current.roleId,
              baseRef.current.revision,
              draftFrom(baseRef.current, operation)
            );
            baseRef.current = response;
            inFlightOpRef.current = EMPTY_OPERATION;
            failedOpRef.current = EMPTY_OPERATION;
            onRoleChangedRef.current?.(response);
            updateLocal(optimisticFromBase());
            settleStatus('saved', null);
            break;
          } catch (error) {
            const conflict =
              error instanceof ApiError && error.reasonCode === 'revision_conflict';
            if (conflict && !retried) {
              retried = true;
              try {
                const latest = await chatApi.getRole(baseRef.current.roleId);
                baseRef.current = latest;
                onRoleChangedRef.current?.(latest);
                continue;
              } catch (reloadError) {
                failed = true;
                inFlightOpRef.current = EMPTY_OPERATION;
                failedOpRef.current = mergeOperations(
                  operation,
                  failedOpRef.current
                );
                settleStatus(
                  'error',
                  `保存冲突后读取最新智能体失败：${
                    reloadError instanceof Error ? reloadError.message : String(reloadError)
                  }`
                );
                break;
              }
            }
            failed = true;
            inFlightOpRef.current = EMPTY_OPERATION;
            failedOpRef.current = mergeOperations(operation, failedOpRef.current);
            settleStatus(
              'error',
              error instanceof Error ? error.message : String(error)
            );
            break;
          }
        }
        if (failed) break;
      }
      if (failed) {
        // Roll back the failed fields to the last server-confirmed role while
        // keeping any later queued edits that were never submitted.
        updateLocal(optimisticFromBase());
        return null;
      }
      return baseRef.current;
    })();
    drainPromiseRef.current = promise;
    try {
      return await promise;
    } finally {
      inFlightRef.current = false;
      drainPromiseRef.current = null;
    }
  }, [optimisticFromBase, settleStatus, updateLocal]);

  const scheduleDrain = useCallback(
    (immediate: boolean) => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      if (immediate) {
        void runDrain();
        return;
      }
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        void runDrain();
      }, debounceRef.current);
    },
    [runDrain]
  );

  const enqueue = useCallback(
    (operation: QueueOperation, options?: RolePatchOptions) => {
      let pending = pendingRef.current;
      if (hasWork(failedOpRef.current)) {
        pending = mergeOperations(failedOpRef.current, pending);
        failedOpRef.current = EMPTY_OPERATION;
      }
      pendingRef.current = mergeOperations(pending, operation);
      updateLocal(optimisticFromBase());
      settleStatus('saving', null);
      scheduleDrain(options?.immediate === true);
    },
    [optimisticFromBase, scheduleDrain, settleStatus, updateLocal]
  );

  const patch = useCallback(
    (fields: RoleFieldPatch, options?: RolePatchOptions) => {
      if (Object.keys(fields).length === 0) return;
      enqueue({ fields, transforms: [] }, options);
    },
    [enqueue]
  );

  const setResourceEnabled = useCallback(
    (ref: ResourceRef, enabled: boolean) => {
      enqueue(
        {
          fields: {},
          transforms: [
            { apply: (resources) => applyResourceRefs(resources, ref, enabled) }
          ]
        },
        { immediate: true }
      );
    },
    [enqueue]
  );

  const switchRoleRuntime = useCallback(
    async (targetRuntimeId: string) => {
      const runtime = runtimesRef.current.find(
        (item) => item.runtimeId === targetRuntimeId
      );
      if (runtime === undefined) {
        settleStatus('error', '找不到所选运行环境，无法切换。');
        return;
      }
      let config = configsRef.current.find(
        (item) =>
          !item.archived &&
          item.runtimeId === targetRuntimeId &&
          item.credentialIds.length === 0 &&
          (item.authSource === 'native_current' || item.authSource === undefined)
      );
      if (config === undefined) {
        config = configsRef.current.find(
          (item) => !item.archived && item.runtimeId === targetRuntimeId
        );
      }
      if (config === undefined) {
        try {
          config = await chatApi.createRuntimeConfig({
            name: `${runtimeDisplayName(runtime.kind, runtime.brand)} 默认配置`,
            runtimeId: targetRuntimeId,
            authSource: 'native_current'
          });
          onConfigChangedRef.current?.(config);
        } catch (error) {
          settleStatus(
            'error',
            `创建运行配置失败：${error instanceof Error ? error.message : String(error)}`
          );
          return;
        }
      }
      const status = statusesRef.current[targetRuntimeId];
      patch(
        {
          runtimeConfigId: config.runtimeConfigId,
          model: defaultModelFromStatus(status),
          thinking: null
        },
        { immediate: true }
      );
      if (status === undefined || status.models.length === 0) {
        void chatApi
          .nativeStatus(targetRuntimeId, undefined, { refresh: true })
          .then((next) => onRuntimeStatusUpdatedRef.current?.(next))
          .catch(() => undefined);
      }
    },
    [patch, settleStatus]
  );

  const flush = useCallback(async (): Promise<RoleSummary | null> => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (hasWork(failedOpRef.current)) {
      pendingRef.current = mergeOperations(
        failedOpRef.current,
        pendingRef.current
      );
      failedOpRef.current = EMPTY_OPERATION;
      updateLocal(optimisticFromBase());
    }
    if (!hasWork(pendingRef.current) && !inFlightRef.current) {
      return baseRef.current;
    }
    if (inFlightRef.current && drainPromiseRef.current !== null) {
      return drainPromiseRef.current;
    }
    return runDrain();
  }, [optimisticFromBase, runDrain, updateLocal]);

  const retry = useCallback(() => {
    if (!hasWork(failedOpRef.current) && !hasWork(pendingRef.current)) {
      return;
    }
    if (hasWork(failedOpRef.current)) {
      pendingRef.current = mergeOperations(
        failedOpRef.current,
        pendingRef.current
      );
      failedOpRef.current = EMPTY_OPERATION;
      updateLocal(optimisticFromBase());
    }
    settleStatus('saving', null);
    void runDrain();
  }, [optimisticFromBase, runDrain, settleStatus, updateLocal]);

  const adoptRole = useCallback(
    (next: RoleSummary) => {
      baseRef.current = next;
      updateLocal(optimisticFromBase());
    },
    [optimisticFromBase, updateLocal]
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      // An in-flight drain owns the remaining queue and keeps sending after
      // unmount. Only a debounce-only edit needs an explicit last write.
      const pending = pendingRef.current;
      if (!inFlightRef.current && hasWork(pending)) {
        pendingRef.current = EMPTY_OPERATION;
        void chatApi
          .updateRole(
            baseRef.current.roleId,
            baseRef.current.revision,
            draftFrom(baseRef.current, pending)
          )
          .then((next) => {
            baseRef.current = next;
            onRoleChangedRef.current?.(next);
          })
          .catch(() => undefined);
      }
    };
  }, []);

  return useMemo(
    () => ({
      role,
      status,
      errorMessage,
      patch,
      setResourceEnabled,
      switchRoleRuntime,
      flush,
      retry,
      adoptRole
    }),
    [role, status, errorMessage, patch, setResourceEnabled, switchRoleRuntime, flush, retry, adoptRole]
  );
}

export function roleResourceRef(resourceId: string, revision: number): ResourceRef {
  return { resourceId, revision };
}
