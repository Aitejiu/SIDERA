import { api } from './core';

export interface EphemeralRoleRecord {
  readonly roleId: string;
  readonly projectKey: string;
  readonly demandId: string;
  readonly demandTitle: string;
  readonly demandStatus: string;
  readonly archived: boolean;
}

export async function fetchEphemeralRoles(): Promise<readonly EphemeralRoleRecord[]> {
  try {
    const res = await api('task-space/ephemeral-roles');
    return Array.isArray(res?.items) ? res.items : [];
  } catch {
    return [];
  }
}
