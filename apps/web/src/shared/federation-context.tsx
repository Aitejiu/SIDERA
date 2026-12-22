import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { api, setActiveMachineScope } from './core';
import { REMOTE_AUTH_REQUIRED_EVENT, usePageVisible } from './page-visibility';

export interface PeerEndpointCandidate {
  readonly kind: 'lan' | 'overlay_ip' | 'webrtc_ice' | 'hub_relay' | string;
  readonly url: string;
  readonly address?: string;
  readonly interface?: string;
}

export interface FederationMachine {
  readonly machineId: string;
  readonly label: string;
  readonly alias?: string | null;
  readonly hostname: string;
  readonly platform: string;
  readonly isSelf: boolean;
  readonly online: boolean;
  readonly hasSnapshot?: boolean;
  readonly snapshotUpdatedAt?: string | null;
  readonly lastSeenAt?: string | null;
  readonly queuedOutboxCount?: number;
  readonly endpoints?: readonly PeerEndpointCandidate[];
}

export interface FederationUplinkStatus {
  readonly configured: boolean;
  readonly enabled: boolean;
  readonly connected: boolean;
  readonly hubUrl?: string | null;
  readonly hubMachineId?: string | null;
  readonly hubMachineLabel?: string | null;
  readonly lastConnectedAt?: string | null;
  readonly lastError?: string | null;
}

export interface FederationTraffic {
  readonly monthKey: string;
  readonly relayApiBytes: number;
  readonly relayTransferBytes: number;
  readonly relayTotalBytes: number;
  readonly p2pTransferBytes: number;
  readonly softSingleLimitBytes: number;
  readonly hardMonthlyLimitBytes: number;
}

export interface FederationStatus {
  readonly self: FederationMachine;
  readonly uplink: FederationUplinkStatus;
  readonly machines: readonly FederationMachine[];
  readonly traffic: FederationTraffic;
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
  readonly routeUsed: 'lan_p2p' | 'overlay_p2p' | 'webrtc_p2p' | 'hub_relay' | string;
  readonly savedPath?: string | null;
  readonly status: string;
  readonly createdAt: string;
}

export interface FederationOutboxItem {
  readonly itemId: string;
  readonly machineId: string;
  readonly kind: 'chat_message' | 'demand_create';
  readonly payload: Record<string, any>;
  readonly status: 'queued' | 'delivered' | 'failed';
  readonly errorMessage?: string | null;
  readonly createdAt: string;
  readonly deliveredAt?: string | null;
}

export interface FederationEnrollment {
  readonly enrollmentId: string;
  readonly enrollmentToken: string;
  readonly expiresAt: string;
  readonly ttlSeconds: number;
}

export interface RelayConfirmationDetail {
  readonly code: string;
  readonly message: string;
  readonly sizeBytes?: number;
  readonly softSingleLimitBytes?: number;
  readonly relayTotalBytes?: number;
  readonly hardMonthlyLimitBytes?: number;
}

export type TransferOutcome =
  | { readonly kind: 'sent'; readonly transfer: FederationTransferRecord }
  | { readonly kind: 'confirm_relay'; readonly detail: RelayConfirmationDetail };

export interface QueueOutboxInput {
  readonly machineId: string;
  readonly kind: 'chat_message' | 'demand_create';
  readonly chatId?: string;
  readonly text?: string;
  readonly projectKey?: string;
  readonly title?: string;
  readonly summary?: string;
}

export type PanoramaReachability = 'local' | 'online' | 'offline_snapshot' | 'unreachable_unknown';

export interface PanoramaProject {
  readonly projectKey: string;
  readonly directory: string;
  readonly displayName: string;
  readonly activeDemandCount: number;
  readonly needsMeCount: number;
  readonly updatedAt: string | null;
}

export interface PanoramaChat {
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
}

export interface PanoramaMachine {
  readonly machineId: string;
  readonly label: string;
  readonly alias: string | null;
  readonly hostname: string;
  readonly platform: string;
  readonly isSelf: boolean;
  readonly online: boolean;
  readonly reachability: PanoramaReachability;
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
  readonly projects: readonly PanoramaProject[];
  readonly chats: readonly PanoramaChat[];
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

export interface PanoramaRoleInstance {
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
  readonly instances: readonly PanoramaRoleInstance[];
}

export interface PanoramaSkillInstance {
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
  readonly instances: readonly PanoramaSkillInstance[];
}

export interface FederationPanorama {
  readonly generatedAt: string;
  readonly selfMachineId: string;
  readonly isFederated: boolean;
  readonly machines: readonly PanoramaMachine[];
  readonly roleAssets: readonly PanoramaRoleAsset[];
  readonly skillAssets: readonly PanoramaSkillAsset[];
}

export type DistributionTargetStatus =
  | 'installed'
  | 'updated'
  | 'already_identical'
  | 'conflict_exists'
  | 'skipped_offline'
  | 'error'
  | string;

export interface DistributionTargetResult {
  readonly machineId: string;
  readonly status: DistributionTargetStatus;
  readonly targetObjectId?: string;
  readonly existingObjectId?: string;
  readonly existingFingerprint?: string;
  readonly message?: string;
  readonly warnings?: readonly string[];
}

export interface DistributeCatalogInput {
  readonly fromMachineId: string;
  readonly toMachineIds: readonly string[];
  readonly kind: 'role' | 'skill';
  readonly sourceId: string;
  readonly expectedFingerprint?: string;
  readonly mode: 'create_only' | 'overwrite_confirmed';
  readonly includeBoundSkills?: boolean;
}

export interface DistributeCatalogResult {
  readonly sourceFingerprint: string;
  readonly results: readonly DistributionTargetResult[];
}

export interface MachineDisplayPref {
  readonly label?: string;
  readonly alias?: string | null;
}

export interface MachineDisplayInfo {
  readonly machineId: string;
  readonly fullLabel: string;
  readonly headerLabel: string;
  readonly headLabel: string;
  readonly tailLabel: string;
  readonly shortLabel: string;
  readonly alias: string | null;
  readonly rawLabel: string;
  readonly hostname: string;
  readonly collisionCode: string;
  readonly hasCollision: boolean;
  readonly isLocalOverride: boolean;
}

export type RangeFilterSection = 'chats' | 'roles' | 'skills';

export interface RangeFilterState {
  readonly selectedMachineIds: readonly string[] | null;
  readonly quickActive: boolean;
}

export interface SystemsFilterState {
  readonly query: string;
  readonly onlyIssues: boolean;
  readonly onlyUpdatable: boolean;
}

export interface FallbackDbSnapshot {
  readonly chats?: readonly any[];
  readonly roles?: readonly any[];
  readonly res?: readonly any[];
  readonly rt?: readonly any[];
  readonly configs?: readonly any[];
  readonly keys?: readonly any[];
  readonly mem?: readonly any[];
  readonly summaries?: readonly any[];
}

export interface OpenScopedTargetExtra {
  readonly projectKey?: string;
  readonly seed?: Record<string, any>;
  readonly machineId?: string | null;
}

export interface FederationController {
  readonly supported: boolean;
  readonly ready: boolean;
  readonly isFederated: boolean;
  readonly status: FederationStatus | null;
  readonly panorama: FederationPanorama | null;
  readonly panoramaSupported: boolean;
  readonly panoramaSource: 'server' | 'fallback' | 'loading' | 'none';
  readonly machines: readonly FederationMachine[];
  readonly selfMachine: FederationMachine | null;
  readonly activeMachineId: string | null;
  readonly activeMachine: FederationMachine | null;
  readonly activeScopeKey: string;
  readonly activeScopeMachineId: string;
  readonly isRemoteMachine: boolean;
  readonly isOfflineSnapshot: boolean;
  readonly snapshotAt: string | null;
  readonly displayMap: ReadonlyMap<string, MachineDisplayInfo>;
  readonly localDisplayPrefs: Readonly<Record<string, MachineDisplayPref>>;
  readonly rangeFilters: Readonly<Record<RangeFilterSection, RangeFilterState>>;
  readonly systemsFilters: { readonly runtimes: SystemsFilterState; readonly connections: SystemsFilterState };
  readonly outbox: readonly FederationOutboxItem[];
  readonly transfers: readonly FederationTransferRecord[];
  readonly openModal: (initialTab?: number) => void;
  readonly reloadStatus: () => Promise<FederationStatus | null>;
  readonly reloadPanorama: () => Promise<FederationPanorama | null>;
  readonly schedulePanoramaRefresh: () => void;
  readonly selectMachine: (machineId: string | null, opts?: { readonly preserveRoute?: boolean }) => void;
  readonly openScopedTarget: (machineId: string | null, nextPath: string, extra?: OpenScopedTargetExtra) => void;
  readonly setRangeFilter: (section: RangeFilterSection, patch: Partial<RangeFilterState>) => void;
  readonly locateMachineInFilter: (section: RangeFilterSection, machineId: string) => void;
  readonly setSystemsFilter: (section: 'runtimes' | 'connections', patch: Partial<SystemsFilterState>) => void;
  readonly updateMachineDisplay: (
    machineId: string,
    patch: { readonly label?: string; readonly alias?: string | null }
  ) => Promise<{ readonly persisted: 'server' | 'local_browser'; readonly machine?: FederationMachine }>;
  readonly clearMachineDisplayPref: (machineId: string) => Promise<void>;
  readonly resetMachineDisplayName: (machineId: string) => Promise<void>;
  readonly distributeCatalog: (input: DistributeCatalogInput) => Promise<DistributeCatalogResult>;
  readonly loadOutbox: (machineId: string) => Promise<FederationOutboxItem[]>;
  readonly queueOutbox: (input: QueueOutboxInput) => Promise<FederationOutboxItem | null>;
  readonly createEnrollment: (input?: { readonly labelHint?: string; readonly ttlSeconds?: number }) => Promise<FederationEnrollment>;
  readonly connectUplink: (input: { readonly hubUrl: string; readonly enrollmentToken: string; readonly machineLabel?: string }) => Promise<FederationStatus | null>;
  readonly disconnectUplink: () => Promise<void>;
  readonly removeMachine: (machineId: string) => Promise<void>;
  readonly loadTransfers: () => Promise<FederationTransferRecord[]>;
  readonly sendWorkspaceFile: (input: {
    readonly fromMachineId: string;
    readonly toMachineId: string;
    readonly sourceChatId?: string;
    readonly sourcePath: string;
    readonly confirmRelay?: boolean;
  }) => Promise<TransferOutcome>;
  readonly uploadFileToMachine: (input: {
    readonly toMachineId: string;
    readonly file: File;
    readonly confirmRelay?: boolean;
  }) => Promise<TransferOutcome>;
  readonly syncCatalog: (input: {
    readonly fromMachineId: string;
    readonly toMachineId: string;
    readonly skillIds?: readonly string[];
    readonly roleIds?: readonly string[];
  }) => Promise<{ readonly syncedSkills: number; readonly syncedRoles: number }>;
  readonly updateTrafficLimits: (input: {
    readonly softSingleLimitBytes?: number;
    readonly hardMonthlyLimitBytes?: number;
  }) => Promise<void>;
}

const FEDERATION_POLL_INTERVAL_MS = 15_000;
const OFFLINE_RESYNC_COOLDOWN_MS = 5_000;
const PANORAMA_THROTTLE_MS = 450;
const DISPLAY_PREFS_PREFIX = 'astra:fed-display-prefs:';
const ACTIVE_CHAT_STATES = new Set(['preparing', 'running', 'accepted', 'dispatching', 'waiting', 'waiting_approval']);

function normalizeDisplayKey(value: string): string {
  return value.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
}

function splitGraphemes(text: string): string[] {
  if (!text) return [];
  if (typeof Intl !== 'undefined' && typeof (Intl as any).Segmenter === 'function') {
    const seg = new (Intl as any).Segmenter(undefined, { granularity: 'grapheme' });
    const out: string[] = [];
    for (const part of seg.segment(text)) {
      if (part.segment) out.push(part.segment);
    }
    return out;
  }
  return Array.from(text);
}

function graphemeWidth(g: string): number {
  if (!g) return 0;
  const cp = g.codePointAt(0) ?? 0;
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7af) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    cp >= 0x1f300
  ) {
    return 2;
  }
  return 1;
}

function textWidthUnits(text: string): number {
  let sum = 0;
  for (const g of splitGraphemes(text)) sum += graphemeWidth(g);
  return sum;
}

function takeHeadUnits(graphemes: readonly string[], maxUnits: number): string {
  let out = '';
  let used = 0;
  for (const g of graphemes) {
    const w = graphemeWidth(g);
    if (used > 0 && used + w > maxUnits) break;
    out += g;
    used += w;
    if (used >= maxUnits) break;
  }
  return out;
}

function takeTailUnits(graphemes: readonly string[], maxUnits: number): string {
  const picked: string[] = [];
  let used = 0;
  for (let i = graphemes.length - 1; i >= 0; i--) {
    const g = graphemes[i]!;
    const w = graphemeWidth(g);
    if (picked.length > 0 && used + w > maxUnits) break;
    picked.unshift(g);
    used += w;
    if (used >= maxUnits) break;
  }
  return picked.join('');
}

function stripLocalHostSuffix(raw: string): string {
  const trimmed = raw.trim();
  const stripped = trimmed.replace(/\.(?:local|internal|arpa|home)$/i, '');
  return stripped.length > 0 ? stripped : trimmed;
}

function extractDistinguishingTail(graphemes: readonly string[]): string {
  const joined = graphemes.join('');
  // Trailing separator + 1..2 ASCII or digit token (e.g. "-2", "-07")
  const sepTokenMatch = joined.match(/[-_.\s]([A-Za-z0-9]{1,3}|[^\x00-\x7f])$/);
  if (sepTokenMatch?.[1]) {
    const tok = sepTokenMatch[1];
    const tokUnits = textWidthUnits(tok);
    if (tokUnits <= 2) return tok;
    // e.g. "-wsl" -> keep last 2 units ("sl")
    return takeTailUnits(splitGraphemes(tok), 2);
  }
  // Trailing mixed digit+upper identifier suffix (e.g. "...0uZ")
  const alnumTail = joined.match(/([0-9][A-Za-z0-9]{1,2})$/);
  if (alnumTail?.[1] && textWidthUnits(alnumTail[1]) <= 3) {
    return alnumTail[1];
  }
  return takeTailUnits(graphemes, 2);
}

export function abbreviateMachineLabel(raw: string, maxUnits = 8, isAlias = false): string {
  const clean = (isAlias ? raw : stripLocalHostSuffix(raw)).trim();
  if (!clean) return '';
  if (textWidthUnits(clean) <= maxUnits) return clean;
  const gs = splitGraphemes(clean);
  if (gs.length <= 2) return clean;
  if (isAlias) {
    const tail = takeTailUnits(gs, 2);
    const headBudget = Math.max(2, maxUnits - 1 - textWidthUnits(tail));
    const head = takeHeadUnits(gs, headBudget);
    return `${head}…${tail}`;
  }
  const tail = extractDistinguishingTail(gs);
  const tailUnits = textWidthUnits(tail);
  // Long unseparated identifiers such as iZbp...0uZ keep a compact 2-unit head.
  const compactIdentifier = /[0-9][A-Za-z0-9]{1,2}$/.test(clean) && !/[-_.\s]/.test(clean);
  const headBudget = compactIdentifier
    ? Math.min(2, Math.max(2, maxUnits - 2 - tailUnits))
    : Math.min(3, Math.max(2, maxUnits - 2 - tailUnits));
  const head = takeHeadUnits(gs, headBudget);
  const candidate = `${head}…${tail}`;
  if (textWidthUnits(candidate) <= maxUnits) return candidate;
  const tightHead = takeHeadUnits(gs, Math.max(1, maxUnits - 1 - tailUnits));
  return `${tightHead}…${tail}`;
}

export function middleTruncateLabel(raw: string, maxUnits = 24): string {
  const clean = raw.trim();
  if (!clean || textWidthUnits(clean) <= maxUnits) return clean;
  const gs = splitGraphemes(clean);
  const tailBudget = Math.min(8, Math.floor(maxUnits * 0.35));
  const headBudget = Math.max(4, maxUnits - 1 - tailBudget);
  const head = takeHeadUnits(gs, headBudget);
  const tail = takeTailUnits(gs, tailBudget);
  return `${head}…${tail}`;
}

function stableHashHex(machineId: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < machineId.length; i++) {
    hash ^= machineId.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function findDifferingCandidate(
  targetLabel: string,
  peers: readonly string[],
  maxUnits = 8
): string | null {
  const stem = stripLocalHostSuffix(targetLabel);
  const targetTokens = stem.split(/[-_.\s]+/).filter(Boolean);
  if (targetTokens.length >= 2) {
    for (let idx = targetTokens.length - 1; idx >= 0; idx--) {
      const tok = targetTokens[idx]!;
      const differs = peers.some((p) => {
        const pTokens = stripLocalHostSuffix(p).split(/[-_.\s]+/).filter(Boolean);
        return pTokens[idx] !== tok;
      });
      if (differs && idx > 0 && idx < targetTokens.length - 1) {
        const head = takeHeadUnits(splitGraphemes(targetTokens[0]!), 2);
        const mid = takeHeadUnits(splitGraphemes(tok), 2);
        const tail = takeTailUnits(splitGraphemes(targetTokens[targetTokens.length - 1]!), 2);
        const candidate = `${head}·${mid}…${tail}`;
        if (textWidthUnits(candidate) <= maxUnits) return candidate;
      }
    }
  }
  return null;
}

export interface MachineDisplayInput {
  readonly machineId: string;
  readonly label?: string | null;
  readonly alias?: string | null;
  readonly hostname?: string | null;
}

/**
 * Split a full machine label into a CSS-truncatable head and a non-shrinking
 * distinguishing tail. `head + tail === fullLabel` always holds, so the DOM
 * text keeps the complete label while narrow columns keep the tail visible.
 */
export function splitMachineLabelTail(fullLabel: string): { readonly head: string; readonly tail: string } {
  const clean = fullLabel.trim();
  if (!clean) return { head: '', tail: '' };
  if (textWidthUnits(clean) <= 12) return { head: clean, tail: '' };
  const genericTail = /\.(?:local|internal|arpa|lan)$/i.exec(clean);
  if (genericTail) {
    const before = clean.slice(0, genericTail.index);
    const prevSep = before.search(/[-_\s][^-_\s]*$/);
    if (prevSep > 0) {
      const tail = clean.slice(prevSep);
      if (textWidthUnits(tail) <= 16) return { head: clean.slice(0, prevSep), tail };
    }
  }
  const sepTail = /[-_.\s][^-_.\s]{1,14}$/.exec(clean);
  if (sepTail && textWidthUnits(sepTail[0]) <= 12) {
    const idx = clean.length - sepTail[0].length;
    if (idx > 0) return { head: clean.slice(0, idx), tail: sepTail[0] };
  }
  const alnumTail = /[0-9][A-Za-z0-9]{1,2}$/.exec(clean);
  if (alnumTail) {
    const idx = clean.length - alnumTail[0].length;
    if (idx > 0) return { head: clean.slice(0, idx), tail: alnumTail[0] };
  }
  const gs = splitGraphemes(clean);
  const tail = takeTailUnits(gs, Math.min(4, Math.max(2, Math.floor(textWidthUnits(clean) * 0.25))));
  if (tail && tail.length < clean.length) {
    return { head: clean.slice(0, clean.length - tail.length), tail };
  }
  return { head: clean, tail: '' };
}

export function computeMachineDisplayMap(
  machines: readonly MachineDisplayInput[],
  localPrefs: Readonly<Record<string, MachineDisplayPref>> = {}
): ReadonlyMap<string, MachineDisplayInfo> {
  const resolved = machines.map((m) => {
    const pref = localPrefs[m.machineId];
    const rawLabel = (m.label ?? '').trim() || (m.hostname ?? '').trim() || m.machineId;
    const prefLabel = typeof pref?.label === 'string' && pref.label.trim() ? pref.label.trim() : '';
    const fullLabel = prefLabel || rawLabel;
    const hasLocalAlias = Boolean(pref && Object.prototype.hasOwnProperty.call(pref, 'alias'));
    const rawAlias = hasLocalAlias ? pref?.alias : m.alias;
    const alias = typeof rawAlias === 'string' && rawAlias.trim() ? rawAlias.trim() : null;
    const isLocalOverride = Boolean(prefLabel || hasLocalAlias);
    const baseShort = alias
      ? abbreviateMachineLabel(alias, 8, true)
      : abbreviateMachineLabel(fullLabel, 8, false);
    return {
      machineId: m.machineId,
      fullLabel,
      rawLabel,
      alias,
      hostname: (m.hostname ?? '').trim(),
      isLocalOverride,
      baseShort: baseShort || m.machineId.slice(0, 6)
    };
  });

  // Step 1: Try retaining differing middle segments when full labels differ but short labels collide
  const shortBuckets = new Map<string, typeof resolved>();
  for (const item of resolved) {
    const key = normalizeDisplayKey(item.baseShort);
    const list = shortBuckets.get(key) ?? [];
    list.push(item);
    shortBuckets.set(key, list);
  }
  for (const bucket of shortBuckets.values()) {
    if (bucket.length < 2) continue;
    const allLabels = bucket.map((b) => b.fullLabel);
    for (const item of bucket) {
      if (item.alias) continue;
      const alt = findDifferingCandidate(
        item.fullLabel,
        allLabels.filter((l) => l !== item.fullLabel)
      );
      if (alt) item.baseShort = alt;
    }
  }

  // Step 2: Detect collisions on normalized fullLabel AND normalized shortLabel
  const fullCounts = new Map<string, string[]>();
  const shortCounts = new Map<string, string[]>();
  for (const item of resolved) {
    const fk = normalizeDisplayKey(item.fullLabel);
    const sk = normalizeDisplayKey(item.baseShort);
    fullCounts.set(fk, [...(fullCounts.get(fk) ?? []), item.machineId]);
    shortCounts.set(sk, [...(shortCounts.get(sk) ?? []), item.machineId]);
  }

  // Step 3: Order-independent stable hash codes per colliding group
  const assignCodes = (groups: Iterable<string[]>): Map<string, number> => {
    const lengths = new Map<string, number>();
    for (const ids of groups) {
      if (ids.length < 2) continue;
      const sorted = [...ids].sort();
      let len = 2;
      while (len < 8) {
        const seen = new Set(sorted.map((id) => stableHashHex(id).slice(0, len)));
        if (seen.size === sorted.length) break;
        len += 1;
      }
      for (const id of sorted) {
        lengths.set(id, Math.max(lengths.get(id) ?? 2, len));
      }
    }
    return lengths;
  };

  const fullCodeLens = assignCodes(fullCounts.values());
  const shortCodeLens = assignCodes(shortCounts.values());

  const out = new Map<string, MachineDisplayInfo>();
  for (const item of resolved) {
    const fullCollides = (fullCounts.get(normalizeDisplayKey(item.fullLabel))?.length ?? 0) > 1;
    const shortCollides = (shortCounts.get(normalizeDisplayKey(item.baseShort))?.length ?? 0) > 1;
    const codeLen = Math.max(
      fullCodeLens.get(item.machineId) ?? 2,
      shortCodeLens.get(item.machineId) ?? 2
    );
    const code = `#${stableHashHex(item.machineId).slice(0, codeLen)}`;
    const hasCollision = fullCollides || shortCollides;

    const headerBase = middleTruncateLabel(item.fullLabel, hasCollision ? 20 : 24);
    const headerLabel = hasCollision ? `${headerBase} ${code}` : headerBase;
    const labelSplit = splitMachineLabelTail(item.fullLabel);

    let shortLabel = item.baseShort;
    if (hasCollision) {
      const codeUnits = textWidthUnits(code);
      const maxTotal = 10;
      const prefixBudget = maxTotal - codeUnits;
      if (prefixBudget <= 1) {
        shortLabel = code;
      } else {
        const baseClean = item.baseShort;
        if (textWidthUnits(baseClean) <= prefixBudget) {
          shortLabel = `${baseClean}${code}`;
        } else {
          const head = takeHeadUnits(splitGraphemes(baseClean), Math.max(1, prefixBudget - 1));
          shortLabel = `${head}…${code}`;
        }
      }
    }

    out.set(item.machineId, {
      machineId: item.machineId,
      fullLabel: item.fullLabel,
      headerLabel,
      headLabel: labelSplit.head,
      tailLabel: labelSplit.tail,
      shortLabel,
      alias: item.alias,
      rawLabel: item.rawLabel,
      hostname: item.hostname,
      collisionCode: code,
      hasCollision,
      isLocalOverride: item.isLocalOverride
    });
  }

  return out;
}

function readLocalDisplayPrefs(scopeId: string): Record<string, MachineDisplayPref> {
  if (typeof localStorage === 'undefined') return {};
  try {
    const raw = localStorage.getItem(DISPLAY_PREFS_PREFIX + (scopeId || 'default'));
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeLocalDisplayPrefs(scopeId: string, prefs: Record<string, MachineDisplayPref>): void {
  if (typeof localStorage === 'undefined') return;
  try {
    const key = DISPLAY_PREFS_PREFIX + (scopeId || 'default');
    if (Object.keys(prefs).length === 0) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(prefs));
  } catch {
    // Ignore storage errors in restricted contexts.
  }
}

export function formatBytes(bytes?: number | null): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(kb >= 100 ? 0 : 1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(mb >= 100 ? 0 : 1)} MB`;
  const gb = mb / 1024;
  return `${gb.toFixed(2)} GB`;
}

export function platformLabel(platform?: string | null): string {
  if (platform === 'darwin') return 'macOS';
  if (platform === 'linux') return 'Linux';
  if (platform === 'win32') return 'Windows';
  return platform || '未知系统';
}

export function endpointChannelBadges(endpoints?: readonly PeerEndpointCandidate[]): string[] {
  const seen = new Set<string>();
  const labels: string[] = [];
  for (const ep of endpoints ?? []) {
    const label =
      ep.kind === 'overlay_ip'
        ? 'Tailscale P2P'
        : ep.kind === 'lan'
          ? 'LAN'
          : ep.kind === 'webrtc_ice'
            ? 'WebRTC'
            : ep.kind === 'hub_relay'
              ? '枢纽中转'
              : ep.kind;
    if (label && !seen.has(label)) {
      seen.add(label);
      labels.push(label);
    }
  }
  return labels;
}

export function routeDisplay(routeUsed?: string | null): { readonly label: string; readonly isP2P: boolean } {
  if (routeUsed === 'overlay_p2p') return { label: '⚡ Tailscale P2P（0 服务器流量）', isP2P: true };
  if (routeUsed === 'lan_p2p') return { label: '⚡ 局域网 P2P（0 服务器流量）', isP2P: true };
  if (routeUsed === 'webrtc_p2p') return { label: '⚡ WebRTC P2P（0 服务器流量）', isP2P: true };
  if (routeUsed === 'hub_relay') return { label: '☁️ 枢纽中转', isP2P: false };
  return { label: routeUsed || '未知通道', isP2P: false };
}

export function formatSnapshotTime(iso?: string | null): string {
  if (!iso) return '上次';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '上次';
  const d = new Date(ts);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const min = String(d.getMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${min}`;
}

export function formatRelativeTime(iso?: string | null): string {
  if (!iso) return '未知';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '未知';
  const sec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (sec < 60) return '刚刚';
  if (sec < 3600) return `${Math.floor(sec / 60)} 分钟前`;
  if (sec < 86_400) return `${Math.floor(sec / 3600)} 小时前`;
  return `${Math.floor(sec / 86_400)} 天前`;
}

function extractList<T>(raw: any, key: string): T[] {
  if (Array.isArray(raw)) return raw;
  if (Array.isArray(raw?.items)) return raw.items;
  if (Array.isArray(raw?.[key])) return raw[key];
  return [];
}

function extractErrorCode(payload: any): string | undefined {
  return typeof payload?.error === 'string'
    ? payload.error
    : typeof payload?.error?.code === 'string'
      ? payload.error.code
      : undefined;
}

function isValidFederationPanorama(raw: unknown): raw is FederationPanorama {
  if (!raw || typeof raw !== 'object') return false;
  const obj = raw as Record<string, unknown>;
  return (
    Array.isArray(obj.machines) &&
    Array.isArray(obj.roleAssets) &&
    Array.isArray(obj.skillAssets)
  );
}

export async function fetchFederationStatus(): Promise<
  { readonly supported: true; readonly status: FederationStatus } | { readonly supported: false }
> {
  const response = await fetch('/api/federation/status', {
    credentials: 'same-origin',
    cache: 'no-store',
    headers: { 'X-Sidera-Client': 'ui' }
  });
  if (response.status === 404) {
    return { supported: false };
  }
  const payload = await response.json().catch(() => null);
  const code = extractErrorCode(payload);
  if (response.status === 401 && code === 'remote_auth_required') {
    window.dispatchEvent(new CustomEvent(REMOTE_AUTH_REQUIRED_EVENT));
    throw Object.assign(Error(payload?.message || '需要设备配对'), { status: 401, code });
  }
  if (!response.ok || !payload || typeof payload !== 'object') {
    throw Object.assign(Error(payload?.message || payload?.error?.message || response.statusText || '无法读取多机状态'), {
      status: response.status,
      code
    });
  }
  const data = ((payload as { data?: FederationStatus }).data ?? payload) as FederationStatus;
  return { supported: true, status: data };
}

export async function fetchFederationPanorama(): Promise<
  { readonly supported: true; readonly panorama: FederationPanorama } | { readonly supported: false }
> {
  const response = await fetch('/api/federation/panorama', {
    credentials: 'same-origin',
    cache: 'no-store',
    headers: { 'X-Sidera-Client': 'ui' }
  });
  if (response.status === 404 || response.status === 405) {
    return { supported: false };
  }
  const payload = await response.json().catch(() => null);
  const code = extractErrorCode(payload);
  if (response.status === 401 && code === 'remote_auth_required') {
    window.dispatchEvent(new CustomEvent(REMOTE_AUTH_REQUIRED_EVENT));
    throw Object.assign(Error(payload?.message || '需要设备配对'), { status: 401, code });
  }
  if (!response.ok || !payload || typeof payload !== 'object') {
    throw Object.assign(
      Error(payload?.message || payload?.error?.message || response.statusText || '无法读取多机全景'),
      { status: response.status, code }
    );
  }
  const data = (payload as { data?: unknown }).data ?? payload;
  if (!isValidFederationPanorama(data)) {
    throw Object.assign(Error('多机全景响应格式无效'), { status: response.status, code: 'invalid_panorama' });
  }
  return { supported: true, panorama: data };
}

function panoramaMachineToFederation(m: PanoramaMachine): FederationMachine {
  return {
    machineId: m.machineId,
    label: m.label || m.hostname || m.machineId,
    alias: m.alias ?? null,
    hostname: m.hostname || '',
    platform: m.platform || '',
    isSelf: Boolean(m.isSelf),
    online: Boolean(m.online),
    hasSnapshot: m.reachability === 'offline_snapshot' || Boolean(m.snapshotUpdatedAt),
    snapshotUpdatedAt: m.snapshotUpdatedAt ?? null,
    lastSeenAt: m.lastSeenAt ?? null,
    queuedOutboxCount: m.queuedOutboxCount ?? 0
  };
}

function applyPrefsToMachines(
  machines: readonly FederationMachine[],
  prefs: Readonly<Record<string, MachineDisplayPref>>
): FederationMachine[] {
  return machines.map((m) => {
    const pref = prefs[m.machineId];
    if (!pref) return m;
    const label = typeof pref.label === 'string' && pref.label.trim() ? pref.label.trim() : m.label;
    const alias = Object.prototype.hasOwnProperty.call(pref, 'alias') ? pref.alias : m.alias;
    return { ...m, label, alias };
  });
}

export function synthesizeFallbackPanorama(
  status: FederationStatus,
  dbSnapshot: FallbackDbSnapshot | undefined,
  loadedScopeMachineId: string,
  localPrefs: Readonly<Record<string, MachineDisplayPref>> = {}
): FederationPanorama {
  const machinesList = status.machines?.length ? status.machines : [status.self];
  const isFederated = machinesList.length > 1 || Boolean(status.uplink?.configured);
  const allMachineIds = machinesList.map((m) => m.machineId);
  const unknownOthers = allMachineIds.filter((id) => id !== loadedScopeMachineId);

  const chatsList = Array.isArray(dbSnapshot?.chats) ? dbSnapshot.chats : [];
  const rolesList = Array.isArray(dbSnapshot?.roles) ? dbSnapshot.roles : [];
  const resList = Array.isArray(dbSnapshot?.res) ? dbSnapshot.res : [];
  const rtList = Array.isArray(dbSnapshot?.rt) ? dbSnapshot.rt : [];
  const keysList = Array.isArray(dbSnapshot?.keys) ? dbSnapshot.keys : [];
  const memList = Array.isArray(dbSnapshot?.mem) ? dbSnapshot.mem : [];
  const summariesList = Array.isArray(dbSnapshot?.summaries) ? dbSnapshot.summaries : [];

  const summaryMap = new Map<string, any>();
  for (const s of summariesList) {
    if (s?.projectKey) summaryMap.set(s.projectKey, s);
  }

  const machines: PanoramaMachine[] = machinesList.map((m) => {
    const pref = localPrefs[m.machineId];
    const effectiveLabel = (typeof pref?.label === 'string' && pref.label.trim() ? pref.label.trim() : m.label) || m.hostname;
    const effectiveAlias = Object.prototype.hasOwnProperty.call(pref ?? {}, 'alias')
      ? (pref?.alias ?? null)
      : (m.alias ?? null);
    const reachability: PanoramaReachability = m.isSelf
      ? 'local'
      : m.online
        ? 'online'
        : m.hasSnapshot
          ? 'offline_snapshot'
          : 'unreachable_unknown';

    if (m.machineId !== loadedScopeMachineId || !dbSnapshot) {
      return {
        machineId: m.machineId,
        label: effectiveLabel,
        alias: effectiveAlias,
        hostname: m.hostname,
        platform: m.platform,
        isSelf: m.isSelf,
        online: m.online,
        reachability,
        snapshotUpdatedAt: m.snapshotUpdatedAt ?? null,
        lastSeenAt: m.lastSeenAt ?? null,
        queuedOutboxCount: m.queuedOutboxCount ?? 0,
        counts: {
          needsMeCount: 0,
          runningChatCount: 0,
          projectCount: 0,
          chatCount: 0,
          runtimeUpdateCount: null,
          runtimeIssueCount: 0,
          connectionIssueCount: null
        },
        projects: [],
        chats: [],
        runtimesSummary: {
          totalCount: 0,
          availableCount: 0,
          issueCount: 0,
          updatableCount: null
        },
        connectionsSummary: {
          mcpCount: 0,
          mcpIssueCount: 0,
          credentialCount: null,
          memoryCount: null,
          hasFullVisibility: false
        }
      };
    }

    const mappedChats: PanoramaChat[] = chatsList.map((c: any) => {
      const isRunning = Boolean(
        ACTIVE_CHAT_STATES.has(c.runState) ||
          ACTIVE_CHAT_STATES.has(c.currentExecutionState) ||
          c.currentInputId ||
          c.currentExecutionId ||
          c.queuePaused
      );
      const needsAttention = Boolean(c.queuePaused || c.needsAttention || c.unread);
      return {
        chatId: c.chatId,
        title: c.title || c.chatId,
        roleId: c.roleId ?? null,
        directory: c.directory ?? null,
        topic: c.topic ?? null,
        subtopic: c.subtopic ?? null,
        branch: c.branch ?? null,
        repoRoot: c.repoRoot ?? null,
        isWorktree: Boolean(c.isWorktree),
        pinnedAt: c.pinnedAt ?? null,
        status: c.status || 'active',
        runState: c.runState ?? null,
        isRunning,
        needsAttention,
        updatedAt: c.updatedAt || new Date().toISOString()
      };
    });

    const projectSet = new Map<string, PanoramaProject>();
    for (const s of summariesList) {
      if (!s?.projectKey) continue;
      projectSet.set(s.projectKey, {
        projectKey: s.projectKey,
        directory: s.projectKey,
        displayName: s.displayName || s.projectKey.split('/').pop() || s.projectKey,
        activeDemandCount: Number(s.inProgress ?? s.total ?? 0),
        needsMeCount: Number(s.needsMe ?? 0),
        updatedAt: null
      });
    }
    for (const c of mappedChats) {
      if (c.status === 'archived') continue;
      const dir = c.repoRoot || c.directory;
      if (!dir || projectSet.has(dir)) continue;
      const sum = summaryMap.get(dir);
      projectSet.set(dir, {
        projectKey: dir,
        directory: dir,
        displayName: c.topic || dir.split('/').pop() || dir,
        activeDemandCount: Number(sum?.inProgress ?? 0),
        needsMeCount: Number(sum?.needsMe ?? 0),
        updatedAt: c.updatedAt
      });
    }
    const projects = [...projectSet.values()];
    const activeChats = mappedChats.filter((c) => c.status !== 'archived');
    const runningChatCount = activeChats.filter((c) => c.isRunning).length;
    const chatNeedsMe = activeChats.filter((c) => c.needsAttention).length;
    const projectNeedsMe = projects.reduce((sum, p) => sum + p.needsMeCount, 0);
    const mcpItems = resList.filter((r: any) => r.kind === 'mcp' && !r.archived);
    const availableRt = rtList.filter(
      (r: any) => r.installed !== false && r.healthy !== false
    ).length;
    const runtimeIssueCount = rtList.filter((r: any) => r.healthy === false).length;

    return {
      machineId: m.machineId,
      label: effectiveLabel,
      alias: effectiveAlias,
      hostname: m.hostname,
      platform: m.platform,
      isSelf: m.isSelf,
      online: m.online,
      reachability,
      snapshotUpdatedAt: m.snapshotUpdatedAt ?? null,
      lastSeenAt: m.lastSeenAt ?? null,
      queuedOutboxCount: m.queuedOutboxCount ?? 0,
      counts: {
        needsMeCount: Math.max(chatNeedsMe, projectNeedsMe),
        runningChatCount,
        projectCount: projects.length,
        chatCount: activeChats.length,
        runtimeUpdateCount: null,
        runtimeIssueCount,
        connectionIssueCount: null
      },
      projects,
      chats: mappedChats,
      runtimesSummary: {
        totalCount: rtList.length,
        availableCount: availableRt,
        issueCount: runtimeIssueCount,
        updatableCount: null
      },
      connectionsSummary: {
        mcpCount: mcpItems.length,
        mcpIssueCount: 0,
        credentialCount: keysList.filter((k: any) => k.status === 'active').length,
        memoryCount: memList.filter((x: any) => !x.archived).length,
        hasFullVisibility: m.isSelf || m.online
      }
    };
  });

  const activeSkillSlugs = new Set(
    resList.filter((r: any) => r.kind === 'skill' && !r.archived).map((r: any) => r.resourceId)
  );
  const roleAssets: PanoramaRoleAsset[] = rolesList.map((r: any) => {
    const rt = rtList.find((x: any) => x.runtimeId === r.runtimeId);
    const missingSkillCount = Array.isArray(r.resources)
      ? r.resources.filter((ref: any) => !activeSkillSlugs.has(ref.resourceId) && resList.some((x: any) => x.resourceId === ref.resourceId && x.kind === 'skill')).length
      : 0;
    const activeSessions = chatsList.filter(
      (c: any) => c.roleId === r.roleId && c.status !== 'archived' && ACTIVE_CHAT_STATES.has(c.runState)
    ).length;
    const loadedMachine = machines.find((m) => m.machineId === loadedScopeMachineId);
    return {
      assetKey: `role:${normalizeDisplayKey(r.name || r.roleId)}:${r.roleId}`,
      name: r.name || r.roleId,
      description: r.description || '',
      avatar: r.avatar ?? null,
      ephemeral: false,
      installedCount: 1,
      applicableCount: machines.length,
      unknownMachineIds: unknownOthers,
      hasVariantDiff: false,
      activeSessionCount: activeSessions,
      instances: [
        {
          machineId: loadedScopeMachineId,
          roleId: r.roleId,
          name: r.name || r.roleId,
          // Local fallback has no server-computed SHA-256 spec fingerprint; never send a fake one.
          definitionFingerprint: '',
          runtimeLabel: rt?.brand?.name ?? null,
          missingSkillCount,
          activeSessionCount: activeSessions,
          archived: Boolean(r.archived),
          isSnapshot: Boolean(loadedMachine && !loadedMachine.online),
          updatedAt: r.updatedAt || new Date().toISOString()
        }
      ]
    };
  });

  const skillAssets: PanoramaSkillAsset[] = resList
    .filter((r: any) => r.kind === 'skill')
    .map((r: any) => {
      const slug = r.configuration?.slug || r.name || r.resourceId;
      const loadedMachine = machines.find((m) => m.machineId === loadedScopeMachineId);
      const enabled = rolesList.some(
        (role: any) => !role.archived && Array.isArray(role.resources) && role.resources.some((ref: any) => ref.resourceId === r.resourceId)
      );
      return {
        assetKey: `skill:${normalizeDisplayKey(slug)}:${r.resourceId}`,
        skillSlug: slug,
        name: r.name || r.resourceId,
        description: r.description || '',
        installedCount: 1,
        applicableCount: machines.length,
        unknownMachineIds: unknownOthers,
        hasVariantDiff: false,
        instances: [
          {
            machineId: loadedScopeMachineId,
            resourceId: r.resourceId,
            name: r.name || r.resourceId,
            skillSlug: slug,
            packageHash:
              r.package?.format === 'sidera-skill-v1' && typeof r.package?.packageHash === 'string'
                ? r.package.packageHash
                : null,
            sourceKind: r.configuration?.sources?.[0] ?? null,
            enabled,
            distributable: Boolean(r.package || r.ownership?.kind === 'shared'),
            archived: Boolean(r.archived),
            isSnapshot: Boolean(loadedMachine && !loadedMachine.online),
            updatedAt: r.updatedAt || new Date().toISOString()
          }
        ]
      };
    });

  return {
    generatedAt: new Date().toISOString(),
    selfMachineId: status.self.machineId,
    isFederated,
    machines,
    roleAssets,
    skillAssets
  };
}

export function useFederation(options: {
  readonly authenticated: boolean;
  readonly pop: (node: ReactNode) => void;
  readonly onScopeChange?: (info?: { readonly machineId: string | null; readonly preserveRoute?: boolean }) => void;
  readonly confirmBeforeScopeChange?: () => Promise<boolean> | boolean;
  readonly onNavigate?: (nextPath: string, extra?: OpenScopedTargetExtra) => void;
  readonly renderModal?: (initialTab?: number) => ReactNode;
  readonly fallbackDb?: FallbackDbSnapshot;
}): FederationController {
  const { authenticated, pop, onScopeChange, onNavigate, renderModal, fallbackDb } = options;
  const pageVisible = usePageVisible();

  const popRef = useRef(pop);
  popRef.current = pop;
  const scopeChangeRef = useRef(onScopeChange);
  scopeChangeRef.current = onScopeChange;
  const confirmBeforeScopeChangeRef = useRef(options.confirmBeforeScopeChange);
  confirmBeforeScopeChangeRef.current = options.confirmBeforeScopeChange;
  const scopeGatePendingRef = useRef(false);
  const navigateRef = useRef(onNavigate);
  navigateRef.current = onNavigate;
  const renderModalRef = useRef(renderModal);
  renderModalRef.current = renderModal;

  const [supportState, setSupportState] = useState<'unknown' | 'supported' | 'unsupported'>('unknown');
  const [status, setStatus] = useState<FederationStatus | null>(null);
  const [serverPanorama, setServerPanorama] = useState<FederationPanorama | null>(null);
  const [panoramaSupported, setPanoramaSupported] = useState(true);
  const [selectedMachineId, setSelectedMachineId] = useState<string | null>(null);
  const [offlineHeader, setOfflineHeader] = useState<{ readonly offline: boolean; readonly snapshotAt: string | null }>({
    offline: false,
    snapshotAt: null
  });
  const [localDisplayPrefs, setLocalDisplayPrefs] = useState<Record<string, MachineDisplayPref>>({});
  const [rangeFilters, setRangeFilters] = useState<Record<RangeFilterSection, RangeFilterState>>({
    chats: { selectedMachineIds: null, quickActive: false },
    roles: { selectedMachineIds: null, quickActive: false },
    skills: { selectedMachineIds: null, quickActive: false }
  });
  const [systemsFilters, setSystemsFilters] = useState<{
    readonly runtimes: SystemsFilterState;
    readonly connections: SystemsFilterState;
  }>({
    runtimes: { query: '', onlyIssues: false, onlyUpdatable: false },
    connections: { query: '', onlyIssues: false, onlyUpdatable: false }
  });
  const [outbox, setOutbox] = useState<FederationOutboxItem[]>([]);
  const [transfers, setTransfers] = useState<FederationTransferRecord[]>([]);

  const statusRef = useRef<FederationStatus | null>(null);
  statusRef.current = status;
  const supportStateRef = useRef<'unknown' | 'supported' | 'unsupported'>('unknown');
  supportStateRef.current = supportState;
  const panoramaSupportedRef = useRef(true);
  panoramaSupportedRef.current = panoramaSupported;
  const activeScopeRef = useRef<string | null>(null);
  const statusSeqRef = useRef(0);
  const panoramaSeqRef = useRef(0);
  const panoramaTimerRef = useRef<number | undefined>(undefined);
  const lastOfflineResyncRef = useRef(0);
  const lastMissingStatusKeyRef = useRef('');
  const machinesRef = useRef<readonly FederationMachine[]>([]);
  const prevActiveOnlineRef = useRef<{ machineId: string | null; online: boolean | undefined }>({
    machineId: null,
    online: undefined
  });

  const reloadPanorama = useCallback(async (): Promise<FederationPanorama | null> => {
    if (supportStateRef.current === 'unsupported' || !panoramaSupportedRef.current) return null;
    const seq = ++panoramaSeqRef.current;
    try {
      const result = await fetchFederationPanorama();
      if (seq !== panoramaSeqRef.current) return null;
      if (!result.supported) {
        panoramaSupportedRef.current = false;
        setPanoramaSupported(false);
        setServerPanorama(null);
        return null;
      }
      panoramaSupportedRef.current = true;
      setPanoramaSupported(true);
      setServerPanorama(result.panorama);
      const statusIds = new Set((statusRef.current?.machines ?? []).map((m) => m.machineId));
      const missing = result.panorama.machines
        .map((m) => m.machineId)
        .filter((id) => !statusIds.has(id));
      const missingKey = missing.slice().sort().join(',');
      if (missing.length > 0 && missingKey !== lastMissingStatusKeyRef.current) {
        lastMissingStatusKeyRef.current = missingKey;
        void reloadStatusRef.current?.();
      } else if (missing.length === 0) {
        lastMissingStatusKeyRef.current = '';
      }
      return result.panorama;
    } catch {
      return null;
    }
  }, []);

  const reloadStatusRef = useRef<(() => Promise<FederationStatus | null>) | null>(null);

  const reloadStatus = useCallback(async (): Promise<FederationStatus | null> => {
    const seq = ++statusSeqRef.current;
    try {
      const result = await fetchFederationStatus();
      if (seq !== statusSeqRef.current) return statusRef.current;
      if (!result.supported) {
        setSupportState('unsupported');
        setStatus(null);
        setServerPanorama(null);
        return null;
      }
      setSupportState('supported');
      setStatus(result.status);
      statusRef.current = result.status;
      const selfId = result.status.self?.machineId || 'default';
      const nextPrefs = readLocalDisplayPrefs(selfId);
      setLocalDisplayPrefs((prev) => (JSON.stringify(prev) === JSON.stringify(nextPrefs) ? prev : nextPrefs));
      if (panoramaSupportedRef.current) {
        void reloadPanorama();
      }
      return result.status;
    } catch {
      return statusRef.current;
    }
  }, [reloadPanorama]);
  reloadStatusRef.current = reloadStatus;

  const schedulePanoramaRefresh = useCallback(() => {
    if (supportStateRef.current !== 'supported' || !panoramaSupportedRef.current) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    window.clearTimeout(panoramaTimerRef.current);
    panoramaTimerRef.current = window.setTimeout(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      void reloadPanorama();
    }, PANORAMA_THROTTLE_MS);
  }, [reloadPanorama]);

  const handleOfflineHeader = useCallback(
    (offline: boolean, snapshotAt: string | null) => {
      setOfflineHeader((prev) =>
        prev.offline === offline && prev.snapshotAt === snapshotAt ? prev : { offline, snapshotAt }
      );
      if (offline) {
        const now = Date.now();
        if (now - lastOfflineResyncRef.current > OFFLINE_RESYNC_COOLDOWN_MS) {
          lastOfflineResyncRef.current = now;
          void reloadStatus();
        }
      }
    },
    [reloadStatus]
  );

  const selfMachine = useMemo(() => {
    const rawSelf = status?.self ?? status?.machines?.find((m) => m.isSelf) ?? null;
    if (!rawSelf) return null;
    return applyPrefsToMachines([rawSelf], localDisplayPrefs)[0] ?? rawSelf;
  }, [status, localDisplayPrefs]);

  const machines = useMemo(() => {
    const base = status?.machines?.length ? [...status.machines] : selfMachine ? [selfMachine] : [];
    const known = new Set(base.map((m) => m.machineId));
    for (const pm of serverPanorama?.machines ?? []) {
      if (!pm?.machineId || known.has(pm.machineId)) continue;
      known.add(pm.machineId);
      base.push(panoramaMachineToFederation(pm));
    }
    return applyPrefsToMachines(base, localDisplayPrefs);
  }, [status, selfMachine, serverPanorama?.machines, localDisplayPrefs]);
  machinesRef.current = machines;

  const effectiveRemoteId = useMemo(() => {
    if (!selectedMachineId) return null;
    if (selfMachine?.machineId && selectedMachineId === selfMachine.machineId) return null;
    return selectedMachineId;
  }, [selectedMachineId, selfMachine?.machineId]);

  activeScopeRef.current = effectiveRemoteId;

  const activeMachine = useMemo(() => {
    if (!effectiveRemoteId) return selfMachine;
    return machines.find((m) => m.machineId === effectiveRemoteId) ?? selfMachine;
  }, [effectiveRemoteId, machines, selfMachine]);

  const activeScopeMachineId = activeMachine?.machineId ?? selfMachine?.machineId ?? '';
  const isRemoteMachine = Boolean(effectiveRemoteId && activeMachine && !activeMachine.isSelf);
  const isOfflineSnapshot = Boolean(
    isRemoteMachine && (activeMachine?.online === false || offlineHeader.offline)
  );
  const snapshotAt = offlineHeader.snapshotAt ?? activeMachine?.snapshotUpdatedAt ?? activeMachine?.lastSeenAt ?? null;

  const displayMap = useMemo(() => {
    const source = serverPanorama?.machines?.length ? serverPanorama.machines : machines;
    return computeMachineDisplayMap(source, localDisplayPrefs);
  }, [serverPanorama?.machines, machines, localDisplayPrefs]);

  const isFederated = useMemo(() => {
    if (supportState !== 'supported') return false;
    if (serverPanorama) {
      return Boolean(
        serverPanorama.isFederated ||
          serverPanorama.machines.length > 1 ||
          status?.uplink?.configured
      );
    }
    return Boolean(machines.length > 1 || status?.uplink?.configured);
  }, [supportState, serverPanorama, machines.length, status?.uplink?.configured]);

  const panoramaSource = useMemo<'server' | 'fallback' | 'loading' | 'none'>(() => {
    if (supportState !== 'supported' || !status) return 'none';
    if (serverPanorama) return 'server';
    if (!panoramaSupported) return 'fallback';
    return 'loading';
  }, [supportState, status, serverPanorama, panoramaSupported]);

  const panorama = useMemo(() => {
    if (supportState !== 'supported' || !status) return null;
    if (serverPanorama) {
      return {
        ...serverPanorama,
        isFederated,
        machines: serverPanorama.machines.map((m) => {
          const info = displayMap.get(m.machineId);
          if (!info) return m;
          return { ...m, label: info.fullLabel, alias: info.alias };
        })
      };
    }
    return synthesizeFallbackPanorama(status, fallbackDb, activeScopeMachineId, localDisplayPrefs);
  }, [supportState, status, serverPanorama, isFederated, displayMap, fallbackDb, activeScopeMachineId, localDisplayPrefs]);

  // Clear stale offline snapshot state when the selected remote machine recovers online (false -> true).
  useEffect(() => {
    const nextId = effectiveRemoteId;
    const nextOnline = isRemoteMachine ? activeMachine?.online : undefined;
    const prev = prevActiveOnlineRef.current;
    prevActiveOnlineRef.current = { machineId: nextId, online: nextOnline };
    if (nextId && prev.machineId === nextId && prev.online === false && nextOnline === true) {
      setOfflineHeader({ offline: false, snapshotAt: null });
    }
  }, [effectiveRemoteId, isRemoteMachine, activeMachine?.online]);

  // Synchronize core.tsx URL scoping and reset on unmount.
  useLayoutEffect(() => {
    setActiveMachineScope(effectiveRemoteId, handleOfflineHeader, isOfflineSnapshot);
  }, [effectiveRemoteId, handleOfflineHeader, isOfflineSnapshot]);

  useEffect(() => {
    return () => {
      window.clearTimeout(panoramaTimerRef.current);
      setActiveMachineScope(null);
    };
  }, []);

  // Reset remote selection if authentication drops or the selected machine is removed on the hub.
  useEffect(() => {
    if (!authenticated) {
      statusSeqRef.current += 1;
      panoramaSeqRef.current += 1;
      window.clearTimeout(panoramaTimerRef.current);
      setSupportState('unknown');
      setStatus(null);
      setServerPanorama(null);
      setPanoramaSupported(true);
      panoramaSupportedRef.current = true;
      setSelectedMachineId(null);
      setOfflineHeader({ offline: false, snapshotAt: null });
      setOutbox([]);
      setTransfers([]);
      setActiveMachineScope(null);
    }
  }, [authenticated]);

  // Prune removed machines from range filters and active machine selection.
  useEffect(() => {
    if (!status?.machines?.length && !serverPanorama?.machines?.length) return;
    // Union of status registry and latest panorama registry: a machine present in
    // either source is still known; only machines absent from both are removed.
    const knownIds = new Set<string>([
      ...(status?.machines ?? []).map((m) => m.machineId),
      ...(serverPanorama?.machines ?? []).map((m) => m.machineId)
    ]);
    setRangeFilters((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const sec of ['chats', 'roles', 'skills'] as const) {
        const ids = prev[sec].selectedMachineIds;
        if (ids) {
          const filtered = ids.filter((id) => knownIds.has(id));
          if (filtered.length !== ids.length) {
            changed = true;
            next[sec] = {
              ...prev[sec],
              selectedMachineIds: filtered.length > 0 ? filtered : null
            };
          }
        }
      }
      return changed ? next : prev;
    });
    if (effectiveRemoteId && !knownIds.has(effectiveRemoteId)) {
      activeScopeRef.current = null;
      setActiveMachineScope(null, handleOfflineHeader);
      setSelectedMachineId(null);
      setOfflineHeader({ offline: false, snapshotAt: null });
      setOutbox([]);
      scopeChangeRef.current?.({ machineId: null, preserveRoute: true });
      window.dispatchEvent(new CustomEvent('notice', { detail: '所选机器已移除，已切回本机' }));
    }
  }, [effectiveRemoteId, status, serverPanorama?.machines, handleOfflineHeader]);

  // Initial load and visibility-resumed refresh (zero requests while hidden, never re-probes 404).
  useEffect(() => {
    if (!authenticated || !pageVisible || supportStateRef.current === 'unsupported') return;
    void reloadStatus();
  }, [authenticated, pageVisible, reloadStatus]);

  // Periodic polling only while visible and supported.
  useEffect(() => {
    if (!authenticated || !pageVisible || supportState !== 'supported') return;
    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      void reloadStatus();
    }, FEDERATION_POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [authenticated, pageVisible, supportState, reloadStatus]);

  const loadOutbox = useCallback(async (machineId: string): Promise<FederationOutboxItem[]> => {
    if (!machineId) return [];
    const data = await api('federation/outbox?machineId=' + encodeURIComponent(machineId));
    const items = extractList<FederationOutboxItem>(data, 'outbox');
    if (activeScopeRef.current === machineId) {
      setOutbox(items);
    }
    return items;
  }, []);

  const commitMachineScope = useCallback(
    (nextRemoteId: string | null, opts?: { readonly preserveRoute?: boolean }) => {
      if (nextRemoteId === activeScopeRef.current) return false;
      activeScopeRef.current = nextRemoteId;
      setActiveMachineScope(nextRemoteId, handleOfflineHeader);
      setSelectedMachineId(nextRemoteId);
      setOfflineHeader({ offline: false, snapshotAt: null });
      setOutbox([]);
      scopeChangeRef.current?.({
        machineId: nextRemoteId,
        preserveRoute: opts?.preserveRoute ?? true
      });

      const nextMachine = nextRemoteId
        ? machinesRef.current.find((m) => m.machineId === nextRemoteId) ??
          statusRef.current?.machines?.find((m) => m.machineId === nextRemoteId)
        : statusRef.current?.self;
      if (nextRemoteId && nextMachine && !nextMachine.online) {
        void loadOutbox(nextRemoteId).catch(() => undefined);
      }
      return true;
    },
    [handleOfflineHeader, loadOutbox]
  );

  const runWithScopeGate = useCallback(
    (proceed: () => void) => {
      const gate = confirmBeforeScopeChangeRef.current;
      if (!gate) {
        proceed();
        return;
      }
      const decision = gate();
      if (decision === true) {
        proceed();
        return;
      }
      if (decision === false) return;
      scopeGatePendingRef.current = true;
      void Promise.resolve(decision)
        .then((ok) => {
          if (ok) proceed();
        })
        .catch(() => undefined)
        .finally(() => {
          scopeGatePendingRef.current = false;
        });
    },
    []
  );

  const selectMachine = useCallback(
    (machineId: string | null, opts?: { readonly preserveRoute?: boolean }) => {
      if (scopeGatePendingRef.current) return;
      const selfId = statusRef.current?.self?.machineId;
      const nextRemoteId = !machineId || machineId === selfId ? null : machineId;
      if (nextRemoteId === activeScopeRef.current) return;
      runWithScopeGate(() => {
        commitMachineScope(nextRemoteId, opts);
      });
    },
    [commitMachineScope, runWithScopeGate]
  );

  const openScopedTarget = useCallback(
    (machineId: string | null, nextPath: string, extra?: OpenScopedTargetExtra) => {
      const selfId = statusRef.current?.self?.machineId;
      const scopeId = !machineId || machineId === selfId ? null : machineId;
      const navigate = () => navigateRef.current?.(nextPath, { ...extra, machineId: scopeId });
      if (scopeId === activeScopeRef.current) {
        navigate();
        return;
      }
      if (scopeGatePendingRef.current) return;
      runWithScopeGate(() => {
        commitMachineScope(scopeId, { preserveRoute: true });
        navigate();
      });
    },
    [commitMachineScope, runWithScopeGate]
  );

  const setRangeFilter = useCallback((section: RangeFilterSection, patch: Partial<RangeFilterState>) => {
    setRangeFilters((prev) => ({
      ...prev,
      [section]: { ...prev[section], ...patch }
    }));
  }, []);

  const locateMachineInFilter = useCallback((section: RangeFilterSection, machineId: string) => {
    setRangeFilters((prev) => {
      const cur = prev[section];
      const nextIds = cur.selectedMachineIds
        ? cur.selectedMachineIds.includes(machineId)
          ? cur.selectedMachineIds
          : [...cur.selectedMachineIds, machineId]
        : null;
      return {
        ...prev,
        [section]: {
          selectedMachineIds: nextIds,
          quickActive: false
        }
      };
    });
  }, []);

  const setSystemsFilter = useCallback((section: 'runtimes' | 'connections', patch: Partial<SystemsFilterState>) => {
    setSystemsFilters((prev) => ({
      ...prev,
      [section]: { ...prev[section], ...patch }
    }));
  }, []);

  const updateMachineDisplay = useCallback(
    async (
      machineId: string,
      patch: { readonly label?: string; readonly alias?: string | null }
    ): Promise<{ readonly persisted: 'server' | 'local_browser'; readonly machine?: FederationMachine }> => {
      const selfId = statusRef.current?.self?.machineId || 'default';
      const body: Record<string, any> = {};
      if (patch.label !== undefined) body.label = patch.label.trim();
      if (patch.alias !== undefined) body.alias = patch.alias === null ? null : patch.alias.trim();

      const response = await fetch(`/api/federation/machines/${encodeURIComponent(machineId)}`, {
        method: 'PATCH',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-Sidera-Client': 'ui' },
        body: JSON.stringify(body)
      });
      const payload = await response.json().catch(() => null);
      const code = extractErrorCode(payload);

      if (response.status === 405 || (response.status === 404 && code !== 'machine_not_found')) {
        const nextPrefs = {
          ...readLocalDisplayPrefs(selfId),
          [machineId]: {
            ...(body.label ? { label: body.label } : {}),
            ...(Object.prototype.hasOwnProperty.call(body, 'alias') ? { alias: body.alias || null } : {})
          }
        };
        writeLocalDisplayPrefs(selfId, nextPrefs);
        setLocalDisplayPrefs(nextPrefs);
        window.dispatchEvent(
          new CustomEvent('notice', { detail: '已保存显示偏好（仅当前浏览器生效，后端未启用全局改名）' })
        );
        return { persisted: 'local_browser' };
      }

      if (!response.ok) {
        if (response.status === 401 && code === 'remote_auth_required') {
          window.dispatchEvent(new CustomEvent(REMOTE_AUTH_REQUIRED_EVENT));
        }
        throw Object.assign(
          Error(payload?.message || payload?.error?.message || response.statusText || '保存机器显示名称失败'),
          { status: response.status, code }
        );
      }

      const updatedMachine = (payload?.data?.machine ?? payload?.machine) as FederationMachine | undefined;
      const curPrefs = readLocalDisplayPrefs(selfId);
      if (curPrefs[machineId]) {
        const nextPrefs = { ...curPrefs };
        delete nextPrefs[machineId];
        writeLocalDisplayPrefs(selfId, nextPrefs);
        setLocalDisplayPrefs(nextPrefs);
      }
      await Promise.all([reloadStatus(), reloadPanorama()]);
      window.dispatchEvent(new CustomEvent('notice', { detail: '已更新机器显示名称' }));
      return { persisted: 'server', machine: updatedMachine };
    },
    [reloadStatus, reloadPanorama]
  );

  const clearMachineDisplayPref = useCallback(async (machineId: string) => {
    const selfId = statusRef.current?.self?.machineId || 'default';
    const curPrefs = readLocalDisplayPrefs(selfId);
    if (curPrefs[machineId]) {
      const nextPrefs = { ...curPrefs };
      delete nextPrefs[machineId];
      writeLocalDisplayPrefs(selfId, nextPrefs);
      setLocalDisplayPrefs(nextPrefs);
    }
    window.dispatchEvent(new CustomEvent('notice', { detail: '已清除当前浏览器的显示覆盖' }));
  }, []);

  const resetMachineDisplayName = useCallback(
    async (machineId: string) => {
      const target =
        machinesRef.current.find((m) => m.machineId === machineId) ??
        statusRef.current?.machines?.find((m) => m.machineId === machineId);
      if (!target) {
        throw Object.assign(Error('未找到该机器'), { status: 404, code: 'machine_not_found' });
      }
      const defaultLabel = (target.hostname || target.label || target.machineId).trim().slice(0, 64);
      const response = await fetch(`/api/federation/machines/${encodeURIComponent(machineId)}`, {
        method: 'PATCH',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-Sidera-Client': 'ui' },
        body: JSON.stringify({ label: defaultLabel, alias: null })
      });
      const payload = await response.json().catch(() => null);
      const code = extractErrorCode(payload);
      if (!response.ok) {
        if (response.status === 401 && code === 'remote_auth_required') {
          window.dispatchEvent(new CustomEvent(REMOTE_AUTH_REQUIRED_EVENT));
        }
        throw Object.assign(
          Error(payload?.message || payload?.error?.message || response.statusText || '恢复机器默认名称失败'),
          { status: response.status, code }
        );
      }
      const selfId = statusRef.current?.self?.machineId || 'default';
      const curPrefs = readLocalDisplayPrefs(selfId);
      if (curPrefs[machineId]) {
        const nextPrefs = { ...curPrefs };
        delete nextPrefs[machineId];
        writeLocalDisplayPrefs(selfId, nextPrefs);
        setLocalDisplayPrefs(nextPrefs);
      }
      await Promise.all([reloadStatus(), reloadPanorama()]);
      window.dispatchEvent(new CustomEvent('notice', { detail: '已恢复机器默认名称' }));
    },
    [reloadStatus, reloadPanorama]
  );

  const distributeCatalog = useCallback(
    async (input: DistributeCatalogInput): Promise<DistributeCatalogResult> => {
      try {
        const data = await api('federation/catalog/distribute', input, 'POST');
        await Promise.all([reloadStatus(), reloadPanorama()]);
        return data as DistributeCatalogResult;
      } catch (err: any) {
        if (
          err?.status === 405 ||
          (err?.status === 404 && err?.code !== 'asset_not_found' && err?.code !== 'machine_not_found')
        ) {
          throw Object.assign(
            Error('当前服务端尚未启用批量预检分发接口（/api/federation/catalog/distribute），请使用多机互联面板中的单目标同步。'),
            { status: 404, code: 'distribute_not_supported' }
          );
        }
        throw err;
      }
    },
    [reloadStatus, reloadPanorama]
  );

  const queueOutbox = useCallback(
    async (input: QueueOutboxInput): Promise<FederationOutboxItem | null> => {
      const data = await api('federation/outbox', input, 'POST');
      const item = (data?.item ?? data ?? null) as FederationOutboxItem | null;
      await Promise.all([loadOutbox(input.machineId).catch(() => undefined), reloadStatus()]);
      window.dispatchEvent(new CustomEvent('notice', { detail: '已加入离线待办队列，机器上线后将自动执行' }));
      return item;
    },
    [loadOutbox, reloadStatus]
  );

  const createEnrollment = useCallback(
    async (input: { readonly labelHint?: string; readonly ttlSeconds?: number } = {}): Promise<FederationEnrollment> => {
      const data = await api('federation/enrollments', input, 'POST');
      return data as FederationEnrollment;
    },
    []
  );

  const connectUplink = useCallback(
    async (input: {
      readonly hubUrl: string;
      readonly enrollmentToken: string;
      readonly machineLabel?: string;
    }): Promise<FederationStatus | null> => {
      const data = await api('federation/uplink/connect', input, 'POST');
      if (data && typeof data === 'object' && 'self' in data) {
        setSupportState('supported');
        setStatus(data as FederationStatus);
        if (panoramaSupportedRef.current) void reloadPanorama();
        window.dispatchEvent(new CustomEvent('notice', { detail: '已连接并挂载到多机枢纽' }));
        return data as FederationStatus;
      }
      const next = await reloadStatus();
      window.dispatchEvent(new CustomEvent('notice', { detail: '已连接并挂载到多机枢纽' }));
      return next;
    },
    [reloadStatus, reloadPanorama]
  );

  const disconnectUplink = useCallback(async () => {
    await api('federation/uplink', undefined, 'DELETE');
    await reloadStatus();
    window.dispatchEvent(new CustomEvent('notice', { detail: '已断开多机枢纽连接' }));
  }, [reloadStatus]);

  const removeMachine = useCallback(
    async (machineId: string) => {
      await api('federation/machines/' + encodeURIComponent(machineId), undefined, 'DELETE');
      if (activeScopeRef.current === machineId) {
        selectMachine(null);
      }
      await reloadStatus();
      window.dispatchEvent(new CustomEvent('notice', { detail: '已移除该机器' }));
    },
    [reloadStatus, selectMachine]
  );

  const loadTransfers = useCallback(async (): Promise<FederationTransferRecord[]> => {
    const data = await api('federation/transfers');
    const items = extractList<FederationTransferRecord>(data, 'transfers');
    setTransfers(items);
    return items;
  }, []);

  const sendWorkspaceFile = useCallback(
    async (input: {
      readonly fromMachineId: string;
      readonly toMachineId: string;
      readonly sourceChatId?: string;
      readonly sourcePath: string;
      readonly confirmRelay?: boolean;
    }): Promise<TransferOutcome> => {
      try {
        const data = await api('federation/transfers', input, 'POST');
        const transfer = (data?.transfer ?? data) as FederationTransferRecord;
        await Promise.all([loadTransfers().catch(() => undefined), reloadStatus()]);
        return { kind: 'sent', transfer };
      } catch (err: any) {
        if (err?.status === 409 && err?.code === 'relay_confirmation_required') {
          return {
            kind: 'confirm_relay',
            detail: {
              code: err.code,
              message: err.message,
              sizeBytes: err.detail?.sizeBytes,
              softSingleLimitBytes: err.detail?.softSingleLimitBytes,
              relayTotalBytes: err.detail?.relayTotalBytes,
              hardMonthlyLimitBytes: err.detail?.hardMonthlyLimitBytes
            }
          };
        }
        throw err;
      }
    },
    [loadTransfers, reloadStatus]
  );

  const uploadFileToMachine = useCallback(
    async (input: {
      readonly toMachineId: string;
      readonly file: File;
      readonly confirmRelay?: boolean;
    }): Promise<TransferOutcome> => {
      const response = await fetch(
        '/api/federation/transfers?toMachineId=' + encodeURIComponent(input.toMachineId),
        {
          method: 'POST',
          credentials: 'same-origin',
          headers: {
            'Content-Type': 'application/octet-stream',
            'X-Sidera-Client': 'ui',
            'X-Filename': encodeURIComponent(input.file.name),
            'X-Confirm-Relay': input.confirmRelay ? '1' : '0'
          },
          body: input.file
        }
      );
      const payload = await response.json().catch(() => ({}));
      const code = extractErrorCode(payload);
      if (response.status === 409 && code === 'relay_confirmation_required') {
        return {
          kind: 'confirm_relay',
          detail: {
            code,
            message: payload?.message || '当前未走通 P2P 直连，经枢纽服务器中转将消耗公网流量。',
            sizeBytes: payload?.sizeBytes ?? input.file.size,
            softSingleLimitBytes: payload?.softSingleLimitBytes,
            relayTotalBytes: payload?.relayTotalBytes,
            hardMonthlyLimitBytes: payload?.hardMonthlyLimitBytes
          }
        };
      }
      if (!response.ok) {
        if (response.status === 401 && code === 'remote_auth_required') {
          window.dispatchEvent(new CustomEvent(REMOTE_AUTH_REQUIRED_EVENT));
        }
        throw Object.assign(
          Error(payload?.message || payload?.error?.message || payload?.error || response.statusText || '上传失败'),
          { status: response.status, code, detail: payload }
        );
      }
      const transfer = (payload?.data?.transfer ?? payload?.transfer ?? payload?.data) as FederationTransferRecord;
      await Promise.all([loadTransfers().catch(() => undefined), reloadStatus()]);
      return { kind: 'sent', transfer };
    },
    [loadTransfers, reloadStatus]
  );

  const syncCatalog = useCallback(
    async (input: {
      readonly fromMachineId: string;
      readonly toMachineId: string;
      readonly skillIds?: readonly string[];
      readonly roleIds?: readonly string[];
    }): Promise<{ readonly syncedSkills: number; readonly syncedRoles: number }> => {
      const data = await api('federation/catalog-sync', input, 'POST');
      const result = {
        syncedSkills: Number(data?.syncedSkills ?? 0),
        syncedRoles: Number(data?.syncedRoles ?? 0)
      };
      await Promise.all([reloadStatus(), reloadPanorama()]);
      window.dispatchEvent(
        new CustomEvent('notice', { detail: `已同步 ${result.syncedSkills} 个技能、${result.syncedRoles} 个智能体` })
      );
      return result;
    },
    [reloadStatus, reloadPanorama]
  );

  const updateTrafficLimits = useCallback(
    async (input: { readonly softSingleLimitBytes?: number; readonly hardMonthlyLimitBytes?: number }) => {
      await api('federation/traffic-limits', input, 'PATCH');
      await reloadStatus();
      window.dispatchEvent(new CustomEvent('notice', { detail: '已更新枢纽流量保护线' }));
    },
    [reloadStatus]
  );

  const openModal = useCallback((initialTab?: number) => {
    const tabIndex = typeof initialTab === 'number' && Number.isInteger(initialTab) ? initialTab : 0;
    if (renderModalRef.current) {
      popRef.current(renderModalRef.current(tabIndex));
    }
  }, []);

  return {
    supported: supportState === 'supported',
    ready: supportState !== 'unknown',
    isFederated,
    status,
    panorama,
    panoramaSupported,
    panoramaSource,
    machines,
    selfMachine,
    activeMachineId: effectiveRemoteId,
    activeMachine,
    activeScopeKey: effectiveRemoteId ?? 'self',
    activeScopeMachineId,
    isRemoteMachine,
    isOfflineSnapshot,
    snapshotAt,
    displayMap,
    localDisplayPrefs,
    rangeFilters,
    systemsFilters,
    outbox,
    transfers,
    openModal,
    reloadStatus,
    reloadPanorama,
    schedulePanoramaRefresh,
    selectMachine,
    openScopedTarget,
    setRangeFilter,
    locateMachineInFilter,
    setSystemsFilter,
    updateMachineDisplay,
    clearMachineDisplayPref,
    resetMachineDisplayName,
    distributeCatalog,
    loadOutbox,
    queueOutbox,
    createEnrollment,
    connectUplink,
    disconnectUplink,
    removeMachine,
    loadTransfers,
    sendWorkspaceFile,
    uploadFileToMachine,
    syncCatalog,
    updateTrafficLimits
  };
}
