import type Database from 'better-sqlite3';

import { sha256Hex, timingSafeHexEqual } from '../remote-access/index.js';
import type { FederationMachineSnapshot } from './protocol.js';
import type { PeerEndpointCandidate, TransferRouteUsed } from './transport.js';

export const DEFAULT_SOFT_SINGLE_LIMIT_BYTES = 20_971_520; // 20 MiB
export const DEFAULT_HARD_MONTHLY_LIMIT_BYTES = 19_327_352_832; // 18 GiB

export interface FederationEnrollmentRecord {
  readonly enrollmentId: string;
  readonly tokenHash: string;
  readonly labelHint: string | null;
  readonly expiresAt: string;
  readonly consumedMachineId: string | null;
  readonly consumedAt: string | null;
  readonly createdAt: string;
}

export interface FederationMachineRecord {
  readonly machineId: string;
  readonly label: string;
  readonly hostname: string;
  readonly platform: string;
  readonly tokenHash: string;
  readonly endpoints: readonly PeerEndpointCandidate[];
  readonly createdAt: string;
  readonly lastSeenAt: string;
  readonly revokedAt: string | null;
}

export interface FederationSnapshotRecord {
  readonly machineId: string;
  readonly snapshot: FederationMachineSnapshot;
  readonly byteSize: number;
  readonly updatedAt: string;
}

export interface FederationSnapshotMeta {
  readonly machineId: string;
  readonly byteSize: number;
  readonly updatedAt: string;
}

export interface FederationMachineIdentityOverlay {
  readonly machineId: string;
  readonly customLabel: string | null;
  readonly alias: string | null;
  readonly updatedAt: string;
}

export type FederationOutboxKind = 'chat_message' | 'demand_create';
export type FederationOutboxStatus = 'queued' | 'delivered' | 'failed';

export type FederationOutboxPayload =
  | {
      readonly kind: 'chat_message';
      readonly chatId: string;
      readonly text: string;
    }
  | {
      readonly kind: 'demand_create';
      readonly projectKey: string;
      readonly title: string;
      readonly summary: string;
    };

export interface FederationOutboxItem {
  readonly itemId: string;
  readonly machineId: string;
  readonly kind: FederationOutboxKind;
  readonly payload: FederationOutboxPayload;
  readonly status: FederationOutboxStatus;
  readonly errorMessage: string | null;
  readonly createdAt: string;
  readonly deliveredAt: string | null;
}

export interface FederationTrafficMonthly {
  readonly monthKey: string;
  readonly relayApiBytes: number;
  readonly relayTransferBytes: number;
  readonly relayTotalBytes: number;
  readonly p2pTransferBytes: number;
  readonly softSingleLimitBytes: number;
  readonly hardMonthlyLimitBytes: number;
  readonly updatedAt: string;
}

export interface FederationTransferRecord {
  readonly transferId: string;
  readonly fromMachineId: string;
  readonly fromMachineLabel: string;
  readonly toMachineId: string;
  readonly toMachineLabel: string;
  readonly fileName: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly routeUsed: TransferRouteUsed;
  readonly savedPath: string | null;
  readonly status: 'completed' | 'failed';
  readonly createdAt: string;
}

export interface ClaimEnrollmentInput {
  readonly enrollmentToken: string;
  readonly machineId: string;
  readonly label: string;
  readonly hostname: string;
  readonly platform: string;
  readonly endpoints: readonly PeerEndpointCandidate[];
  readonly machineTokenHash: string;
  readonly nowIso: string;
}

/**
 * Clean repository port decoupling federation persistence from SQLite so
 * commercial multi-tenant deployments can swap in PostgreSQL/Redis stores
 * without altering protocol or HTTP contracts.
 */
export interface FederationStore {
  createEnrollment(input: {
    readonly enrollmentId: string;
    readonly tokenHash: string;
    readonly labelHint: string | null;
    readonly expiresAt: string;
    readonly createdAt: string;
    readonly pruneExpiredBefore: string;
  }): FederationEnrollmentRecord;
  claimEnrollment(input: ClaimEnrollmentInput): FederationMachineRecord | null;
  findActiveMachineByTokenHash(tokenHash: string): FederationMachineRecord | null;
  getMachine(machineId: string): FederationMachineRecord | null;
  listActiveMachines(): readonly FederationMachineRecord[];
  updateMachinePresence(input: {
    readonly machineId: string;
    readonly label?: string;
    readonly hostname?: string;
    readonly platform?: string;
    readonly endpoints?: readonly PeerEndpointCandidate[];
    readonly lastSeenAt: string;
  }): void;
  touchMachineLastSeen(machineId: string, lastSeenAt: string): void;
  revokeMachine(machineId: string, nowIso: string): boolean;

  getMachineIdentityOverlay(machineId: string): FederationMachineIdentityOverlay | null;
  listMachineIdentityOverlays(): ReadonlyMap<string, FederationMachineIdentityOverlay>;
  upsertMachineIdentityOverlay(input: {
    readonly machineId: string;
    readonly customLabel?: string | null;
    readonly alias?: string | null;
    readonly updatedAt: string;
  }): FederationMachineIdentityOverlay;

  saveSnapshot(input: {
    readonly machineId: string;
    readonly snapshotJson: string;
    readonly byteSize: number;
    readonly updatedAt: string;
  }): void;
  getSnapshot(machineId: string): FederationSnapshotRecord | null;
  listSnapshotMeta(): ReadonlyMap<string, FederationSnapshotMeta>;

  enqueueOutbox(item: {
    readonly itemId: string;
    readonly machineId: string;
    readonly kind: FederationOutboxKind;
    readonly payloadJson: string;
    readonly createdAt: string;
  }): FederationOutboxItem;
  listOutbox(machineId?: string): readonly FederationOutboxItem[];
  listQueuedOutbox(machineId: string): readonly FederationOutboxItem[];
  countQueuedOutboxByMachine(): ReadonlyMap<string, number>;
  markOutboxDelivered(itemId: string, deliveredAt: string): void;
  markOutboxFailed(itemId: string, errorMessage: string): void;

  getTrafficMonthly(monthKey: string, nowIso: string): FederationTrafficMonthly;
  updateTrafficLimits(input: {
    readonly monthKey: string;
    readonly nowIso: string;
    readonly softSingleLimitBytes?: number;
    readonly hardMonthlyLimitBytes?: number;
  }): FederationTrafficMonthly;
  addTrafficBytes(input: {
    readonly monthKey: string;
    readonly nowIso: string;
    readonly relayApiBytes?: number;
    readonly relayTransferBytes?: number;
    readonly p2pTransferBytes?: number;
  }): FederationTrafficMonthly;

  recordTransfer(record: FederationTransferRecord): FederationTransferRecord;
  listTransfers(limit?: number): readonly FederationTransferRecord[];
}

interface EnrollmentRow {
  readonly enrollment_id: string;
  readonly token_hash: string;
  readonly label_hint: string | null;
  readonly expires_at: string;
  readonly consumed_machine_id: string | null;
  readonly consumed_at: string | null;
  readonly created_at: string;
}

interface MachineRow {
  readonly machine_id: string;
  readonly label: string;
  readonly hostname: string;
  readonly platform: string;
  readonly token_hash: string;
  readonly endpoints_json: string;
  readonly created_at: string;
  readonly last_seen_at: string;
  readonly revoked_at: string | null;
}

interface SnapshotRow {
  readonly machine_id: string;
  readonly snapshot_json: string;
  readonly byte_size: number;
  readonly updated_at: string;
}

interface OutboxRow {
  readonly item_id: string;
  readonly machine_id: string;
  readonly kind: FederationOutboxKind;
  readonly payload_json: string;
  readonly status: FederationOutboxStatus;
  readonly error_message: string | null;
  readonly created_at: string;
  readonly delivered_at: string | null;
}

interface TrafficRow {
  readonly month_key: string;
  readonly relay_api_bytes: number;
  readonly relay_transfer_bytes: number;
  readonly p2p_transfer_bytes: number;
  readonly soft_single_limit_bytes: number;
  readonly hard_monthly_limit_bytes: number;
  readonly updated_at: string;
}

interface MachineIdentityOverlayRow {
  readonly machine_id: string;
  readonly custom_label: string | null;
  readonly alias: string | null;
  readonly updated_at: string;
}

interface TransferRow {
  readonly transfer_id: string;
  readonly from_machine_id: string;
  readonly from_machine_label: string;
  readonly to_machine_id: string;
  readonly to_machine_label: string;
  readonly file_name: string;
  readonly size_bytes: number;
  readonly sha256: string;
  readonly route_used: TransferRouteUsed;
  readonly saved_path: string | null;
  readonly status: 'completed' | 'failed';
  readonly created_at: string;
}

function mapEnrollment(row: EnrollmentRow): FederationEnrollmentRecord {
  return {
    enrollmentId: row.enrollment_id,
    tokenHash: row.token_hash,
    labelHint: row.label_hint,
    expiresAt: row.expires_at,
    consumedMachineId: row.consumed_machine_id,
    consumedAt: row.consumed_at,
    createdAt: row.created_at
  };
}

function parseEndpointsJson(raw: string): readonly PeerEndpointCandidate[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as PeerEndpointCandidate[]) : [];
  } catch {
    return [];
  }
}

function mapMachine(row: MachineRow): FederationMachineRecord {
  return {
    machineId: row.machine_id,
    label: row.label,
    hostname: row.hostname,
    platform: row.platform,
    tokenHash: row.token_hash,
    endpoints: parseEndpointsJson(row.endpoints_json),
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at,
    revokedAt: row.revoked_at
  };
}

function mapMachineIdentityOverlay(
  row: MachineIdentityOverlayRow
): FederationMachineIdentityOverlay {
  return {
    machineId: row.machine_id,
    customLabel: row.custom_label,
    alias: row.alias,
    updatedAt: row.updated_at
  };
}

function mapOutbox(row: OutboxRow): FederationOutboxItem {
  return {
    itemId: row.item_id,
    machineId: row.machine_id,
    kind: row.kind,
    payload: JSON.parse(row.payload_json) as FederationOutboxPayload,
    status: row.status,
    errorMessage: row.error_message,
    createdAt: row.created_at,
    deliveredAt: row.delivered_at
  };
}

function mapTraffic(row: TrafficRow): FederationTrafficMonthly {
  return {
    monthKey: row.month_key,
    relayApiBytes: row.relay_api_bytes,
    relayTransferBytes: row.relay_transfer_bytes,
    relayTotalBytes: row.relay_api_bytes + row.relay_transfer_bytes,
    p2pTransferBytes: row.p2p_transfer_bytes,
    softSingleLimitBytes: row.soft_single_limit_bytes,
    hardMonthlyLimitBytes: row.hard_monthly_limit_bytes,
    updatedAt: row.updated_at
  };
}

function mapTransfer(row: TransferRow): FederationTransferRecord {
  return {
    transferId: row.transfer_id,
    fromMachineId: row.from_machine_id,
    fromMachineLabel: row.from_machine_label,
    toMachineId: row.to_machine_id,
    toMachineLabel: row.to_machine_label,
    fileName: row.file_name,
    sizeBytes: row.size_bytes,
    sha256: row.sha256,
    routeUsed: row.route_used,
    savedPath: row.saved_path,
    status: row.status,
    createdAt: row.created_at
  };
}

export class SqliteFederationStore implements FederationStore {
  readonly #db: Database.Database;

  constructor(db: Database.Database) {
    this.#db = db;
  }

  createEnrollment(input: {
    readonly enrollmentId: string;
    readonly tokenHash: string;
    readonly labelHint: string | null;
    readonly expiresAt: string;
    readonly createdAt: string;
    readonly pruneExpiredBefore: string;
  }): FederationEnrollmentRecord {
    return this.#db.transaction(() => {
      this.#db
        .prepare(`DELETE FROM server_federation_enrollments WHERE expires_at < ?`)
        .run(input.pruneExpiredBefore);

      this.#db
        .prepare(
          `INSERT INTO server_federation_enrollments (
            enrollment_id,
            token_hash,
            label_hint,
            expires_at,
            consumed_machine_id,
            consumed_at,
            created_at
          ) VALUES (?, ?, ?, ?, NULL, NULL, ?)`
        )
        .run(
          input.enrollmentId,
          input.tokenHash,
          input.labelHint,
          input.expiresAt,
          input.createdAt
        );

      const row = this.#db
        .prepare(
          `SELECT enrollment_id, token_hash, label_hint, expires_at, consumed_machine_id, consumed_at, created_at
           FROM server_federation_enrollments
           WHERE enrollment_id = ?`
        )
        .get(input.enrollmentId) as EnrollmentRow;
      return mapEnrollment(row);
    })();
  }

  claimEnrollment(input: ClaimEnrollmentInput): FederationMachineRecord | null {
    const tokenHash = sha256Hex(input.enrollmentToken.trim());
    const run = this.#db.transaction(() => {
      const candidates = this.#db
        .prepare(
          `SELECT enrollment_id, token_hash, label_hint, expires_at, consumed_machine_id, consumed_at, created_at
           FROM server_federation_enrollments
           WHERE consumed_at IS NULL AND expires_at > ?
           ORDER BY created_at DESC`
        )
        .all(input.nowIso) as EnrollmentRow[];

      let matched: EnrollmentRow | undefined;
      for (const candidate of candidates) {
        if (timingSafeHexEqual(candidate.token_hash, tokenHash) && matched === undefined) {
          matched = candidate;
        }
      }
      if (matched === undefined) return null;

      const consumed = this.#db
        .prepare(
          `UPDATE server_federation_enrollments
           SET consumed_at = ?, consumed_machine_id = ?
           WHERE enrollment_id = ? AND consumed_at IS NULL AND expires_at > ?`
        )
        .run(input.nowIso, input.machineId, matched.enrollment_id, input.nowIso);
      if (consumed.changes !== 1) return null;

      const resolvedLabel = input.label.trim() || matched.label_hint || input.hostname || input.machineId;
      this.#db
        .prepare(
          `INSERT INTO server_federation_machines (
            machine_id,
            label,
            hostname,
            platform,
            token_hash,
            endpoints_json,
            created_at,
            last_seen_at,
            revoked_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)
          ON CONFLICT(machine_id) DO UPDATE SET
            label = excluded.label,
            hostname = excluded.hostname,
            platform = excluded.platform,
            token_hash = excluded.token_hash,
            endpoints_json = excluded.endpoints_json,
            last_seen_at = excluded.last_seen_at,
            revoked_at = NULL`
        )
        .run(
          input.machineId,
          resolvedLabel,
          input.hostname,
          input.platform,
          input.machineTokenHash,
          JSON.stringify(input.endpoints),
          input.nowIso,
          input.nowIso
        );

      const row = this.#db
        .prepare(
          `SELECT machine_id, label, hostname, platform, token_hash, endpoints_json, created_at, last_seen_at, revoked_at
           FROM server_federation_machines
           WHERE machine_id = ?`
        )
        .get(input.machineId) as MachineRow;
      return mapMachine(row);
    });
    return run.immediate();
  }

  findActiveMachineByTokenHash(tokenHash: string): FederationMachineRecord | null {
    const row = this.#db
      .prepare(
        `SELECT machine_id, label, hostname, platform, token_hash, endpoints_json, created_at, last_seen_at, revoked_at
         FROM server_federation_machines
         WHERE token_hash = ? AND revoked_at IS NULL`
      )
      .get(tokenHash) as MachineRow | undefined;
    if (row === undefined || !timingSafeHexEqual(row.token_hash, tokenHash)) {
      return null;
    }
    return mapMachine(row);
  }

  getMachine(machineId: string): FederationMachineRecord | null {
    const row = this.#db
      .prepare(
        `SELECT machine_id, label, hostname, platform, token_hash, endpoints_json, created_at, last_seen_at, revoked_at
         FROM server_federation_machines
         WHERE machine_id = ?`
      )
      .get(machineId) as MachineRow | undefined;
    return row === undefined ? null : mapMachine(row);
  }

  listActiveMachines(): readonly FederationMachineRecord[] {
    const rows = this.#db
      .prepare(
        `SELECT machine_id, label, hostname, platform, token_hash, endpoints_json, created_at, last_seen_at, revoked_at
         FROM server_federation_machines
         WHERE revoked_at IS NULL
         ORDER BY created_at ASC`
      )
      .all() as MachineRow[];
    return rows.map(mapMachine);
  }

  updateMachinePresence(input: {
    readonly machineId: string;
    readonly label?: string;
    readonly hostname?: string;
    readonly platform?: string;
    readonly endpoints?: readonly PeerEndpointCandidate[];
    readonly lastSeenAt: string;
  }): void {
    this.#db.transaction(() => {
      const current = this.getMachine(input.machineId);
      if (current === null || current.revokedAt !== null) return;
      this.#db
        .prepare(
          `UPDATE server_federation_machines
           SET label = ?, hostname = ?, platform = ?, endpoints_json = ?, last_seen_at = ?
           WHERE machine_id = ? AND revoked_at IS NULL`
        )
        .run(
          input.label ?? current.label,
          input.hostname ?? current.hostname,
          input.platform ?? current.platform,
          input.endpoints === undefined ? JSON.stringify(current.endpoints) : JSON.stringify(input.endpoints),
          input.lastSeenAt,
          input.machineId
        );
    })();
  }

  touchMachineLastSeen(machineId: string, lastSeenAt: string): void {
    this.#db
      .prepare(
        `UPDATE server_federation_machines
         SET last_seen_at = ?
         WHERE machine_id = ? AND revoked_at IS NULL`
      )
      .run(lastSeenAt, machineId);
  }

  revokeMachine(machineId: string, nowIso: string): boolean {
    const result = this.#db
      .prepare(
        `UPDATE server_federation_machines
         SET revoked_at = COALESCE(revoked_at, ?)
         WHERE machine_id = ? AND revoked_at IS NULL`
      )
      .run(nowIso, machineId);
    return result.changes > 0;
  }

  getMachineIdentityOverlay(machineId: string): FederationMachineIdentityOverlay | null {
    const row = this.#db
      .prepare(
        `SELECT machine_id, custom_label, alias, updated_at
         FROM server_federation_machine_aliases
         WHERE machine_id = ?`
      )
      .get(machineId) as MachineIdentityOverlayRow | undefined;
    return row === undefined ? null : mapMachineIdentityOverlay(row);
  }

  listMachineIdentityOverlays(): ReadonlyMap<string, FederationMachineIdentityOverlay> {
    const rows = this.#db
      .prepare(
        `SELECT machine_id, custom_label, alias, updated_at
         FROM server_federation_machine_aliases`
      )
      .all() as MachineIdentityOverlayRow[];
    const map = new Map<string, FederationMachineIdentityOverlay>();
    for (const row of rows) {
      map.set(row.machine_id, mapMachineIdentityOverlay(row));
    }
    return map;
  }

  upsertMachineIdentityOverlay(input: {
    readonly machineId: string;
    readonly customLabel?: string | null;
    readonly alias?: string | null;
    readonly updatedAt: string;
  }): FederationMachineIdentityOverlay {
    const existing = this.getMachineIdentityOverlay(input.machineId);
    const nextCustomLabel =
      input.customLabel === undefined ? existing?.customLabel ?? null : input.customLabel;
    const nextAlias = input.alias === undefined ? existing?.alias ?? null : input.alias;
    this.#db
      .prepare(
        `INSERT INTO server_federation_machine_aliases (
          machine_id, custom_label, alias, updated_at
        ) VALUES (?, ?, ?, ?)
        ON CONFLICT(machine_id) DO UPDATE SET
          custom_label = excluded.custom_label,
          alias = excluded.alias,
          updated_at = excluded.updated_at`
      )
      .run(input.machineId, nextCustomLabel, nextAlias, input.updatedAt);
    const saved = this.getMachineIdentityOverlay(input.machineId);
    if (saved === null) {
      return {
        machineId: input.machineId,
        customLabel: nextCustomLabel,
        alias: nextAlias,
        updatedAt: input.updatedAt
      };
    }
    return saved;
  }

  saveSnapshot(input: {
    readonly machineId: string;
    readonly snapshotJson: string;
    readonly byteSize: number;
    readonly updatedAt: string;
  }): void {
    this.#db
      .prepare(
        `INSERT INTO server_federation_snapshots (
          machine_id, snapshot_json, byte_size, updated_at
        ) VALUES (?, ?, ?, ?)
        ON CONFLICT(machine_id) DO UPDATE SET
          snapshot_json = excluded.snapshot_json,
          byte_size = excluded.byte_size,
          updated_at = excluded.updated_at`
      )
      .run(input.machineId, input.snapshotJson, input.byteSize, input.updatedAt);
  }

  getSnapshot(machineId: string): FederationSnapshotRecord | null {
    const row = this.#db
      .prepare(
        `SELECT machine_id, snapshot_json, byte_size, updated_at
         FROM server_federation_snapshots
         WHERE machine_id = ?`
      )
      .get(machineId) as SnapshotRow | undefined;
    if (row === undefined) return null;
    try {
      return {
        machineId: row.machine_id,
        snapshot: JSON.parse(row.snapshot_json) as FederationMachineSnapshot,
        byteSize: row.byte_size,
        updatedAt: row.updated_at
      };
    } catch {
      return null;
    }
  }

  listSnapshotMeta(): ReadonlyMap<string, FederationSnapshotMeta> {
    const rows = this.#db
      .prepare(`SELECT machine_id, byte_size, updated_at FROM server_federation_snapshots`)
      .all() as Array<{ readonly machine_id: string; readonly byte_size: number; readonly updated_at: string }>;
    const map = new Map<string, FederationSnapshotMeta>();
    for (const row of rows) {
      map.set(row.machine_id, {
        machineId: row.machine_id,
        byteSize: row.byte_size,
        updatedAt: row.updated_at
      });
    }
    return map;
  }

  enqueueOutbox(item: {
    readonly itemId: string;
    readonly machineId: string;
    readonly kind: FederationOutboxKind;
    readonly payloadJson: string;
    readonly createdAt: string;
  }): FederationOutboxItem {
    this.#db
      .prepare(
        `INSERT INTO server_federation_outbox (
          item_id, machine_id, kind, payload_json, status, error_message, created_at, delivered_at
        ) VALUES (?, ?, ?, ?, 'queued', NULL, ?, NULL)`
      )
      .run(item.itemId, item.machineId, item.kind, item.payloadJson, item.createdAt);

    const row = this.#db
      .prepare(
        `SELECT item_id, machine_id, kind, payload_json, status, error_message, created_at, delivered_at
         FROM server_federation_outbox
         WHERE item_id = ?`
      )
      .get(item.itemId) as OutboxRow;
    return mapOutbox(row);
  }

  listOutbox(machineId?: string): readonly FederationOutboxItem[] {
    const rows = (
      machineId !== undefined
        ? this.#db
            .prepare(
              `SELECT item_id, machine_id, kind, payload_json, status, error_message, created_at, delivered_at
               FROM server_federation_outbox
               WHERE machine_id = ?
               ORDER BY created_at ASC, rowid ASC`
            )
            .all(machineId)
        : this.#db
            .prepare(
              `SELECT item_id, machine_id, kind, payload_json, status, error_message, created_at, delivered_at
               FROM server_federation_outbox
               ORDER BY created_at ASC, rowid ASC`
            )
            .all()
    ) as OutboxRow[];
    return rows.map(mapOutbox);
  }

  listQueuedOutbox(machineId: string): readonly FederationOutboxItem[] {
    const rows = this.#db
      .prepare(
        `SELECT item_id, machine_id, kind, payload_json, status, error_message, created_at, delivered_at
         FROM server_federation_outbox
         WHERE machine_id = ? AND status = 'queued'
         ORDER BY created_at ASC, rowid ASC`
      )
      .all(machineId) as OutboxRow[];
    return rows.map(mapOutbox);
  }

  countQueuedOutboxByMachine(): ReadonlyMap<string, number> {
    const rows = this.#db
      .prepare(
        `SELECT machine_id, COUNT(*) AS cnt
         FROM server_federation_outbox
         WHERE status = 'queued'
         GROUP BY machine_id`
      )
      .all() as Array<{ readonly machine_id: string; readonly cnt: number }>;
    const map = new Map<string, number>();
    for (const row of rows) {
      map.set(row.machine_id, row.cnt);
    }
    return map;
  }

  markOutboxDelivered(itemId: string, deliveredAt: string): void {
    this.#db
      .prepare(
        `UPDATE server_federation_outbox
         SET status = 'delivered', error_message = NULL, delivered_at = ?
         WHERE item_id = ? AND status = 'queued'`
      )
      .run(deliveredAt, itemId);
  }

  markOutboxFailed(itemId: string, errorMessage: string): void {
    this.#db
      .prepare(
        `UPDATE server_federation_outbox
         SET status = 'failed', error_message = ?
         WHERE item_id = ? AND status = 'queued'`
      )
      .run(errorMessage.slice(0, 500), itemId);
  }

  #ensureMonthRow(monthKey: string, nowIso: string): TrafficRow {
    const existing = this.#db
      .prepare(
        `SELECT month_key, relay_api_bytes, relay_transfer_bytes, p2p_transfer_bytes,
                soft_single_limit_bytes, hard_monthly_limit_bytes, updated_at
         FROM server_federation_traffic_monthly
         WHERE month_key = ?`
      )
      .get(monthKey) as TrafficRow | undefined;
    if (existing !== undefined) return existing;

    const latest = this.#db
      .prepare(
        `SELECT soft_single_limit_bytes, hard_monthly_limit_bytes
         FROM server_federation_traffic_monthly
         ORDER BY month_key DESC
         LIMIT 1`
      )
      .get() as
      | { readonly soft_single_limit_bytes: number; readonly hard_monthly_limit_bytes: number }
      | undefined;

    const soft = latest?.soft_single_limit_bytes ?? DEFAULT_SOFT_SINGLE_LIMIT_BYTES;
    const hard = latest?.hard_monthly_limit_bytes ?? DEFAULT_HARD_MONTHLY_LIMIT_BYTES;

    this.#db
      .prepare(
        `INSERT OR IGNORE INTO server_federation_traffic_monthly (
          month_key, relay_api_bytes, relay_transfer_bytes, p2p_transfer_bytes,
          soft_single_limit_bytes, hard_monthly_limit_bytes, updated_at
        ) VALUES (?, 0, 0, 0, ?, ?, ?)`
      )
      .run(monthKey, soft, hard, nowIso);

    return this.#db
      .prepare(
        `SELECT month_key, relay_api_bytes, relay_transfer_bytes, p2p_transfer_bytes,
                soft_single_limit_bytes, hard_monthly_limit_bytes, updated_at
         FROM server_federation_traffic_monthly
         WHERE month_key = ?`
      )
      .get(monthKey) as TrafficRow;
  }

  getTrafficMonthly(monthKey: string, nowIso: string): FederationTrafficMonthly {
    return this.#db.transaction(() => mapTraffic(this.#ensureMonthRow(monthKey, nowIso)))();
  }

  updateTrafficLimits(input: {
    readonly monthKey: string;
    readonly nowIso: string;
    readonly softSingleLimitBytes?: number;
    readonly hardMonthlyLimitBytes?: number;
  }): FederationTrafficMonthly {
    return this.#db.transaction(() => {
      const current = this.#ensureMonthRow(input.monthKey, input.nowIso);
      const nextSoft = input.softSingleLimitBytes ?? current.soft_single_limit_bytes;
      const nextHard = input.hardMonthlyLimitBytes ?? current.hard_monthly_limit_bytes;
      this.#db
        .prepare(
          `UPDATE server_federation_traffic_monthly
           SET soft_single_limit_bytes = ?, hard_monthly_limit_bytes = ?, updated_at = ?
           WHERE month_key = ?`
        )
        .run(nextSoft, nextHard, input.nowIso, input.monthKey);
      return mapTraffic(this.#ensureMonthRow(input.monthKey, input.nowIso));
    })();
  }

  addTrafficBytes(input: {
    readonly monthKey: string;
    readonly nowIso: string;
    readonly relayApiBytes?: number;
    readonly relayTransferBytes?: number;
    readonly p2pTransferBytes?: number;
  }): FederationTrafficMonthly {
    return this.#db.transaction(() => {
      this.#ensureMonthRow(input.monthKey, input.nowIso);
      const apiDelta = Math.max(0, Math.trunc(input.relayApiBytes ?? 0));
      const relayDelta = Math.max(0, Math.trunc(input.relayTransferBytes ?? 0));
      const p2pDelta = Math.max(0, Math.trunc(input.p2pTransferBytes ?? 0));
      if (apiDelta > 0 || relayDelta > 0 || p2pDelta > 0) {
        this.#db
          .prepare(
            `UPDATE server_federation_traffic_monthly
             SET relay_api_bytes = relay_api_bytes + ?,
                 relay_transfer_bytes = relay_transfer_bytes + ?,
                 p2p_transfer_bytes = p2p_transfer_bytes + ?,
                 updated_at = ?
             WHERE month_key = ?`
          )
          .run(apiDelta, relayDelta, p2pDelta, input.nowIso, input.monthKey);
      }
      return mapTraffic(this.#ensureMonthRow(input.monthKey, input.nowIso));
    })();
  }

  recordTransfer(record: FederationTransferRecord): FederationTransferRecord {
    this.#db
      .prepare(
        `INSERT INTO server_federation_transfers (
          transfer_id, from_machine_id, from_machine_label, to_machine_id, to_machine_label,
          file_name, size_bytes, sha256, route_used, saved_path, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        record.transferId,
        record.fromMachineId,
        record.fromMachineLabel,
        record.toMachineId,
        record.toMachineLabel,
        record.fileName,
        record.sizeBytes,
        record.sha256,
        record.routeUsed,
        record.savedPath,
        record.status,
        record.createdAt
      );
    return record;
  }

  listTransfers(limit = 100): readonly FederationTransferRecord[] {
    const bounded = Math.min(Math.max(Math.trunc(limit), 1), 500);
    const rows = this.#db
      .prepare(
        `SELECT transfer_id, from_machine_id, from_machine_label, to_machine_id, to_machine_label,
                file_name, size_bytes, sha256, route_used, saved_path, status, created_at
         FROM server_federation_transfers
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?`
      )
      .all(bounded) as TransferRow[];
    return rows.map(mapTransfer);
  }
}
