import { randomBytes, timingSafeEqual } from 'node:crypto';

import type Database from 'better-sqlite3';

export interface RemoteSettingsRecord {
  readonly machineId: string;
  readonly machineLabel: string;
  readonly remoteEnabled: boolean;
  readonly keepAwakeEnabled: boolean;
  readonly updatedAt: string;
}

export interface RemotePairingRecord {
  readonly pairingId: string;
  readonly tokenHash: string;
  readonly codeHash: string;
  readonly label: string | null;
  readonly failedAttempts: number;
  readonly expiresAt: string;
  readonly consumedAt: string | null;
  readonly createdAt: string;
}

export interface RemoteDeviceRecord {
  readonly deviceId: string;
  readonly label: string;
  readonly userAgentSummary: string;
  readonly sessionTokenHash: string;
  readonly createdAt: string;
  readonly lastSeenAt: string;
  readonly expiresAt: string;
  readonly revokedAt: string | null;
}

interface SettingsRow {
  readonly machine_id: string;
  readonly machine_label: string;
  readonly remote_enabled: number;
  readonly keep_awake_enabled: number;
  readonly updated_at: string;
}

interface PairingRow {
  readonly pairing_id: string;
  readonly token_hash: string;
  readonly code_hash: string;
  readonly label: string | null;
  readonly failed_attempts: number;
  readonly expires_at: string;
  readonly consumed_at: string | null;
  readonly created_at: string;
}

interface DeviceRow {
  readonly device_id: string;
  readonly label: string;
  readonly user_agent_summary: string;
  readonly session_token_hash: string;
  readonly created_at: string;
  readonly last_seen_at: string;
  readonly expires_at: string;
  readonly revoked_at: string | null;
}

function mapSettings(row: SettingsRow): RemoteSettingsRecord {
  return {
    machineId: row.machine_id,
    machineLabel: row.machine_label,
    remoteEnabled: row.remote_enabled === 1,
    keepAwakeEnabled: row.keep_awake_enabled === 1,
    updatedAt: row.updated_at
  };
}

function mapPairing(row: PairingRow): RemotePairingRecord {
  return {
    pairingId: row.pairing_id,
    tokenHash: row.token_hash,
    codeHash: row.code_hash,
    label: row.label,
    failedAttempts: row.failed_attempts,
    expiresAt: row.expires_at,
    consumedAt: row.consumed_at,
    createdAt: row.created_at
  };
}

function mapDevice(row: DeviceRow): RemoteDeviceRecord {
  return {
    deviceId: row.device_id,
    label: row.label,
    userAgentSummary: row.user_agent_summary,
    sessionTokenHash: row.session_token_hash,
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at
  };
}

export function timingSafeHexEqual(left: string, right: string): boolean {
  if (left.length !== right.length || left.length === 0 || left.length % 2 !== 0) {
    return false;
  }
  const a = Buffer.from(left, 'hex');
  const b = Buffer.from(right, 'hex');
  if (a.length !== b.length || a.length * 2 !== left.length) {
    return false;
  }
  return timingSafeEqual(a, b);
}

export interface ClaimPairingInput {
  readonly mode: 'token' | 'code';
  readonly expectedHash: string;
  readonly nowIso: string;
  readonly deviceId: string;
  readonly explicitDeviceLabel: string | null;
  readonly userAgentSummary: string;
  readonly sessionTokenHash: string;
  readonly expiresAt: string;
}

export class RemoteAccessStore {
  readonly #db: Database.Database;

  constructor(db: Database.Database) {
    this.#db = db;
  }

  ensureSettings(input: {
    readonly defaultMachineLabel: string;
    readonly forceRemoteEnabled: boolean;
    readonly nowIso: string;
  }): RemoteSettingsRecord {
    return this.#db.transaction(() => {
      const machineId = `mch_${randomBytes(8).toString('hex')}`;
      this.#db
        .prepare(
          `INSERT OR IGNORE INTO server_remote_settings (
            singleton_id,
            machine_id,
            machine_label,
            remote_enabled,
            keep_awake_enabled,
            updated_at
          ) VALUES (1, ?, ?, ?, 0, ?)`
        )
        .run(
          machineId,
          input.defaultMachineLabel,
          input.forceRemoteEnabled ? 1 : 0,
          input.nowIso
        );

      if (input.forceRemoteEnabled) {
        this.#db
          .prepare(
            `UPDATE server_remote_settings
             SET remote_enabled = 1, updated_at = ?
             WHERE singleton_id = 1 AND remote_enabled = 0`
          )
          .run(input.nowIso);
      }

      return this.getSettings();
    })();
  }

  getSettings(): RemoteSettingsRecord {
    const row = this.#db
      .prepare(
        `SELECT machine_id, machine_label, remote_enabled, keep_awake_enabled, updated_at
         FROM server_remote_settings
         WHERE singleton_id = 1`
      )
      .get() as SettingsRow | undefined;
    if (row === undefined) {
      throw new Error('Remote access settings row is not initialized.');
    }
    return mapSettings(row);
  }

  updateSettings(
    patch: {
      readonly remoteEnabled?: boolean;
      readonly keepAwakeEnabled?: boolean;
      readonly machineLabel?: string;
    },
    nowIso: string
  ): RemoteSettingsRecord {
    return this.#db.transaction(() => {
      const current = this.getSettings();
      const nextRemoteEnabled = patch.remoteEnabled ?? current.remoteEnabled;
      const nextKeepAwakeEnabled = patch.keepAwakeEnabled ?? current.keepAwakeEnabled;
      const nextMachineLabel = patch.machineLabel ?? current.machineLabel;
      this.#db
        .prepare(
          `UPDATE server_remote_settings
           SET remote_enabled = ?, keep_awake_enabled = ?, machine_label = ?, updated_at = ?
           WHERE singleton_id = 1`
        )
        .run(
          nextRemoteEnabled ? 1 : 0,
          nextKeepAwakeEnabled ? 1 : 0,
          nextMachineLabel,
          nowIso
        );
      return this.getSettings();
    })();
  }

  createPairing(input: {
    readonly pairingId: string;
    readonly tokenHash: string;
    readonly codeHash: string;
    readonly label: string | null;
    readonly expiresAt: string;
    readonly createdAt: string;
    readonly enableRemoteIfDisabled: boolean;
    readonly pruneExpiredBefore: string;
  }): { readonly pairing: RemotePairingRecord; readonly settings: RemoteSettingsRecord } {
    return this.#db.transaction(() => {
      this.#db
        .prepare(`DELETE FROM server_remote_pairings WHERE expires_at < ?`)
        .run(input.pruneExpiredBefore);

      if (input.enableRemoteIfDisabled) {
        this.#db
          .prepare(
            `UPDATE server_remote_settings
             SET remote_enabled = 1, updated_at = ?
             WHERE singleton_id = 1 AND remote_enabled = 0`
          )
          .run(input.createdAt);
      }

      this.#db
        .prepare(
          `INSERT INTO server_remote_pairings (
            pairing_id,
            token_hash,
            code_hash,
            label,
            failed_attempts,
            expires_at,
            consumed_at,
            created_at
          ) VALUES (?, ?, ?, ?, 0, ?, NULL, ?)`
        )
        .run(
          input.pairingId,
          input.tokenHash,
          input.codeHash,
          input.label,
          input.expiresAt,
          input.createdAt
        );

      const row = this.#db
        .prepare(
          `SELECT pairing_id, token_hash, code_hash, label, failed_attempts, expires_at, consumed_at, created_at
           FROM server_remote_pairings
           WHERE pairing_id = ?`
        )
        .get(input.pairingId) as PairingRow;

      return { pairing: mapPairing(row), settings: this.getSettings() };
    })();
  }

  claimPairing(input: ClaimPairingInput): RemoteDeviceRecord | null {
    const run = this.#db.transaction(() => {
      const candidates = this.#db
        .prepare(
          `SELECT pairing_id, token_hash, code_hash, label, failed_attempts, expires_at, consumed_at, created_at
           FROM server_remote_pairings
           WHERE consumed_at IS NULL AND expires_at > ?
           ORDER BY created_at DESC`
        )
        .all(input.nowIso) as PairingRow[];

      let matched: PairingRow | undefined;
      for (const candidate of candidates) {
        const storedHash = input.mode === 'token' ? candidate.token_hash : candidate.code_hash;
        if (timingSafeHexEqual(storedHash, input.expectedHash) && matched === undefined) {
          matched = candidate;
        }
      }

      if (matched === undefined) {
        return null;
      }

      const consumeResult = this.#db
        .prepare(
          `UPDATE server_remote_pairings
           SET consumed_at = ?
           WHERE pairing_id = ? AND consumed_at IS NULL AND expires_at > ?`
        )
        .run(input.nowIso, matched.pairing_id, input.nowIso);

      if (consumeResult.changes !== 1) {
        return null;
      }

      const resolvedLabel =
        input.explicitDeviceLabel ?? matched.label ?? input.userAgentSummary;

      this.#db
        .prepare(
          `INSERT INTO server_remote_devices (
            device_id,
            label,
            user_agent_summary,
            session_token_hash,
            created_at,
            last_seen_at,
            expires_at,
            revoked_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`
        )
        .run(
          input.deviceId,
          resolvedLabel,
          input.userAgentSummary,
          input.sessionTokenHash,
          input.nowIso,
          input.nowIso,
          input.expiresAt
        );

      const deviceRow = this.#db
        .prepare(
          `SELECT device_id, label, user_agent_summary, session_token_hash, created_at, last_seen_at, expires_at, revoked_at
           FROM server_remote_devices
           WHERE device_id = ?`
        )
        .get(input.deviceId) as DeviceRow;

      return mapDevice(deviceRow);
    });

    return run.immediate();
  }

  recordFailedCodeAttemptOnActivePairings(nowIso: string, maxAttempts: number): void {
    this.#db
      .prepare(
        `UPDATE server_remote_pairings
         SET failed_attempts = failed_attempts + 1,
             consumed_at = CASE
               WHEN failed_attempts + 1 >= ? THEN ?
               ELSE consumed_at
             END
         WHERE consumed_at IS NULL AND expires_at > ?`
      )
      .run(maxAttempts, nowIso, nowIso);
  }

  findActiveDeviceByTokenHash(tokenHash: string, nowIso: string): RemoteDeviceRecord | null {
    const row = this.#db
      .prepare(
        `SELECT device_id, label, user_agent_summary, session_token_hash, created_at, last_seen_at, expires_at, revoked_at
         FROM server_remote_devices
         WHERE session_token_hash = ? AND revoked_at IS NULL AND expires_at > ?`
      )
      .get(tokenHash, nowIso) as DeviceRow | undefined;

    if (row === undefined || !timingSafeHexEqual(row.session_token_hash, tokenHash)) {
      return null;
    }
    return mapDevice(row);
  }

  getDevice(deviceId: string): RemoteDeviceRecord | null {
    const row = this.#db
      .prepare(
        `SELECT device_id, label, user_agent_summary, session_token_hash, created_at, last_seen_at, expires_at, revoked_at
         FROM server_remote_devices
         WHERE device_id = ?`
      )
      .get(deviceId) as DeviceRow | undefined;
    return row === undefined ? null : mapDevice(row);
  }

  touchDeviceLastSeen(deviceId: string, nowIso: string): void {
    this.#db
      .prepare(
        `UPDATE server_remote_devices
         SET last_seen_at = ?
         WHERE device_id = ? AND revoked_at IS NULL`
      )
      .run(nowIso, deviceId);
  }

  listActiveDevices(nowIso: string): readonly RemoteDeviceRecord[] {
    const rows = this.#db
      .prepare(
        `SELECT device_id, label, user_agent_summary, session_token_hash, created_at, last_seen_at, expires_at, revoked_at
         FROM server_remote_devices
         WHERE revoked_at IS NULL AND expires_at > ?
         ORDER BY last_seen_at DESC, created_at DESC`
      )
      .all(nowIso) as DeviceRow[];
    return rows.map(mapDevice);
  }

  countActiveDevices(nowIso: string): number {
    const row = this.#db
      .prepare(
        `SELECT COUNT(*) AS count
         FROM server_remote_devices
         WHERE revoked_at IS NULL AND expires_at > ?`
      )
      .get(nowIso) as { readonly count: number };
    return row.count;
  }

  revokeDevice(deviceId: string, nowIso: string): boolean {
    const result = this.#db
      .prepare(
        `UPDATE server_remote_devices
         SET revoked_at = COALESCE(revoked_at, ?)
         WHERE device_id = ?`
      )
      .run(nowIso, deviceId);
    return result.changes > 0;
  }
}
