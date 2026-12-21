import * as React from 'react';
import { apiFetch } from '../api';
import type {
  FederationCatalogMatrix,
  FederationMachineStatusDto,
  FederationPanoramaMachine,
  FederationPanoramaResponse,
  FederationStatusResponse
} from '../types';

export interface FederationContextValue {
  readonly status: FederationStatusResponse | null;
  readonly panorama: FederationPanoramaResponse | null;
  readonly machines: readonly FederationMachineStatusDto[];
  readonly panoramaMachines: readonly FederationPanoramaMachine[];
  readonly isFederated: boolean;
  readonly loading: boolean;
  readonly refresh: () => Promise<void>;
}

function normalizeStatus(raw: unknown): FederationStatusResponse | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (!Array.isArray(record.machines)) return null;
  const machines = record.machines.filter(
    (entry): entry is Record<string, unknown> =>
      typeof entry === 'object' && entry !== null && !Array.isArray(entry)
  ) as unknown as FederationMachineStatusDto[];
  const self = machines.find((machine) => machine.isSelf === true) ?? machines[0];
  return {
    selfMachineId:
      typeof record.selfMachineId === 'string' && record.selfMachineId.length > 0
        ? record.selfMachineId
        : (self?.machineId ?? 'self'),
    selfLabel:
      typeof record.selfLabel === 'string' && record.selfLabel.length > 0
        ? record.selfLabel
        : (self?.label ?? '本机'),
    isFederated: record.isFederated === true && machines.length > 1,
    machines
  };
}

function normalizePanorama(raw: unknown): FederationPanoramaResponse | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (!Array.isArray(record.machines)) return null;
  const machines = record.machines.filter(
    (entry): entry is Record<string, unknown> =>
      typeof entry === 'object' && entry !== null && !Array.isArray(entry)
  ) as unknown as FederationPanoramaMachine[];
  const chatsByMachine =
    record.chatsByMachine &&
    typeof record.chatsByMachine === 'object' &&
    !Array.isArray(record.chatsByMachine)
      ? (record.chatsByMachine as FederationPanoramaResponse['chatsByMachine'])
      : {};
  const rawMatrix =
    record.catalogMatrix &&
    typeof record.catalogMatrix === 'object' &&
    !Array.isArray(record.catalogMatrix)
      ? (record.catalogMatrix as Record<string, unknown>)
      : {};
  const catalogMatrix: FederationCatalogMatrix = {
    roles: Array.isArray(rawMatrix.roles)
      ? (rawMatrix.roles as FederationCatalogMatrix['roles'])
      : [],
    skills: Array.isArray(rawMatrix.skills)
      ? (rawMatrix.skills as FederationCatalogMatrix['skills'])
      : []
  };
  return {
    generatedAt:
      typeof record.generatedAt === 'string' ? record.generatedAt : new Date().toISOString(),
    selfMachineId:
      typeof record.selfMachineId === 'string' ? record.selfMachineId : 'self',
    isFederated: record.isFederated === true,
    machines,
    chatsByMachine,
    catalogMatrix
  };
}

function useFederationState(enabled: boolean): FederationContextValue {
  const [status, setStatus] = React.useState<FederationStatusResponse | null>(null);
  const [panorama, setPanorama] = React.useState<FederationPanoramaResponse | null>(null);
  const [loading, setLoading] = React.useState(enabled);

  const refresh = React.useCallback(async (): Promise<void> => {
    if (!enabled) return;
    try {
      const rawStatus = await apiFetch<unknown>('/api/federation/status');
      const normalized = normalizeStatus(rawStatus);
      setStatus(normalized);
      if (normalized?.isFederated === true) {
        try {
          const rawPanorama = await apiFetch<unknown>('/api/federation/panorama');
          setPanorama(normalizePanorama(rawPanorama));
        } catch {
          setPanorama(null);
        }
      } else {
        setPanorama(null);
      }
    } catch {
      setStatus(null);
      setPanorama(null);
    } finally {
      setLoading(false);
    }
  }, [enabled]);

  React.useEffect(() => {
    if (!enabled) {
      setLoading(false);
      return;
    }
    void refresh();
  }, [enabled, refresh]);

  const machines = status?.machines ?? [];
  const panoramaMachines = panorama?.machines ?? [];
  const isFederated =
    status?.isFederated === true ||
    (panorama?.isFederated === true && panoramaMachines.length > 1);
  return {
    status,
    panorama,
    machines,
    panoramaMachines,
    isFederated,
    loading,
    refresh
  };
}

export const FederationContext = React.createContext<FederationContextValue | null>(null);

export function FederationProvider(props: { readonly children: React.ReactNode }): React.ReactElement {
  const value = useFederationState(true);
  return <FederationContext.Provider value={value}>{props.children}</FederationContext.Provider>;
}

export function useFederation(): FederationContextValue {
  const context = React.useContext(FederationContext);
  const standalone = useFederationState(context === null);
  return context ?? standalone;
}

export function machineDisplayLabel(machine: {
  readonly label: string;
  readonly alias?: string;
  readonly isSelf?: boolean;
}): string {
  const base = machine.alias && machine.alias.trim().length > 0 ? machine.alias : machine.label;
  return machine.isSelf ? `${base}（本机）` : base;
}
