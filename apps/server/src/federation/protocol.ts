import { createHash } from 'node:crypto';
import type { Socket } from 'node:net';

import type {
  DirectTransferRoute,
  PeerEndpointCandidate
} from './transport.js';

export const FEDERATION_PROTOCOL_VERSION = 1 as const;
export const FEDERATION_UPGRADE_PROTOCOL = 'sidera-federation/1';
export const MAX_FRAME_HEADER_BYTES = 2 * 1024 * 1024;
export const MAX_FRAME_PAYLOAD_BYTES = 16 * 1024 * 1024;
export const MAX_SNAPSHOT_BYTES = 1024 * 1024;
export const FEDERATION_HOP_TOKEN_HEADER = 'x-sidera-federated-hop-token';

export type FederatedAuthMode = 'local_loopback' | 'paired_device';

export interface FederationMachineSnapshot {
  readonly version: 1;
  readonly syncedAt: string;
  readonly chats: readonly unknown[];
  readonly recordsByChatId: Readonly<Record<string, readonly unknown[]>>;
  readonly roles: readonly unknown[];
  readonly configs: readonly unknown[];
  readonly runtimes: {
    readonly data: readonly unknown[];
    readonly preferences: Readonly<Record<string, unknown>>;
  };
  readonly resources: readonly unknown[];
  readonly memoryConnections?: readonly unknown[];
  readonly taskSpaceSummaries: readonly unknown[];
  readonly taskSpaceBoards: Readonly<Record<string, unknown>>;
  readonly peerBindings: Readonly<Record<string, unknown>>;
  readonly workspacesByChatId?: Readonly<Record<string, unknown>>;
}

export interface PortableSkillPackageBundle {
  readonly sourceResourceId: string;
  readonly name: string;
  readonly skillSlug: string;
  readonly description: string;
  readonly packageHash: string;
  readonly packageInput: {
    readonly format: 'sidera-skill-v1';
    readonly files: readonly {
      readonly path: string;
      readonly encoding: 'utf8' | 'base64';
      readonly content: string;
    }[];
  };
}

export interface PortableRoleBundle {
  readonly sourceRoleId: string;
  readonly name: string;
  readonly description: string;
  readonly instructions: string;
  readonly avatar?: string;
  readonly permissionMode?: string;
  readonly boundSkillSlugs: readonly string[];
}

export interface PortableCatalogBundle {
  readonly skills: readonly PortableSkillPackageBundle[];
  readonly roles: readonly PortableRoleBundle[];
}

export type DistributionMode = 'create_only' | 'overwrite_confirmed';
export type DistributionAssetKind = 'role' | 'skill';

export interface DistributableBoundSkill {
  readonly skillSlug: string;
  readonly name: string;
  readonly description: string;
  readonly packageHash: string | null;
  readonly distributable: boolean;
  readonly package?: PortableSkillPackageBundle;
}

export interface DistributableAssetExport {
  readonly kind: DistributionAssetKind;
  readonly sourceId: string;
  readonly fingerprint: string;
  readonly role?: PortableRoleBundle;
  readonly skill?: PortableSkillPackageBundle;
  readonly boundSkills: readonly DistributableBoundSkill[];
}

export interface AssetApplyRequest {
  readonly kind: DistributionAssetKind;
  readonly sourceFingerprint: string;
  readonly mode: DistributionMode;
  readonly includeBoundSkills: boolean;
  readonly role?: PortableRoleBundle;
  readonly skill?: PortableSkillPackageBundle;
  readonly boundSkills: readonly DistributableBoundSkill[];
}

export interface AssetApplyOutcome {
  readonly status: 'installed' | 'updated' | 'already_identical' | 'conflict_exists';
  readonly targetObjectId: string | null;
  readonly existingObjectId?: string;
  readonly existingFingerprint?: string;
  readonly warnings: readonly string[];
  readonly message?: string;
}

export interface DistributionTargetResult {
  readonly machineId: string;
  readonly status:
    | 'installed'
    | 'updated'
    | 'already_identical'
    | 'conflict_exists'
    | 'skipped_offline'
    | 'error';
  readonly targetObjectId?: string;
  readonly existingObjectId?: string;
  readonly existingFingerprint?: string;
  readonly warnings?: readonly string[];
  readonly message?: string;
}

export interface CatalogDistributeResult {
  readonly sourceFingerprint: string;
  readonly results: readonly DistributionTargetResult[];
}

export interface FederationPanorama {
  readonly generatedAt: string;
  readonly selfMachineId: string;
  readonly isFederated: boolean;
  readonly machines: readonly PanoramaMachine[];
  readonly roleAssets: readonly PanoramaRoleAsset[];
  readonly skillAssets: readonly PanoramaSkillAsset[];
}

export interface PanoramaMachine {
  readonly machineId: string;
  readonly label: string;
  readonly alias: string | null;
  readonly hostname: string;
  readonly platform: string;
  readonly isSelf: boolean;
  readonly online: boolean;
  readonly reachability: 'local' | 'online' | 'offline_snapshot' | 'unreachable_unknown';
  readonly snapshotUpdatedAt: string | null;
  readonly lastSeenAt: string | null;
  readonly queuedOutboxCount: number;
  readonly counts: {
    readonly needsMeCount: number;
    readonly runningChatCount: number;
    readonly projectCount: number;
    readonly chatCount: number;
    readonly runtimeUpdateCount: number | null;
    readonly runtimeIssueCount: number;
    readonly connectionIssueCount: number | null;
  };
  readonly projects: readonly {
    readonly projectKey: string;
    readonly directory: string;
    readonly displayName: string;
    readonly activeDemandCount: number;
    readonly needsMeCount: number;
    readonly updatedAt: string | null;
  }[];
  readonly chats: readonly {
    readonly chatId: string;
    readonly title: string;
    readonly roleId: string | null;
    readonly directory: string | null;
    readonly topic: string | null;
    readonly subtopic: string | null;
    readonly branch: string | null;
    readonly repoRoot: string | null;
    readonly isWorktree: boolean;
    readonly pinnedAt: string | null;
    readonly status: string;
    readonly runState: string | null;
    readonly isRunning: boolean;
    readonly needsAttention: boolean;
    readonly updatedAt: string;
  }[];
  readonly runtimesSummary: {
    readonly totalCount: number;
    readonly availableCount: number;
    readonly issueCount: number;
    readonly updatableCount: number | null;
  };
  readonly connectionsSummary: {
    readonly mcpCount: number;
    readonly mcpIssueCount: number;
    readonly credentialCount: number | null;
    readonly memoryCount: number | null;
    readonly hasFullVisibility: boolean;
  };
}

export interface PanoramaRoleAsset {
  readonly assetKey: string;
  readonly name: string;
  readonly description: string;
  readonly avatar: string | null;
  readonly ephemeral: boolean;
  readonly installedCount: number;
  readonly applicableCount: number;
  readonly unknownMachineIds: readonly string[];
  readonly hasVariantDiff: boolean;
  readonly activeSessionCount: number;
  readonly instances: readonly {
    readonly machineId: string;
    readonly roleId: string;
    readonly name: string;
    readonly definitionFingerprint: string;
    readonly runtimeLabel: string | null;
    readonly missingSkillCount: number;
    readonly activeSessionCount: number;
    readonly archived: boolean;
    readonly isSnapshot: boolean;
    readonly updatedAt: string;
  }[];
}

export interface PanoramaSkillAsset {
  readonly assetKey: string;
  readonly skillSlug: string;
  readonly name: string;
  readonly description: string;
  readonly installedCount: number;
  readonly applicableCount: number;
  readonly unknownMachineIds: readonly string[];
  readonly hasVariantDiff: boolean;
  readonly instances: readonly {
    readonly machineId: string;
    readonly resourceId: string;
    readonly name: string;
    readonly skillSlug: string;
    readonly packageHash: string | null;
    readonly sourceKind: string | null;
    readonly enabled: boolean;
    readonly distributable: boolean;
    readonly archived: boolean;
    readonly isSnapshot: boolean;
    readonly updatedAt: string;
  }[];
}

export function sanitizeFederationLabel(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = value
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 64);
  return cleaned === '' ? null : cleaned;
}

export function sanitizeFederationAlias(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = value
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 16);
  return cleaned === '' ? null : cleaned;
}

export function normalizeRoleNameForAsset(name: string): string {
  return name.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');
}

export function normalizeSkillSlugForAsset(value: string): string {
  return value
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
    .replace(/-+$/g, '');
}

export function computeRoleDefinitionFingerprint(input: {
  readonly name: string;
  readonly description: string;
  readonly instructions: string;
  readonly avatar?: string | null | undefined;
  readonly permissionMode?: string | null | undefined;
  readonly boundSkillSlugs: readonly string[];
}): string {
  const canonical = {
    name: normalizeRoleNameForAsset(input.name),
    description: input.description.trim(),
    instructions: input.instructions.trim(),
    avatar: input.avatar ?? null,
    permissionMode: input.permissionMode ?? null,
    boundSkillSlugs: [...new Set(input.boundSkillSlugs)].sort()
  };
  return createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex');
}

export type FederationFrame =
  | {
      readonly type: 'hello';
      readonly protocolVersion: typeof FEDERATION_PROTOCOL_VERSION;
      readonly machineId: string;
      readonly label: string;
      readonly hostname: string;
      readonly platform: string;
      readonly endpoints: readonly PeerEndpointCandidate[];
      readonly alias?: string | null;
    }
  | {
      readonly type: 'hello_ack';
      readonly protocolVersion: typeof FEDERATION_PROTOCOL_VERSION;
      readonly hubMachineId: string;
      readonly hubMachineLabel: string;
      readonly p2pVerifyPublicKey: string;
    }
  | {
      readonly type: 'identity_update';
      readonly machineId: string;
      readonly label?: string;
      readonly alias?: string | null;
    }
  | {
      readonly type: 'panorama_sync';
      readonly panorama: FederationPanorama;
    }
  | {
      readonly type: 'endpoints_update';
      readonly endpoints: readonly PeerEndpointCandidate[];
    }
  | {
      readonly type: 'ping';
      readonly ts: number;
    }
  | {
      readonly type: 'pong';
      readonly ts: number;
    }
  | {
      readonly type: 'snapshot_push';
      readonly snapshot: FederationMachineSnapshot;
    }
  | {
      readonly type: 'http_req';
      readonly streamId: string;
      readonly method: string;
      readonly path: string;
      readonly headers: Readonly<Record<string, string | string[]>>;
      readonly authMode: FederatedAuthMode;
      readonly end: boolean;
      readonly payloadLength?: number;
      readonly hopCount?: number;
      readonly targetMachineId?: string;
    }
  | {
      readonly type: 'http_req_chunk';
      readonly streamId: string;
      readonly payloadLength: number;
    }
  | {
      readonly type: 'http_req_end';
      readonly streamId: string;
      readonly error?: string;
    }
  | {
      readonly type: 'http_res_head';
      readonly streamId: string;
      readonly statusCode: number;
      readonly headers: Readonly<Record<string, string | string[]>>;
      readonly isSse?: boolean;
    }
  | {
      readonly type: 'http_res_chunk';
      readonly streamId: string;
      readonly payloadLength: number;
    }
  | {
      readonly type: 'http_res_end';
      readonly streamId: string;
      readonly error?: string;
    }
  | {
      readonly type: 'http_abort';
      readonly streamId: string;
    }
  | {
      readonly type: 'transfer_prepare';
      readonly rpcId: string;
      readonly sourceChatId?: string;
      readonly sourcePath: string;
    }
  | {
      readonly type: 'transfer_prepare_res';
      readonly rpcId: string;
      readonly ok: true;
      readonly fileName: string;
      readonly sizeBytes: number;
      readonly sha256: string;
    }
  | {
      readonly type: 'transfer_prepare_res';
      readonly rpcId: string;
      readonly ok: false;
      readonly statusCode: number;
      readonly error: string;
      readonly message: string;
    }
  | {
      readonly type: 'transfer_push';
      readonly rpcId: string;
      readonly transferId: string;
      readonly toMachineId: string;
      readonly sourceChatId?: string;
      readonly sourcePath: string;
      readonly ticket: string;
      readonly candidates: readonly PeerEndpointCandidate[];
      readonly expectedSizeBytes: number;
      readonly expectedSha256: string;
    }
  | {
      readonly type: 'transfer_push_res';
      readonly rpcId: string;
      readonly ok: true;
      readonly routeUsed: DirectTransferRoute;
      readonly savedPath: string | null;
      readonly sizeBytes: number;
      readonly sha256: string;
    }
  | {
      readonly type: 'transfer_push_res';
      readonly rpcId: string;
      readonly ok: false;
      readonly statusCode: number;
      readonly error: string;
      readonly message: string;
      readonly p2pUnreachable?: boolean;
    }
  | {
      readonly type: 'transfer_relay_pull';
      readonly streamId: string;
      readonly sourceChatId?: string;
      readonly sourcePath: string;
      readonly expectedSizeBytes: number;
      readonly expectedSha256: string;
    }
  | {
      readonly type: 'catalog_export';
      readonly rpcId: string;
      readonly skillIds: readonly string[];
      readonly roleIds: readonly string[];
    }
  | {
      readonly type: 'catalog_export_res';
      readonly rpcId: string;
      readonly ok: true;
      readonly bundle: PortableCatalogBundle;
    }
  | {
      readonly type: 'catalog_export_res';
      readonly rpcId: string;
      readonly ok: false;
      readonly statusCode: number;
      readonly error: string;
      readonly message: string;
    }
  | {
      readonly type: 'catalog_import';
      readonly rpcId: string;
      readonly bundle: PortableCatalogBundle;
    }
  | {
      readonly type: 'catalog_import_res';
      readonly rpcId: string;
      readonly ok: true;
      readonly syncedSkills: number;
      readonly syncedRoles: number;
      readonly warnings: readonly string[];
    }
  | {
      readonly type: 'catalog_import_res';
      readonly rpcId: string;
      readonly ok: false;
      readonly statusCode: number;
      readonly error: string;
      readonly message: string;
    }
  | {
      readonly type: 'asset_export';
      readonly rpcId: string;
      readonly kind: DistributionAssetKind;
      readonly sourceId: string;
    }
  | {
      readonly type: 'asset_export_res';
      readonly rpcId: string;
      readonly ok: true;
      readonly asset: DistributableAssetExport;
    }
  | {
      readonly type: 'asset_export_res';
      readonly rpcId: string;
      readonly ok: false;
      readonly statusCode: number;
      readonly error: string;
      readonly message: string;
    }
  | {
      readonly type: 'asset_apply';
      readonly rpcId: string;
      readonly request: AssetApplyRequest;
    }
  | {
      readonly type: 'asset_apply_res';
      readonly rpcId: string;
      readonly ok: true;
      readonly result: AssetApplyOutcome;
    }
  | {
      readonly type: 'asset_apply_res';
      readonly rpcId: string;
      readonly ok: false;
      readonly statusCode: number;
      readonly error: string;
      readonly message: string;
    }
  | {
      readonly type: 'signal';
      readonly signalId: string;
      readonly fromMachineId?: string;
      readonly targetMachineId?: string;
      readonly kind: 'offer' | 'answer' | 'ice' | 'close';
      readonly payload: unknown;
    };

export function encodeFederationFrame(
  frame: FederationFrame,
  payload?: Uint8Array
): Buffer {
  const payloadBytes = payload !== undefined && payload.byteLength > 0 ? payload : undefined;
  const serialized =
    payloadBytes !== undefined
      ? JSON.stringify({ ...frame, payloadLength: payloadBytes.byteLength })
      : JSON.stringify(frame);
  const jsonBuf = Buffer.from(serialized, 'utf8');
  if (jsonBuf.byteLength > MAX_FRAME_HEADER_BYTES) {
    throw new Error(`Federation frame header exceeds ${MAX_FRAME_HEADER_BYTES} bytes.`);
  }
  const total = 4 + jsonBuf.byteLength + (payloadBytes?.byteLength ?? 0);
  const out = Buffer.allocUnsafe(total);
  out.writeUInt32BE(jsonBuf.byteLength, 0);
  jsonBuf.copy(out, 4);
  if (payloadBytes !== undefined) {
    Buffer.from(
      payloadBytes.buffer,
      payloadBytes.byteOffset,
      payloadBytes.byteLength
    ).copy(out, 4 + jsonBuf.byteLength);
  }
  return out;
}

export function writeFederationFrame(
  socket: Socket | undefined,
  frame: FederationFrame,
  payload?: Uint8Array
): boolean {
  if (socket === undefined || socket.destroyed || !socket.writable) return false;
  try {
    socket.write(encodeFederationFrame(frame, payload));
    return true;
  } catch {
    return false;
  }
}

export class FederationFrameDecoder {
  readonly #onFrame: (frame: FederationFrame, payload?: Buffer) => void;
  readonly #onError: (error: Error) => void;
  #buffer: Buffer = Buffer.alloc(0);
  #pendingHeaderLen: number | null = null;
  #pendingFrame: FederationFrame | null = null;
  #pendingPayloadLen = 0;

  constructor(
    onFrame: (frame: FederationFrame, payload?: Buffer) => void,
    onError: (error: Error) => void
  ) {
    this.#onFrame = onFrame;
    this.#onError = onError;
  }

  push(chunk: Buffer): void {
    if (chunk.byteLength === 0) return;
    this.#buffer =
      this.#buffer.byteLength === 0 ? chunk : Buffer.concat([this.#buffer, chunk]);

    try {
      for (;;) {
        if (this.#pendingFrame !== null) {
          if (this.#buffer.byteLength < this.#pendingPayloadLen) return;
          const payload = Buffer.from(this.#buffer.subarray(0, this.#pendingPayloadLen));
          this.#buffer = this.#buffer.subarray(this.#pendingPayloadLen);
          const frame = this.#pendingFrame;
          this.#pendingFrame = null;
          this.#pendingPayloadLen = 0;
          this.#onFrame(frame, payload);
          continue;
        }

        if (this.#pendingHeaderLen === null) {
          if (this.#buffer.byteLength < 4) return;
          const len = this.#buffer.readUInt32BE(0);
          if (len <= 0 || len > MAX_FRAME_HEADER_BYTES) {
            throw new Error(`Invalid federation frame header length: ${len}.`);
          }
          this.#pendingHeaderLen = len;
          this.#buffer = this.#buffer.subarray(4);
        }

        if (this.#buffer.byteLength < this.#pendingHeaderLen) return;
        const jsonSlice = this.#buffer.subarray(0, this.#pendingHeaderLen);
        this.#buffer = this.#buffer.subarray(this.#pendingHeaderLen);
        this.#pendingHeaderLen = null;

        const parsed = JSON.parse(jsonSlice.toString('utf8')) as unknown;
        if (
          typeof parsed !== 'object' ||
          parsed === null ||
          Array.isArray(parsed) ||
          typeof (parsed as { type?: unknown }).type !== 'string'
        ) {
          throw new Error('Federation frame must be a JSON object with a string type.');
        }

        const frame = parsed as FederationFrame & { payloadLength?: unknown };
        if (frame.payloadLength !== undefined) {
          if (
            typeof frame.payloadLength !== 'number' ||
            !Number.isInteger(frame.payloadLength) ||
            frame.payloadLength < 0 ||
            frame.payloadLength > MAX_FRAME_PAYLOAD_BYTES
          ) {
            throw new Error(`Invalid federation payloadLength: ${String(frame.payloadLength)}.`);
          }
          if (frame.payloadLength > 0) {
            this.#pendingFrame = frame;
            this.#pendingPayloadLen = frame.payloadLength;
            continue;
          }
        }

        this.#onFrame(frame, undefined);
      }
    } catch (error) {
      this.#buffer = Buffer.alloc(0);
      this.#pendingHeaderLen = null;
      this.#pendingFrame = null;
      this.#pendingPayloadLen = 0;
      this.#onError(error instanceof Error ? error : new Error(String(error)));
    }
  }
}
