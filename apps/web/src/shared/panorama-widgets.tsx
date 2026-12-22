import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode
} from 'react';
import { createPortal } from 'react-dom';
import {
  Activity,
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronRight,
  CloudOff,
  Columns3,
  Folder,
  GitBranch,
  Laptop,
  Pin,
  Plus,
  Search,
  Send,
  Waypoints,
  X
} from 'lucide-react';
import { date, Empty, useApp } from './core';
import {
  computeMachineDisplayMap,
  splitMachineLabelTail,
  type DistributeCatalogResult,
  type FederationController,
  type MachineDisplayInfo,
  type PanoramaChat,
  type PanoramaMachine,
  type PanoramaProject,
  type PanoramaRoleAsset,
  type PanoramaRoleInstance,
  type PanoramaSkillAsset,
  type PanoramaSkillInstance,
  type RangeFilterSection
} from './federation-context';

export {
  abbreviateMachineLabel,
  computeMachineDisplayMap,
  middleTruncateLabel,
  splitMachineLabelTail
} from './federation-context';

export type {
  FederationController,
  MachineDisplayInfo,
  PanoramaChat,
  PanoramaMachine,
  PanoramaProject,
  PanoramaRoleAsset,
  PanoramaRoleInstance,
  PanoramaSkillAsset,
  PanoramaSkillInstance,
  RangeFilterSection
} from './federation-context';

const CHAT_GROUP_STORAGE_PREFIX = 'astra:fed-chat-groups:';
const FOLDED_PROJECTS_STORAGE_PREFIX = 'astra:fed-folded-projects:';
const FOLDED_SUBGROUPS_STORAGE_PREFIX = 'astra:fed-folded-subgroups:';
const FED_ACTIVE_RUN_STATES: readonly string[] = [
  'preparing',
  'running',
  'accepted',
  'dispatching',
  'waiting',
  'waiting_approval'
];

function readJsonRecord(key: string): Record<string, boolean> {
  if (typeof localStorage === 'undefined') return {};
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'boolean') out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function writeJsonRecord(key: string, value: Record<string, boolean>): void {
  if (typeof localStorage === 'undefined') return;
  try {
    if (Object.keys(value).length === 0) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore storage failures in restricted contexts.
  }
}

export function isMobileViewport(app?: any): boolean {
  if (app?.mobile) return true;
  if (typeof window === 'undefined') return false;
  try {
    if (typeof window.matchMedia === 'function') {
      return window.matchMedia('(max-width: 800px)').matches;
    }
  } catch {
    // matchMedia can be unavailable in test environments.
  }
  return false;
}

function fallbackPanoramaMachine(machine: any): PanoramaMachine {
  const reachability: PanoramaMachine['reachability'] = machine.isSelf
    ? 'local'
    : machine.online
      ? 'online'
      : machine.hasSnapshot
        ? 'offline_snapshot'
        : 'unreachable_unknown';
  return {
    machineId: machine.machineId,
    label: machine.label || machine.hostname || machine.machineId,
    alias: machine.alias ?? null,
    hostname: machine.hostname || '',
    platform: machine.platform || '',
    isSelf: Boolean(machine.isSelf),
    online: Boolean(machine.online),
    reachability,
    snapshotUpdatedAt: machine.snapshotUpdatedAt ?? null,
    lastSeenAt: machine.lastSeenAt ?? null,
    queuedOutboxCount: machine.queuedOutboxCount ?? 0,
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
    runtimesSummary: { totalCount: 0, availableCount: 0, issueCount: 0, updatableCount: null },
    connectionsSummary: {
      mcpCount: 0,
      mcpIssueCount: 0,
      credentialCount: null,
      memoryCount: null,
      hasFullVisibility: false
    }
  };
}

export function getPanoramaMachines(fed: FederationController | null | undefined): PanoramaMachine[] {
  if (!fed) return [];
  const list = fed.panorama?.machines?.length ? fed.panorama.machines : fed.machines ?? [];
  const seen = new Set<string>();
  const out: PanoramaMachine[] = [];
  for (const raw of list) {
    if (!raw?.machineId || seen.has(raw.machineId)) continue;
    seen.add(raw.machineId);
    out.push('counts' in raw && raw.counts ? (raw as PanoramaMachine) : fallbackPanoramaMachine(raw));
  }
  return out;
}

export function getDisplayInfo(
  fed: FederationController | null | undefined,
  machineId: string,
  fallbackLabel?: string
): MachineDisplayInfo {
  const existing = fed?.displayMap?.get(machineId);
  if (existing) return existing;
  const raw = fallbackLabel || machineId;
  const split = splitMachineLabelTail(raw);
  return {
    machineId,
    fullLabel: raw,
    headerLabel: raw,
    headLabel: split.head,
    tailLabel: split.tail,
    shortLabel: raw,
    alias: null,
    rawLabel: raw,
    hostname: '',
    collisionCode: '',
    hasCollision: false,
    isLocalOverride: false
  };
}

/**
 * Uniform instance read-only decision: when the machine summary is known it is
 * the single source of truth (an online machine's panorama projection may
 * carry isSnapshot=true); only fall back to inst.isSnapshot when machine is missing.
 */
export function isInstanceReadOnly(
  fed: FederationController | null | undefined,
  machine: PanoramaMachine | null | undefined,
  instance: any,
  isCurrentScope = false
): boolean {
  if (machine) {
    return Boolean(
      !machine.online ||
        machine.reachability === 'offline_snapshot' ||
        machine.reachability === 'unreachable_unknown' ||
        (isCurrentScope && fed?.isOfflineSnapshot)
    );
  }
  return Boolean(instance?.isSnapshot);
}

export function machineReachabilityLabel(machine: PanoramaMachine | null | undefined): string {
  if (!machine) return '未连接';
  if (machine.online) return '在线';
  if (machine.reachability === 'offline_snapshot' || machine.snapshotUpdatedAt) return '离线快照';
  if (machine.reachability === 'unreachable_unknown') return '未知（未同步）';
  return '离线';
}

export function MachineCollisionCode({ info }: { readonly info?: MachineDisplayInfo | null }) {
  if (!info?.hasCollision || !info.collisionCode) return null;
  return (
    <span className="fedCollisionCode fedTabular" title={`唯一识别码 ${info.collisionCode}`}>
      {info.collisionCode}
    </span>
  );
}

export function MachineName({
  info,
  full = false
}: {
  readonly info: MachineDisplayInfo;
  readonly full?: boolean;
}) {
  if (full || !info.tailLabel || !info.headLabel) {
    return <span className="cut">{info.fullLabel}</span>;
  }
  return (
    <span className="fedNamePair">
      <span className="fedNameHead cut">{info.headLabel}</span>
      <span className="fedNameTail">{info.tailLabel}</span>
    </span>
  );
}

export function MachineShortBadge({
  info,
  className = ''
}: {
  readonly info: MachineDisplayInfo;
  readonly className?: string;
}) {
  const code = info.hasCollision ? info.collisionCode : '';
  let base = info.shortLabel || '';
  if (code && base.endsWith(code)) base = base.slice(0, -code.length);
  return (
    <span className={`fedMachineShortBadge ${className}`.trim()} title={info.fullLabel}>
      {base && <span className="fedShortText">{base}</span>}
      {code && <span className="fedShortCode fedTabular">{code}</span>}
    </span>
  );
}

export function getDisplayMapFor(
  fed: FederationController | null | undefined,
  machines: readonly PanoramaMachine[]
): ReadonlyMap<string, MachineDisplayInfo> {
  if (fed?.displayMap && fed.displayMap.size > 0) return fed.displayMap;
  return computeMachineDisplayMap(
    machines.map((m) => ({
      machineId: m.machineId,
      label: m.label,
      alias: m.alias,
      hostname: m.hostname
    }))
  );
}

function displayCount(n: number): string {
  const value = Math.max(0, Math.round(Number.isFinite(n) ? n : 0));
  return value > 99 ? '99+' : String(value);
}

function snapshotClock(iso?: string | null): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function machineOfflineStatusText(m: PanoramaMachine): string {
  if (m.reachability === 'offline_snapshot' || m.snapshotUpdatedAt) {
    const clock = snapshotClock(m.snapshotUpdatedAt);
    return clock ? `快照 ${clock}` : '快照';
  }
  return '离线';
}

function machineRangeStatusText(m: PanoramaMachine): string {
  if (!m.online) return machineOfflineStatusText(m);
  if (m.counts?.needsMeCount > 0) return `待处理 ${displayCount(m.counts.needsMeCount)}`;
  if (m.counts?.runningChatCount > 0) return `运行 ${displayCount(m.counts.runningChatCount)}`;
  return '';
}

export function isMachineInRange(
  fed: FederationController | null | undefined,
  section: RangeFilterSection,
  machineId: string
): boolean {
  const selected = fed?.rangeFilters?.[section]?.selectedMachineIds;
  if (!selected) return true;
  return selected.includes(machineId);
}

export function rangeMachineSet(
  fed: FederationController | null | undefined,
  section: RangeFilterSection
): ReadonlySet<string> | null {
  const selected = fed?.rangeFilters?.[section]?.selectedMachineIds;
  if (!selected) return null;
  return new Set(selected);
}

export function assetMatchesRange(
  fed: FederationController | null | undefined,
  section: RangeFilterSection,
  asset: { readonly instances: readonly { readonly machineId: string }[] },
  quickShared: boolean
): boolean {
  const selected = rangeMachineSet(fed, section);
  if (selected && !asset.instances.some((inst) => selected.has(inst.machineId))) return false;
  if (quickShared) {
    const installed = 'installedCount' in asset ? Number((asset as any).installedCount ?? 0) : 0;
    if (installed < 2) return false;
  }
  return true;
}

function searchMachineScore(
  query: string,
  fields: readonly (string | null | undefined)[]
): number | null {
  const q = query.normalize('NFKC').trim().toLowerCase();
  if (!q) return 0;
  const normalized = fields
    .filter((f): f is string => typeof f === 'string' && f.trim().length > 0)
    .map((f) => f.normalize('NFKC').trim().toLowerCase());
  if (normalized.some((f) => f === q)) return 0;
  if (normalized.some((f) => f.startsWith(q))) return 1;
  if (normalized.some((f) => f.includes(q))) return 2;
  return null;
}

function sortMachinesForQuery(
  machines: readonly PanoramaMachine[],
  displayMap: ReadonlyMap<string, MachineDisplayInfo>,
  query: string
): PanoramaMachine[] {
  const q = query.trim();
  if (!q) return [...machines];
  const scored: Array<{ machine: PanoramaMachine; score: number; index: number }> = [];
  machines.forEach((machine, index) => {
    const info = displayMap.get(machine.machineId);
    const score = searchMachineScore(q, [
      info?.fullLabel,
      info?.rawLabel,
      machine.label,
      machine.alias,
      info?.alias,
      machine.hostname,
      machine.machineId,
      info?.collisionCode
    ]);
    if (score !== null) scored.push({ machine, score, index });
  });
  scored.sort((a, b) => a.score - b.score || a.index - b.index);
  return scored.map((s) => s.machine);
}

/* ------------------------------------------------------------------ */
/* MachineRangeFilter — fixed single-line multi-select range selector  */
/* ------------------------------------------------------------------ */

export interface MachineRangeFilterProps {
  readonly section: RangeFilterSection;
  readonly className?: string;
}

export function MachineRangeFilter({ section, className = '' }: MachineRangeFilterProps) {
  const app = useApp();
  const fed: FederationController | undefined = app?.federation;
  const machines = useMemo(() => getPanoramaMachines(fed), [fed]);
  const displayMap = useMemo(() => getDisplayMapFor(fed, machines), [fed, machines]);
  const filter = fed?.rangeFilters?.[section] ?? { selectedMachineIds: null, quickActive: false };

  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<string[] | null>(null);
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(50);
  const [pos, setPos] = useState<{ left: number; top: number; width: number; maxHeight: number }>({
    left: 8,
    top: 8,
    width: 336,
    maxHeight: 440
  });
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  const closePopover = useCallback((restoreFocus = true) => {
    setOpen(false);
    if (restoreFocus) {
      window.setTimeout(() => triggerRef.current?.focus({ preventScroll: true }), 0);
    }
  }, []);

  const openPopover = () => {
    const selected = filter.selectedMachineIds;
    setDraft(Array.isArray(selected) ? [...selected] : null);
    setQuery('');
    setLimit(50);
    setOpen(true);
  };

  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const anchor = triggerRef.current;
      if (!anchor) return;
      const rect = anchor.getBoundingClientRect();
      const width = Math.min(336, Math.max(240, window.innerWidth - 24));
      const left = Math.max(8, Math.min(window.innerWidth - width - 8, rect.left));
      const spaceBelow = window.innerHeight - rect.bottom - 8;
      const spaceAbove = rect.top - 8;
      const openUp = spaceBelow < 240 && spaceAbove > spaceBelow;
      const maxHeight = Math.max(180, Math.min(440, (openUp ? spaceAbove : spaceBelow) - 12));
      const top = openUp ? Math.max(8, rect.top - maxHeight - 6) : rect.bottom + 6;
      setPos({ left, top, width, maxHeight });
    };
    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onPointer = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (popRef.current?.contains(target)) return;
      if (triggerRef.current?.contains(target)) return;
      closePopover(false);
    };
    document.addEventListener('pointerdown', onPointer, true);
    return () => document.removeEventListener('pointerdown', onPointer, true);
  }, [open, closePopover]);

  useEffect(() => {
    if (!open) return;
    window.setTimeout(() => {
      searchRef.current?.focus({ preventScroll: true });
    }, 0);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onEscape = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      closePopover();
    };
    document.addEventListener('keydown', onEscape, true);
    return () => document.removeEventListener('keydown', onEscape, true);
  }, [open, closePopover]);

  if (!fed?.isFederated) return null;

  const selected = filter.selectedMachineIds;
  let triggerText = `机器: 全部 (${machines.length})`;
  if (Array.isArray(selected)) {
    if (selected.length === 1) {
      const info = displayMap.get(selected[0]);
      triggerText = `机器: ${info?.shortLabel || selected[0]}`;
    } else if (selected.length > 1) {
      triggerText = `机器: 已选 ${displayCount(selected.length)} 台`;
    } else {
      triggerText = '机器: 全部 (' + machines.length + ')';
    }
  }
  const quickLabel = section === 'chats' ? '待处理' : '多机共有';
  const quickActive = Boolean(filter.quickActive);

  const allIds = machines.map((m) => m.machineId);
  const checkedIds = draft === null ? allIds : draft;
  const checkedSet = new Set(checkedIds);
  const toggleMachine = (machineId: string) => {
    setDraft((cur) => {
      const current = cur === null ? allIds : cur;
      if (current.includes(machineId)) return current.filter((id) => id !== machineId);
      return [...current.filter((id) => allIds.includes(id)), machineId];
    });
  };
  const toggleAll = (nextChecked: boolean) => {
    setDraft(nextChecked ? null : []);
  };
  const applyDraft = () => {
    if (draft !== null && draft.length === 0) return;
    fed.setRangeFilter(section, {
      selectedMachineIds: draft === null ? null : [...draft]
    });
    closePopover();
  };
  const clearAllFilters = () => {
    fed.setRangeFilter(section, { selectedMachineIds: null, quickActive: false });
    closePopover();
  };

  const q = query.trim().toLowerCase();
  const searched = sortMachinesForQuery(machines, displayMap, query);
  const onlineMachines = q ? searched : machines.filter((m) => m.online);
  const offlineMachines = q
    ? []
    : machines.filter((m) => !m.online && (m.reachability === 'offline_snapshot' || Boolean(m.snapshotUpdatedAt)));
  const unknownMachines = q
    ? []
    : machines.filter(
        (m) =>
          !m.online &&
          m.reachability === 'unreachable_unknown' &&
          !m.snapshotUpdatedAt
      );
  const unorderedList = q
    ? searched
    : [...onlineMachines, ...offlineMachines, ...unknownMachines];
  const limitedMachines = unorderedList.slice(0, limit);
  const remainingCount = unorderedList.length - limitedMachines.length;

  const renderOption = (m: PanoramaMachine) => {
    const info = displayMap.get(m.machineId) || getDisplayInfo(fed, m.machineId, m.label);
    const checked = checkedSet.has(m.machineId);
    const statusText = machineRangeStatusText(m);
    const statusTone = !m.online
      ? 'offline'
      : Number(m.counts?.needsMeCount || 0) > 0
        ? 'need'
        : Number(m.counts?.runningChatCount || 0) > 0
          ? 'run'
          : '';
    const secondLine =
      info.alias && info.alias !== info.fullLabel
        ? `${info.alias}${info.hasCollision && info.hostname ? ` · ${info.hostname}` : ''}`
        : info.hasCollision
          ? info.hostname || m.machineId
          : '';
    return (
      <div
        key={m.machineId}
        className={`fedRangeOptionRow${checked ? ' selected' : ''}${draft === null ? ' bulk' : ''}`}
        data-machine-id={m.machineId}
      >
        <button
          type="button"
          role="checkbox"
          aria-checked={checked}
          className="fedRangeOption"
          onClick={() => toggleMachine(m.machineId)}
        >
          <span className={`fedRangeCheck${checked ? ' on' : ''}`} aria-hidden="true">
            {checked && <Check />}
          </span>
          <span className="grow fedRangeOptionMeta">
            <span className="line fedRangeOptionName">
              <b className="grow cut" title={info.fullLabel}>
                <MachineName info={info} />
              </b>
              <MachineCollisionCode info={info} />
            </span>
            {secondLine && <small className="cut">{secondLine}</small>}
          </span>
          {statusText && (
            <span className={`fedRangeStatus ${statusTone}`}>{statusText}</span>
          )}
        </button>
      </div>
    );
  };

  const onPopoverKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closePopover();
      return;
    }
    if (e.key === 'Enter' && e.target === searchRef.current) {
      e.preventDefault();
      applyDraft();
      return;
    }
    if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) {
      const options = [...(popRef.current?.querySelectorAll<HTMLButtonElement>('.fedRangeOption') ?? [])];
      if (!options.length) return;
      const currentIndex = options.indexOf(document.activeElement as HTMLButtonElement);
      let next = currentIndex;
      if (e.key === 'ArrowDown') next = currentIndex < 0 ? 0 : Math.min(options.length - 1, currentIndex + 1);
      else if (e.key === 'ArrowUp') next = currentIndex < 0 ? options.length - 1 : Math.max(0, currentIndex - 1);
      else if (e.key === 'Home') next = 0;
      else if (e.key === 'End') next = options.length - 1;
      if (next >= 0 && options[next]) {
        e.preventDefault();
        options[next].focus({ preventScroll: true });
        options[next].scrollIntoView?.({ block: 'nearest' });
      }
    }
  };

  const draftCount = draft === null ? machines.length : draft.length;

  return (
    <div className={`fedRangeBar ${className}`.trim()} data-section={section}>
      <button
        ref={triggerRef}
        type="button"
        className="fedRangeTrigger"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`机器范围筛选：${triggerText}`}
        onClick={() => (open ? closePopover() : openPopover())}
      >
        <span className="grow cut">{triggerText}</span>
        <ChevronDown aria-hidden="true" />
      </button>
      <button
        type="button"
        className="fedRangeQuick"
        aria-pressed={quickActive}
        onClick={() => fed.setRangeFilter(section, { quickActive: !quickActive })}
      >
        {quickLabel}
      </button>

      {open &&
        createPortal(
          <div
            className="fedRangeScrim"
            onMouseDown={(e) => {
              if (e.target === e.currentTarget) closePopover();
            }}
          >
            <div
              ref={popRef}
              className="fedRangePop"
              role="dialog"
              aria-modal="true"
              aria-label="选择机器范围"
              tabIndex={-1}
              style={{
                left: pos.left,
                top: pos.top,
                width: pos.width,
                maxHeight: pos.maxHeight
              }}
              onKeyDown={onPopoverKeyDown}
            >
              <div className="fedRangePopFixedTop">
                <div className="search line fedRangeSearch">
                  <Search aria-hidden="true" />
                  <input
                    ref={searchRef}
                    aria-label="搜索名称、别名或代号"
                    placeholder="搜索名称、别名或代号"
                    value={query}
                    onChange={(e) => {
                      setQuery(e.target.value);
                      setLimit(50);
                    }}
                  />
                  {query && (
                    <button
                      type="button"
                      aria-label="清空搜索"
                      onClick={() => {
                        setQuery('');
                        setLimit(50);
                        searchRef.current?.focus();
                      }}
                    >
                      <X />
                    </button>
                  )}
                </div>
                <div className="fedRangeAllRow">
                  <button
                    type="button"
                    role="checkbox"
                    aria-checked={draft === null}
                    className="fedRangeAllBtn"
                    onClick={() => toggleAll(draft !== null)}
                  >
                    <span className={`fedRangeCheck${draft === null ? ' on' : ''}`} aria-hidden="true">
                      {draft === null && <Check />}
                    </span>
                    <span className="grow">全部机器 ({machines.length})</span>
                  </button>
                </div>
              </div>

              <div className="fedRangeScroll scroll" role="group" aria-label="机器列表">
                {!q && onlineMachines.length > 0 && (
                  <>
                    <div className="fedRangeSectionLabel">在线 {onlineMachines.length}</div>
                    {limitedMachines.filter((m) => onlineMachines.includes(m)).map(renderOption)}
                  </>
                )}
                {!q && offlineMachines.length > 0 && (
                  <>
                    <div className="fedRangeSectionLabel">离线 {offlineMachines.length}</div>
                    {limitedMachines.filter((m) => offlineMachines.includes(m)).map(renderOption)}
                  </>
                )}
                {!q && unknownMachines.length > 0 && (
                  <>
                    <div className="fedRangeSectionLabel">未知 {unknownMachines.length}</div>
                    {limitedMachines.filter((m) => unknownMachines.includes(m)).map(renderOption)}
                  </>
                )}
                {q && (
                  <>
                    <div className="fedRangeSectionLabel">搜索结果 {unorderedList.length}</div>
                    {limitedMachines.map(renderOption)}
                  </>
                )}
                {unorderedList.length === 0 && <small className="fedRangeEmpty">没有匹配的机器</small>}
                {remainingCount > 0 && (
                  <button
                    type="button"
                    className="fedRangeMoreBtn"
                    onClick={() => setLimit((n) => n + 50)}
                  >
                    继续显示 {Math.min(50, remainingCount)} 项
                  </button>
                )}
              </div>

              <div className="fedRangePopFixedFoot">
                <button type="button" className="border" onClick={clearAllFilters}>
                  清除筛选
                </button>
                <label className="line fedRangeApplyWrap">
                  <span className="grow" />
                  <button
                    type="button"
                    className="primary fedRangeApplyBtn"
                    disabled={draft !== null && draft.length === 0}
                    onClick={applyDraft}
                  >
                    应用 ({draft === null ? machines.length : draftCount})
                  </button>
                </label>
              </div>
            </div>
          </div>,
          document.body
        )}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Asset distribution badge                                            */
/* ------------------------------------------------------------------ */

export interface AssetBadgeModel {
  readonly text: string;
  readonly tone: 'single' | 'shared' | 'diff' | 'unknown';
  readonly title: string;
  readonly unknownCount: number;
}

export function computeAssetBadge(asset: {
  readonly installedCount?: number;
  readonly applicableCount?: number;
  readonly unknownMachineIds?: readonly string[];
  readonly hasVariantDiff?: boolean;
}): AssetBadgeModel {
  const k = Math.max(0, Number(asset.installedCount ?? 0));
  const d = Math.max(k, Number(asset.applicableCount ?? k));
  const u = asset.unknownMachineIds?.length ?? 0;
  const diff = Boolean(asset.hasVariantDiff);
  const title = `已装 ${k}/${d}${u > 0 ? ` · ${u} 台未知` : ''}${diff ? ' · 存在差异' : ''}`;
  if (u > 0) {
    if (diff) return { text: `${displayCount(k)}台 !`, tone: 'diff', title, unknownCount: u };
    if (k <= 0) return { text: '仅快照', tone: 'unknown', title, unknownCount: u };
    return { text: `${displayCount(k)}台 ?`, tone: 'unknown', title, unknownCount: u };
  }
  if (k <= 1) {
    if (diff) return { text: '单机 !', tone: 'diff', title, unknownCount: 0 };
    return { text: '单机', tone: 'single', title, unknownCount: 0 };
  }
  if (diff) return { text: `${displayCount(k)}/${displayCount(d)} !`, tone: 'diff', title, unknownCount: 0 };
  return { text: `${displayCount(k)}/${displayCount(d)}`, tone: 'shared', title, unknownCount: 0 };
}

export function AssetDistributionBadge({
  asset,
  kind = 'role'
}: {
  readonly asset: PanoramaRoleAsset | PanoramaSkillAsset;
  readonly kind?: 'role' | 'skill';
}) {
  const app = useApp();
  const fed: FederationController | undefined = app?.federation;
  if (!fed?.isFederated) return null;
  const model = computeAssetBadge(asset);
  return (
    <span
      className="fedAssetSlot"
      data-asset-kind={kind}
      data-asset-key={(asset as any).assetKey}
    >
      <span
        className={`fedAssetBadge ${model.tone}`}
        title={model.title}
        aria-label={`${(asset as any).name || ''}：${model.title}`}
      >
        {model.text}
      </span>
    </span>
  );
}

/* ------------------------------------------------------------------ */
/* Machine grouped chat tree (/chats default machine view)             */
/* ------------------------------------------------------------------ */

export interface MachineChatGroupsProps {
  readonly archived?: boolean;
  readonly onOpenChat?: (machine: PanoramaMachine, chat: PanoramaChat) => void;
  readonly onOpenProject?: (machine: PanoramaMachine, project: PanoramaProject) => void;
  readonly onNewChat?: (
    machine: PanoramaMachine,
    directory?: string,
    tag?: { main?: string; sub?: string; branch?: string }
  ) => void;
  readonly renderActiveMachineBody?: (machine: PanoramaMachine) => ReactNode;
}

function machineNeedsCount(m: PanoramaMachine): number {
  const projectNeeds = Array.isArray(m.projects)
    ? m.projects.reduce((sum, p) => sum + Number(p.needsMeCount || 0), 0)
    : 0;
  const chatNeeds = Array.isArray(m.chats)
    ? m.chats.filter((c) => c.needsAttention && c.status !== 'archived').length
    : 0;
  return Math.max(Number(m.counts?.needsMeCount || 0), projectNeeds, chatNeeds);
}

function machineRunningCount(m: PanoramaMachine): number {
  const chatRunning = Array.isArray(m.chats)
    ? m.chats.filter((c) => c.isRunning && c.status !== 'archived').length
    : 0;
  return Math.max(Number(m.counts?.runningChatCount || 0), chatRunning);
}

function machinePriorityRank(m: PanoramaMachine, activeMachineId: string): number {
  if (m.machineId === activeMachineId) return 0;
  if (m.online && machineNeedsCount(m) > 0) return 1;
  if (m.isSelf) return 2;
  if (m.online && machineRunningCount(m) > 0) return 3;
  if (m.online) return 4;
  return 5;
}

export function MachineChatGroups({
  archived = false,
  onOpenChat,
  onOpenProject,
  onNewChat,
  renderActiveMachineBody
}: MachineChatGroupsProps = {}) {
  const app = useApp();
  const fed: FederationController | undefined = app?.federation;
  const machines = useMemo(() => getPanoramaMachines(fed), [fed]);
  const displayMap = useMemo(() => getDisplayMapFor(fed, machines), [fed, machines]);
  const isMobile = isMobileViewport(app);
  const selfId = fed?.selfMachine?.machineId || fed?.panorama?.selfMachineId || machines.find((m) => m.isSelf)?.machineId || 'default';
  const storageKey = CHAT_GROUP_STORAGE_PREFIX + selfId;
  const foldedProjectsStorageKey = FOLDED_PROJECTS_STORAGE_PREFIX + selfId;
  const foldedSubgroupsStorageKey = FOLDED_SUBGROUPS_STORAGE_PREFIX + selfId;
  const activeScopeMachineId = fed?.activeScopeMachineId || selfId;
  const selected = fed?.rangeFilters?.chats?.selectedMachineIds ?? null;
  const quickActive = Boolean(fed?.rangeFilters?.chats?.quickActive);

  const [manual, setManual] = useState<Record<string, boolean>>(() => readJsonRecord(storageKey));
  const [foldedProjects, setFoldedProjects] = useState<Record<string, boolean>>(() =>
    readJsonRecord(foldedProjectsStorageKey)
  );
  const [foldedSubgroups, setFoldedSubgroups] = useState<Record<string, boolean>>(() =>
    readJsonRecord(foldedSubgroupsStorageKey)
  );
  const [autoExpanded, setAutoExpanded] = useState<Set<string> | null>(null);
  const [showAllGroups, setShowAllGroups] = useState(false);
  const autoInitRef = useRef<string>('');
  const orderRef = useRef<string[]>([]);
  const orderKeyRef = useRef('');

  useEffect(() => {
    const stored = readJsonRecord(storageKey);
    setManual(stored);
  }, [storageKey]);

  useEffect(() => {
    setFoldedProjects(readJsonRecord(foldedProjectsStorageKey));
  }, [foldedProjectsStorageKey]);

  useEffect(() => {
    setFoldedSubgroups(readJsonRecord(foldedSubgroupsStorageKey));
  }, [foldedSubgroupsStorageKey]);

  // Freeze the first-open expansion budget once so heartbeats never open groups.
  const source = fed?.panoramaSource;
  const readyForAuto = source !== undefined && source !== null ? source !== 'loading' && source !== 'none' : machines.length > 0;
  useEffect(() => {
    if (!fed?.isFederated || !machines.length || !readyForAuto) return;
    if (autoInitRef.current === selfId) return;
    autoInitRef.current = selfId;
    const ordered = [...machines].sort(
      (a, b) => machinePriorityRank(a, activeScopeMachineId) - machinePriorityRank(b, activeScopeMachineId)
    );
    const eligible = ordered.filter(
      (m) =>
        m.machineId === activeScopeMachineId ||
        (m.online && machineNeedsCount(m) > 0) ||
        m.isSelf ||
        (m.online && machineRunningCount(m) > 0)
    );
    const limit = isMobile ? 1 : 2;
    setAutoExpanded(new Set(eligible.slice(0, limit).map((m) => m.machineId)));
  }, [fed?.isFederated, machines, readyForAuto, selfId, activeScopeMachineId, isMobile]);

  if (!fed?.isFederated) return null;

  const selectedSet = selected ? new Set(selected) : null;
  const rangeMachines = machines.filter((m) => !selectedSet || selectedSet.has(m.machineId));
  const filteredMachines = rangeMachines.filter((m) => {
    if (!quickActive) return true;
    if (machineNeedsCount(m) > 0) return true;
    return (m.chats ?? []).some((c) => c.needsAttention && c.status !== 'archived');
  });
  const computedOrdered = [...filteredMachines].sort((a, b) => {
    const rankDiff = machinePriorityRank(a, activeScopeMachineId) - machinePriorityRank(b, activeScopeMachineId);
    if (rankDiff !== 0) return rankDiff;
    return machines.findIndex((m) => m.machineId === a.machineId) - machines.findIndex((m) => m.machineId === b.machineId);
  });
  const orderKey = `${quickActive ? 'q' : 'a'}:${selectedSet ? [...selectedSet].sort().join(',') : 'all'}:${filteredMachines
    .map((m) => m.machineId)
    .sort()
    .join(',')}`;
  if (orderKeyRef.current !== orderKey) {
    orderKeyRef.current = orderKey;
    orderRef.current = computedOrdered.map((m) => m.machineId);
  }
  const machineById = new Map(filteredMachines.map((m) => [m.machineId, m]));
  const orderedMachines = orderRef.current
    .map((id) => machineById.get(id))
    .filter((m): m is PanoramaMachine => Boolean(m));
  for (const m of computedOrdered) {
    if (!orderedMachines.includes(m)) orderedMachines.push(m);
  }

  const isExpanded = (machineId: string): boolean => {
    if (Object.prototype.hasOwnProperty.call(manual, machineId)) return Boolean(manual[machineId]);
    return Boolean(autoExpanded?.has(machineId));
  };
  const toggleGroup = (machineId: string) => {
    const nextExpanded = !isExpanded(machineId);
    setManual((prev) => {
      const next = { ...prev, [machineId]: nextExpanded };
      writeJsonRecord(storageKey, next);
      return next;
    });
  };
  const projectFoldKey = (machineId: string, projectKey: string): string =>
    `${archived ? 'arch:' : ''}${machineId}:${projectKey}`;
  const isProjectFolded = (machineId: string, projectKey: string): boolean =>
    Boolean(foldedProjects[projectFoldKey(machineId, projectKey)]);
  const toggleProject = (machineId: string, projectKey: string) => {
    const key = projectFoldKey(machineId, projectKey);
    setFoldedProjects((prev) => {
      const next = { ...prev };
      if (next[key]) delete next[key];
      else next[key] = true;
      writeJsonRecord(foldedProjectsStorageKey, next);
      return next;
    });
  };
  const subGroupFoldKey = (machineId: string, projectKey: string, branch: string, sub: string): string =>
    `${archived ? 'arch:' : ''}${machineId}:${projectKey}:${branch || ''}:${sub}`;
  const isSubGroupFolded = (key: string): boolean => Boolean(foldedSubgroups[key]);
  const toggleSubGroup = (key: string) => {
    setFoldedSubgroups((prev) => {
      const next = { ...prev };
      if (next[key]) delete next[key];
      else next[key] = true;
      writeJsonRecord(foldedSubgroupsStorageKey, next);
      return next;
    });
  };

  const openChat = (machine: PanoramaMachine, chat: PanoramaChat) => {
    if (onOpenChat) {
      onOpenChat(machine, chat);
      return;
    }
    fed.openScopedTarget(machine.machineId, `chats/${chat.chatId}`);
  };
  const openProject = (machine: PanoramaMachine, project: PanoramaProject) => {
    if (onOpenProject) {
      onOpenProject(machine, project);
      return;
    }
    fed.openScopedTarget(machine.machineId, 'chats', { projectKey: project.projectKey });
  };
  const startNewChat = (
    machine: PanoramaMachine,
    directory?: string,
    tag?: { main?: string; sub?: string; branch?: string }
  ) => {
    const nextTag: { main?: string; sub?: string; branch?: string } = {};
    if (tag?.main) nextTag.main = tag.main;
    if (tag?.sub) nextTag.sub = tag.sub;
    if (tag?.branch) nextTag.branch = tag.branch;
    const hasTag = Object.keys(nextTag).length > 0;
    if (onNewChat) {
      onNewChat(machine, directory, hasTag ? nextTag : undefined);
      return;
    }
    fed.openScopedTarget(machine.machineId, 'chats/new', {
      seed: {
        machineId: machine.machineId,
        ...(directory ? { directory } : {}),
        ...(hasTag ? { tag: nextTag } : {})
      }
    });
  };

  // Cross-machine pinned chats (deduped by machineId + chatId).
  const liveActiveNeedsAttention = (c: any) =>
    Boolean(
      c?.queuePaused ||
        c?.needsAttention ||
        c?.unread ||
        (Array.isArray(app?.unread) && app.unread.includes(c?.chatId)) ||
        c?.currentExecutionState === 'waiting' ||
        c?.currentExecutionState === 'failed'
    );
  const pinnedEntries: Array<{ machine: PanoramaMachine; chat: PanoramaChat }> = [];
  if (!archived) {
    const seen = new Set<string>();
    for (const machine of orderedMachines) {
      const useLiveActiveChats = Boolean(
        renderActiveMachineBody &&
          machine.machineId === activeScopeMachineId &&
          machine.online &&
          Array.isArray(app?.chats)
      );
      let loopChats: readonly PanoramaChat[];
      if (useLiveActiveChats) {
        loopChats = ((app?.chats ?? []) as any[]).map((c: any): PanoramaChat => {
          const runState = c?.runState ?? null;
          const currentExecutionState = c?.currentExecutionState;
          return {
            chatId: String(c?.chatId ?? ''),
            title: String(c?.title ?? ''),
            roleId: c?.roleId ?? null,
            directory: c?.directory ?? null,
            topic: c?.topic ?? null,
            subtopic: c?.subtopic ?? null,
            branch: c?.branch ?? null,
            repoRoot: c?.repoRoot ?? c?.directory ?? null,
            isWorktree: Boolean(c?.isWorktree),
            pinnedAt: c?.pinnedAt ?? null,
            status: String(c?.status ?? 'active'),
            runState,
            isRunning: Boolean(
              app?.running === c?.chatId ||
                FED_ACTIVE_RUN_STATES.includes(runState) ||
                FED_ACTIVE_RUN_STATES.includes(currentExecutionState) ||
                c?.currentInputId ||
                c?.currentExecutionId
            ),
            needsAttention: liveActiveNeedsAttention(c),
            updatedAt: String(c?.updatedAt ?? '')
          };
        });
      } else {
        loopChats = machine.chats ?? [];
      }
      for (const chat of loopChats) {
        if (chat.status === 'archived' || !chat.pinnedAt) continue;
        if (quickActive && !chat.needsAttention) continue;
        const key = `${machine.machineId}:${chat.chatId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        pinnedEntries.push({ machine, chat });
      }
    }
  }
  pinnedEntries.sort((a, b) => String(b.chat.pinnedAt || '').localeCompare(String(a.chat.pinnedAt || '')));

  const maxGroups = isMobile ? 5 : 8;
  const baseVisibleIds = new Set(orderedMachines.slice(0, maxGroups).map((m) => m.machineId));
  for (const m of orderedMachines) {
    if (manual[m.machineId] === true || m.machineId === activeScopeMachineId) baseVisibleIds.add(m.machineId);
  }
  const alwaysVisible = orderedMachines.filter((m) => baseVisibleIds.has(m.machineId));
  const hiddenTail = showAllGroups ? [] : orderedMachines.filter((m) => !baseVisibleIds.has(m.machineId));
  const renderMachines = showAllGroups ? orderedMachines : alwaysVisible;
  const hiddenNeeds = hiddenTail.filter((m) => machineNeedsCount(m) > 0).length;

  const renderGroup = (machine: PanoramaMachine) => {
    const info = displayMap.get(machine.machineId) || getDisplayInfo(fed, machine.machineId, machine.label);
    const expanded = isExpanded(machine.machineId);
    const needs = machineNeedsCount(machine);
    const running = machineRunningCount(machine);
    const offline = !machine.online;
    const statusText = offline
      ? machineOfflineStatusText(machine)
      : needs > 0
        ? `!${displayCount(needs)}`
        : running > 0
          ? `>${displayCount(running)}`
          : '';
    const activeChatId = app?.current?.chatId;
    const isActiveMachine = activeScopeMachineId === machine.machineId;

    const allChats = (machine.chats ?? []).filter((c) =>
      archived ? c.status === 'archived' : c.status !== 'archived'
    );
    let chats = archived ? allChats : allChats.filter((c) => !c.pinnedAt);
    if (quickActive) chats = chats.filter((c) => c.needsAttention);
    chats = [...chats].sort((a, b) => {
      const aScore = (isActiveMachine && a.chatId === activeChatId ? 4 : 0) + (a.needsAttention ? 2 : 0) + (a.isRunning ? 1 : 0);
      const bScore = (isActiveMachine && b.chatId === activeChatId ? 4 : 0) + (b.needsAttention ? 2 : 0) + (b.isRunning ? 1 : 0);
      if (aScore !== bScore) return bScore - aScore;
      return String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
    });

    const projects = (machine.projects ?? []).filter((p) => !quickActive || Number(p.needsMeCount || 0) > 0 || chats.some((c) => chatMatchesProject(c, p)));
    const usedChatIds = new Set<string>();
    const projectEntities = projects
      .map((project) => {
        const projectChats = chats.filter((chat) => {
          if (usedChatIds.has(chat.chatId)) return false;
          if (!chatMatchesProject(chat, project)) return false;
          usedChatIds.add(chat.chatId);
          return true;
        });
        return { project, chats: projectChats };
      })
      .filter((entry) =>
        archived
          ? entry.chats.length > 0
          : entry.chats.length > 0 || !quickActive || Number(entry.project.needsMeCount || 0) > 0
      );
    const ungroupedChats = chats.filter((chat) => !usedChatIds.has(chat.chatId));

    const renderChatRow = (chat: PanoramaChat) => {
      const active = isActiveMachine && activeChatId === chat.chatId;
      return (
        <div
          className={`thread line fedMachineChatRow${active ? ' active' : ''}`}
          key={chat.chatId}
          data-active={active}
        >
          <button
            type="button"
            className="fedChatRowButton"
            title={`${info.fullLabel} · ${chat.title}`}
            onClick={() => openChat(machine, chat)}
          >
            {chat.needsAttention && <i className="unread fedNeedDot" title="待处理" aria-label="待处理" />}
            {!offline && (chat.isRunning || chat.runState === 'running') && (
              <span className="pulse" aria-hidden="true" />
            )}
            <span className="grow cut">{chat.title}</span>
            <small className="fedChatTime">{date(chat.updatedAt)}</small>
          </button>
        </div>
      );
    };

    const useActiveTree = Boolean(renderActiveMachineBody && isActiveMachine && !offline);
    const activeTreeNode = useActiveTree ? renderActiveMachineBody!(machine) : null;
    const isGroupEmpty = useActiveTree ? activeTreeNode === null : chats.length === 0 && projectEntities.length === 0;
    return (
      <section
        key={machine.machineId}
        className={`fedMachineGroup${isActiveMachine ? ' active' : ''}${expanded ? ' expanded' : ''}`}
        data-machine-id={machine.machineId}
      >
        <div className="fedMachineGroupRow">
          <button
            type="button"
            className="fedMachineGroupHead"
            aria-expanded={expanded}
            aria-label={`${info.fullLabel}${statusText ? ' · ' + statusText : ''}`}
            title={info.fullLabel}
            onClick={() => toggleGroup(machine.machineId)}
          >
            {expanded ? <ChevronDown aria-hidden="true" /> : <ChevronRight aria-hidden="true" />}
            {machine.online ? (
              <span className="fedGroupHealth ok" aria-hidden="true" />
            ) : (
              <CloudOff className="fedGroupOfflineIcon" aria-hidden="true" />
            )}
            <span className="fedGroupName">
              <MachineName info={info} />
            </span>
            <MachineCollisionCode info={info} />
            {statusText && (
              <span className={`fedGroupStatus${offline ? ' offline' : needs > 0 ? ' need' : ' run'}`}>
                {statusText}
              </span>
            )}
          </button>
          <button
            type="button"
            className="fedMachineAddBtn"
            aria-label={`在 ${info.fullLabel} 新建对话`}
            title={offline ? '机器离线，无法新建对话' : `在 ${info.fullLabel} 新建对话`}
            disabled={offline}
            onClick={(e) => {
              e.stopPropagation();
              if (!offline) startNewChat(machine);
            }}
          >
            <Plus aria-hidden="true" />
          </button>
        </div>
        {expanded && (
          <div className="fedMachineGroupBody">
            {useActiveTree ? (
              <>
                {activeTreeNode}
                {isGroupEmpty && <small className="fedGroupEmpty">暂无对话</small>}
              </>
            ) : (
              <>
                {projectEntities.map(({ project, chats: projectChats }) => {
                  const projectFolded = isProjectFolded(machine.machineId, project.projectKey);
                  const projectNeeds = Number(project.needsMeCount || 0);
                  const summary =
                    isActiveMachine && Array.isArray(app?.summaries)
                      ? app.summaries.find((s: any) => s?.projectKey === project.projectKey)
                      : undefined;
                  const needsCount = summary ? Number(summary.needsMe || 0) : projectNeeds;
                  const inProgressCount = summary ? Number(summary.inProgress || 0) : 0;
                  const totalCount = summary ? Number(summary.total || 0) : Number(project.activeDemandCount || 0);
                  const orderedProjectChats = [...projectChats].sort(
                    (a, b) => Number(b.branch === 'main') - Number(a.branch === 'main')
                  );
                  const subGroups: Array<{ key: string; branch: string; sub: string; xs: PanoramaChat[] }> = [];
                  const subGroupIndex = new Map<string, number>();
                  for (const chat of orderedProjectChats) {
                    const branchRaw = chat.branch || '';
                    const subRaw = chat.subtopic || chat.branch || '';
                    const subKey = JSON.stringify([branchRaw, subRaw]);
                    let index = subGroupIndex.get(subKey);
                    if (index === undefined) {
                      index = subGroups.length;
                      subGroupIndex.set(subKey, index);
                      subGroups.push({ key: subKey, branch: branchRaw.trim(), sub: subRaw.trim(), xs: [] });
                    }
                    subGroups[index]!.xs.push(chat);
                  }
                  return (
                    <div className="fedMachineProject" key={project.projectKey}>
                      <div className="fedMachineProjectRow">
                        <button
                          type="button"
                          className="fedProjectNameBtn grow"
                          aria-expanded={!projectFolded}
                          title={project.directory || project.projectKey}
                          onClick={() => toggleProject(machine.machineId, project.projectKey)}
                        >
                          {projectFolded ? <ChevronRight aria-hidden="true" /> : <ChevronDown aria-hidden="true" />}
                          <Folder aria-hidden="true" />
                          <span className="cut grow">{project.displayName}</span>
                          {projectFolded && !archived && projectNeeds > 0 && (
                            <small className="fedProjectNeed">!{displayCount(projectNeeds)}</small>
                          )}
                          {projectChats.length > 0 && <small className="fedProjectCount">{projectChats.length}</small>}
                        </button>
                        {!archived && (
                          <button
                            type="button"
                            className="fedProjectAddBtn"
                            aria-label={`在 ${project.displayName} 新建对话`}
                            title={offline ? '机器离线，无法新建对话' : `在 ${project.displayName} 新建对话`}
                            disabled={offline}
                            onClick={() => {
                              if (!offline) startNewChat(machine, project.directory || project.projectKey);
                            }}
                          >
                            <Plus aria-hidden="true" />
                          </button>
                        )}
                      </div>
                      {!projectFolded && (
                        <div className="fedProjectBody">
                          {!archived && (
                            <button
                              type="button"
                              className="projectNav fedProjectNav"
                              aria-pressed={Boolean(isActiveMachine && app?.project === project.projectKey)}
                              aria-label={`打开 ${project.displayName} 任务空间`}
                              title={project.directory || project.projectKey}
                              onClick={() => {
                                openProject(machine, project);
                                app?.mob?.(false);
                              }}
                            >
                              <Columns3 aria-hidden="true" />
                              <span className="grow">任务空间</span>
                              {needsCount > 0 && <small className="attn">{displayCount(needsCount)} 待处理</small>}
                              {inProgressCount > 0 && (
                                <small title="推进中">
                                  <Activity aria-hidden="true" />
                                  {displayCount(inProgressCount)}
                                </small>
                              )}
                              {totalCount > 0 && <small title="总任务">{displayCount(totalCount)}</small>}
                            </button>
                          )}
                          {subGroups.length > 0 && (
                            <div className="fedProjectChats">
                              {subGroups.map(({ key: subKey, branch, sub, xs }) => {
                                if (!sub) return <Fragment key={subKey}>{xs.map(renderChatRow)}</Fragment>;
                                const subFoldKey = subGroupFoldKey(machine.machineId, project.projectKey, branch, sub);
                                const subFolded = isSubGroupFolded(subFoldKey);
                                return (
                                  <section className="branchGroup sub fedSubGroup" key={subKey}>
                                    <div className="groupHead line">
                                      <button
                                        type="button"
                                        className="grow fedSubGroupBtn"
                                        aria-expanded={!subFolded}
                                        onClick={() => toggleSubGroup(subFoldKey)}
                                      >
                                        {subFolded ? <ChevronRight aria-hidden="true" /> : <ChevronDown aria-hidden="true" />}
                                        {xs.some((x) => x.isWorktree) ? (
                                          <Waypoints aria-hidden="true" />
                                        ) : (
                                          <GitBranch aria-hidden="true" />
                                        )}
                                        <span className="branchLabel grow">
                                          <span className="cut" title={sub}>
                                            {sub}
                                          </span>
                                          {branch && branch !== sub && (
                                            <code title={branch} className="cut actual">
                                              {branch}
                                            </code>
                                          )}
                                        </span>
                                      </button>
                                      {!archived && (
                                        <button
                                          type="button"
                                          className="fedProjectAddBtn"
                                          aria-label={`在 ${sub} 新建对话`}
                                          title={offline ? '机器离线，无法新建对话' : `在 ${sub} 新建对话`}
                                          disabled={offline}
                                          onClick={() => {
                                            if (!offline) {
                                              startNewChat(
                                                machine,
                                                xs[0]?.directory || project.directory || project.projectKey,
                                                {
                                                  main: xs[0]?.topic || undefined,
                                                  sub: xs[0]?.subtopic || undefined,
                                                  branch: branch || undefined
                                                }
                                              );
                                            }
                                          }}
                                        >
                                          <Plus aria-hidden="true" />
                                        </button>
                                      )}
                                    </div>
                                    {!subFolded && <div className="fedSubChats">{xs.map(renderChatRow)}</div>}
                                  </section>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
                {ungroupedChats.length > 0 && (
                  <div className="fedMachineUngrouped">{ungroupedChats.map(renderChatRow)}</div>
                )}
                {isGroupEmpty && <small className="fedGroupEmpty">暂无对话</small>}
              </>
            )}
            {quickActive && isGroupEmpty && (
              <div className="line fedGroupQuickActions">
                <small className="grow">该机器当前没有待处理项</small>
              </div>
            )}
            {offline && needs > 0 && (
              <small className="fedGroupOfflineHistory">
                离线快照 {machineOfflineStatusText(machine)} · 上次待处理 !{displayCount(needs)}
              </small>
            )}
          </div>
        )}
      </section>
    );
  };

  return (
    <div className="fedChatTree" data-testid="fed-chat-tree">
      {pinnedEntries.length > 0 && (
        <section className="fedPinnedBlock">
          <div className="fedPinnedHead line">
            <Pin aria-hidden="true" />
            <b className="grow">置顶</b>
            <small>{pinnedEntries.length}</small>
          </div>
          {pinnedEntries.map(({ machine, chat }) => {
            const info = displayMap.get(machine.machineId) || getDisplayInfo(fed, machine.machineId, machine.label);
            return (
              <div className="thread line fedPinnedRow" key={`${machine.machineId}:${chat.chatId}`}>
                <button
                  type="button"
                  className="fedChatRowButton"
                  title={`${info.fullLabel} · ${chat.title}`}
                  onClick={() => openChat(machine, chat)}
                >
                  {chat.needsAttention && <i className="unread fedNeedDot" title="待处理" aria-label="待处理" />}
                  {machine.online && (chat.isRunning || chat.runState === 'running') && (
                    <span className="pulse" aria-hidden="true" />
                  )}
                  <span className="grow cut">{chat.title}</span>
                  <MachineShortBadge info={info} />
                </button>
              </div>
            );
          })}
        </section>
      )}
      {renderMachines.map(renderGroup)}
      {renderMachines.length === 0 && <EmptyMachineTree quickActive={quickActive} selectedOnly={Boolean(selectedSet)} />}
      {hiddenTail.length > 0 && (
        <button
          type="button"
          className="fedOtherMachinesBtn"
          onClick={() => setShowAllGroups(true)}
        >
          <span className="grow">其余 {hiddenTail.length} 台{hiddenNeeds > 0 ? ` · 其中 ${hiddenNeeds} 台待处理` : ''}</span>
          <ChevronDown aria-hidden="true" />
        </button>
      )}
      {showAllGroups && orderedMachines.length - alwaysVisible.length > 0 && (
        <button type="button" className="fedOtherMachinesBtn" onClick={() => setShowAllGroups(false)}>
          <span className="grow">收起其余 {orderedMachines.length - alwaysVisible.length} 台</span>
        </button>
      )}
    </div>
  );
}

function chatMatchesProject(chat: PanoramaChat, project: PanoramaProject): boolean {
  const dir = project.directory || project.projectKey;
  if (!dir) return false;
  return (
    chat.repoRoot === dir ||
    chat.directory === dir ||
    (chat.directory ? chat.directory.startsWith(dir.replace(/\/+$/, '') + '/') : false)
  );
}

function EmptyMachineTree({
  quickActive,
  selectedOnly
}: {
  quickActive: boolean;
  selectedOnly: boolean;
}) {
  let text = '暂无对话';
  if (quickActive) text = '当前机器范围内暂无待处理项';
  else if (selectedOnly) text = '所选机器范围内暂无对话';
  return <div className="empty fedChatEmpty">{text}</div>;
}

/* ------------------------------------------------------------------ */
/* TargetMachinePicker — single-select target for /chats/new           */
/* ------------------------------------------------------------------ */

export interface TargetMachinePickerProps {
  readonly value?: string | null;
  readonly onChange?: (machineId: string) => void;
  readonly disabled?: boolean;
}

export function resolveDefaultTargetMachineId(
  fed: FederationController | null | undefined,
  seedMachineId?: string | null
): string {
  const machines = getPanoramaMachines(fed);
  const online = (id?: string | null) => Boolean(id && machines.some((m) => m.machineId === id && m.online));
  const exists = (id?: string | null) => Boolean(id && machines.some((m) => m.machineId === id));
  if (online(seedMachineId)) return seedMachineId as string;
  if (online(fed?.activeScopeMachineId)) return fed!.activeScopeMachineId;
  const selected = fed?.rangeFilters?.chats?.selectedMachineIds;
  if (
    !seedMachineId &&
    !fed?.activeScopeMachineId &&
    Array.isArray(selected) &&
    selected.length === 1 &&
    online(selected[0])
  ) {
    return selected[0];
  }
  if (online(fed?.selfMachine?.machineId)) return fed!.selfMachine!.machineId;
  if (exists(seedMachineId)) return seedMachineId as string;
  if (exists(fed?.activeScopeMachineId)) return fed!.activeScopeMachineId;
  if (exists(fed?.selfMachine?.machineId)) return fed!.selfMachine!.machineId;
  return machines[0]?.machineId || '';
}

export function TargetMachinePicker({ value, onChange, disabled = false }: TargetMachinePickerProps) {
  const app = useApp();
  const fed: FederationController | undefined = app?.federation;
  const machines = useMemo(() => getPanoramaMachines(fed), [fed]);
  const displayMap = useMemo(() => getDisplayMapFor(fed, machines), [fed, machines]);
  const [internal, setInternal] = useState<string>(() =>
    resolveDefaultTargetMachineId(fed, app?.seed?.machineId)
  );
  const [q, setQ] = useState('');

  useEffect(() => {
    if (value !== undefined) return;
    setInternal((prev) => {
      if (prev && machines.some((m) => m.machineId === prev)) return prev;
      return resolveDefaultTargetMachineId(fed, app?.seed?.machineId);
    });
  }, [machines, value, fed, app?.seed?.machineId]);

  if (!fed?.isFederated) return null;
  const currentId = value ?? internal;
  const currentInfo = displayMap.get(currentId) || getDisplayInfo(fed, currentId);
  const sorted = sortMachinesForQuery(machines, displayMap, q);

  const choose = (machine: PanoramaMachine) => {
    if (!machine.online) return;
    if (value === undefined) {
      setInternal(machine.machineId);
      if (!onChange) {
        const selfId = fed.selfMachine?.machineId;
        fed.selectMachine(machine.machineId === selfId ? null : machine.machineId);
      }
    }
    onChange?.(machine.machineId);
  };

  return (
    <span className="fedTargetPickerWrap">
      <MachinePopupButton
        trigger={(open, toggle) => (
          <button
            type="button"
            className="fedTargetPickerBtn"
            aria-haspopup="listbox"
            aria-expanded={open}
            aria-label={`新建对话目标机器：${currentInfo.fullLabel}`}
            title={`目标机器：${currentInfo.fullLabel}`}
            disabled={disabled}
            onClick={() => {
              setQ('');
              toggle();
            }}
          >
            <Laptop aria-hidden="true" />
            <span className="fedTargetBtnName">
              <span className="fedTargetBtnPrefix">在 </span>
              <MachineName info={currentInfo} />
            </span>
            <MachineCollisionCode info={currentInfo} />
            <ChevronDown aria-hidden="true" />
          </button>
        )}
        panel={(close) => (
          <div className="fedTargetPop" role="dialog" aria-label="选择新建对话的目标机器">
            <div className="search line fedTargetSearch">
              <Search aria-hidden="true" />
              <input
                aria-label="搜索目标机器"
                placeholder="搜索机器名称、别名"
                autoFocus
                value={q}
                onChange={(e) => setQ(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    e.stopPropagation();
                    close();
                  }
                  if (e.key === 'Enter') {
                    const first = sorted.find((m) => m.online);
                    if (first) {
                      e.preventDefault();
                      choose(first);
                      close();
                    }
                  }
                }}
              />
            </div>
            <div className="fedTargetList" role="listbox" aria-label="目标机器列表">
              {sorted.map((machine) => {
                const info = displayMap.get(machine.machineId) || getDisplayInfo(fed, machine.machineId, machine.label);
                const selected = machine.machineId === currentId;
                return (
                  <button
                    key={machine.machineId}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    disabled={!machine.online}
                    className="fedTargetOption"
                    onClick={() => {
                      choose(machine);
                      close();
                    }}
                  >
                    <Laptop aria-hidden="true" />
                    <span className="grow fedTargetOptionMeta">
                      <span className="line fedOptionNameLine">
                        <b className="grow cut" title={info.fullLabel}>
                          <MachineName info={info} />
                        </b>
                        <MachineCollisionCode info={info} />
                      </span>
                      <small className="cut">
                        {machine.online ? (machine.isSelf ? '本机在线' : '在线') : machineReachabilityLabel(machine)}
                        {info.alias ? ` · ${info.alias}` : ''}
                        {info.hasCollision && info.hostname ? ` · ${info.hostname}` : ''}
                      </small>
                    </span>
                    {selected && <Check aria-hidden="true" />}
                  </button>
                );
              })}
              {sorted.length === 0 && <small className="fedTargetEmpty">没有匹配的机器</small>}
            </div>
            <small className="fedTargetHint">切换目标机器会保留已输入的草稿，并只刷新该机器的角色与目录。</small>
          </div>
        )}
      />
    </span>
  );
}

/* Small portal popover shared by target picker and instance picker. */
function MachinePopupButton({
  trigger,
  panel,
  width = 300
}: {
  trigger: (open: boolean, toggle: () => void) => ReactNode;
  panel: (close: () => void) => ReactNode;
  width?: number;
}) {
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLSpanElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number; maxHeight: number }>({
    left: 8,
    top: 8,
    maxHeight: 360
  });

  const close = useCallback(() => {
    setOpen(false);
    window.setTimeout(() => {
      const btn = anchorRef.current?.querySelector<HTMLElement>('button');
      btn?.focus({ preventScroll: true });
    }, 0);
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const anchor = anchorRef.current;
      if (!anchor) return;
      const rect = anchor.getBoundingClientRect();
      const panelWidth = Math.min(width, Math.max(220, window.innerWidth - 24));
      const left = Math.max(8, Math.min(window.innerWidth - panelWidth - 8, rect.left));
      const below = window.innerHeight - rect.bottom - 12;
      const above = rect.top - 12;
      const up = below < 240 && above > below;
      const maxHeight = Math.max(200, Math.min(380, up ? above : below));
      const top = up ? Math.max(8, rect.top - maxHeight - 6) : rect.bottom + 6;
      setPos({ left, top, maxHeight });
    };
    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [open, width]);

  useEffect(() => {
    if (!open) return;
    const onPointer = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (anchorRef.current?.contains(target) || panelRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        close();
      }
    };
    document.addEventListener('pointerdown', onPointer, true);
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('pointerdown', onPointer, true);
      document.removeEventListener('keydown', onKey, true);
    };
  }, [open, close]);

  return (
    <>
      <span className="anchor" ref={anchorRef}>
        {trigger(open, () => setOpen((v) => !v))}
      </span>
      {open &&
        createPortal(
          <div
            ref={panelRef}
            className="popup fedMachinePopup"
            style={{ left: pos.left, top: pos.top, width: Math.min(width, Math.max(220, (typeof window !== 'undefined' ? window.innerWidth : width) - 24)), maxHeight: pos.maxHeight }}
          >
            {panel(close)}
          </div>,
          document.body
        )}
    </>
  );
}

/* ------------------------------------------------------------------ */
/* AssetInstanceBar — current instance switch + distribute entry       */
/* ------------------------------------------------------------------ */

function objectIdOfInstance(kind: 'role' | 'skill', instance: any): string {
  return kind === 'role' ? String(instance?.roleId || '') : String(instance?.resourceId || '');
}

function instanceFingerprint(kind: 'role' | 'skill', instance: any): string {
  if (!instance) return '';
  if (kind === 'role') return String(instance.definitionFingerprint ?? '');
  return instance.packageHash == null ? '' : String(instance.packageHash);
}

export function buildSyntheticAssetForLocalItem(
  fed: FederationController | null | undefined,
  kind: 'role' | 'skill',
  activeScopeId: string,
  item: any
): PanoramaRoleAsset | PanoramaSkillAsset | null {
  if (!item) return null;
  const objectId = kind === 'role' ? item.roleId : item.resourceId;
  if (!objectId) return null;
  const realSkillHash =
    kind === 'skill' &&
    item.package?.format === 'sidera-skill-v1' &&
    typeof item.package?.packageHash === 'string'
      ? item.package.packageHash
      : null;
  const instances: any[] = [
    kind === 'skill'
      ? {
          machineId: activeScopeId,
          resourceId: item.resourceId,
          name: item.name || item.resourceId,
          skillSlug: item.configuration?.slug || item.name || item.resourceId,
          packageHash: realSkillHash,
          sourceKind: item.configuration?.sources?.[0] ?? null,
          enabled: true,
          distributable: Boolean(item.package || item.ownership?.kind === 'shared'),
          archived: Boolean(item.archived),
          isSnapshot: false,
          updatedAt: item.updatedAt || new Date().toISOString()
        }
      : {
          machineId: activeScopeId,
          roleId: item.roleId,
          name: item.name || item.roleId,
          // No server-computed SHA-256 fingerprint is available locally: omit it instead of faking one.
          definitionFingerprint: '',
          runtimeLabel: null,
          missingSkillCount: 0,
          activeSessionCount: 0,
          archived: Boolean(item.archived),
          isSnapshot: false,
          updatedAt: item.updatedAt || new Date().toISOString()
        }
  ];
  return {
    assetKey: `${kind}:local:${objectId}`,
    ...(kind === 'skill' ? { skillSlug: item.configuration?.slug || item.name || objectId } : {}),
    name: item.name || objectId,
    description: item.description || '',
    avatar: item.avatar ?? null,
    ephemeral: false,
    installedCount: 1,
    applicableCount: Math.max(1, getPanoramaMachines(fed).length),
    unknownMachineIds: [],
    hasVariantDiff: false,
    activeSessionCount: 0,
    instances
  } as any;
}

export function findAssetForObject(
  fed: FederationController | null | undefined,
  kind: 'role' | 'skill',
  machineId: string | null | undefined,
  objectId: string | null | undefined
): PanoramaRoleAsset | PanoramaSkillAsset | null {
  const assets: readonly any[] =
    kind === 'role' ? fed?.panorama?.roleAssets ?? [] : fed?.panorama?.skillAssets ?? [];
  if (!objectId) return null;
  if (machineId) {
    const exact = assets.find((asset) =>
      (asset.instances ?? []).some(
        (inst: any) => inst.machineId === machineId && objectIdOfInstance(kind, inst) === objectId
      )
    );
    if (exact) return exact as any;
  }
  const anywhere = assets.find((asset) =>
    (asset.instances ?? []).some((inst: any) => objectIdOfInstance(kind, inst) === objectId)
  );
  return (anywhere as any) ?? null;
}

export interface AssetInstanceBarProps {
  readonly kind?: 'role' | 'skill';
  readonly asset?: PanoramaRoleAsset | PanoramaSkillAsset;
  readonly currentObjectId?: string;
  readonly dirty?: boolean;
  readonly onSwitchInstance?: (instance: any) => void;
}

export function AssetInstanceBar(props: AssetInstanceBarProps = {}) {
  const app = useApp();
  const fed: FederationController | undefined = app?.federation;
  const resolvedKind: 'role' | 'skill' =
    props.kind ?? (app?.section === 'skills' ? 'skill' : 'role');
  const section = resolvedKind === 'role' ? 'roles' : 'skills';
  const activeMachineId = fed?.activeScopeMachineId || fed?.selfMachine?.machineId || '';
  const currentObjectId =
    props.currentObjectId ??
    (typeof app?.key === 'string' ? app.key : '');
  const asset =
    props.asset ?? findAssetForObject(fed, resolvedKind, activeMachineId, currentObjectId);
  const machines = useMemo(() => getPanoramaMachines(fed), [fed]);
  const displayMap = useMemo(() => getDisplayMapFor(fed, machines), [fed, machines]);

  const [q, setQ] = useState('');
  const [pendingSwitch, setPendingSwitch] = useState<any | null>(null);
  const [distOpen, setDistOpen] = useState(false);

  useEffect(() => {
    setPendingSwitch(null);
    setDistOpen(false);
    setQ('');
  }, [asset?.assetKey, activeMachineId, currentObjectId]);

  if (!fed?.isFederated || !asset) return null;

  const instances = (asset.instances ?? []).slice();
  const currentInstance =
    instances.find(
      (inst: any) =>
        inst.machineId === activeMachineId && objectIdOfInstance(resolvedKind, inst) === currentObjectId
    ) ||
    instances.find((inst: any) => inst.machineId === activeMachineId) ||
    instances.find(
      (inst: any) => objectIdOfInstance(resolvedKind, inst) === currentObjectId
    ) ||
    null;

  // Keep every installed instance reachable, including multiple same-name roles on one machine.
  const machineInstances = instances.slice();
  const sortedInstances = sortMachineItems(
    machineInstances,
    (inst: any) => inst.machineId,
    displayMap,
    q
  );

  const currentMachine = machines.find((m) => m.machineId === currentInstance?.machineId);
  const currentInfo = displayMap.get(currentInstance?.machineId || '') ||
    getDisplayInfo(fed, currentInstance?.machineId || '', currentMachine?.label);
  const currentReadOnly = isInstanceReadOnly(
    fed,
    currentMachine,
    currentInstance,
    currentInstance?.machineId === activeMachineId
  );

  const dirty = Boolean(props.dirty);
  const doSwitch = (inst: any) => {
    if (!inst) return;
    if (props.onSwitchInstance) {
      props.onSwitchInstance(inst);
      return;
    }
    fed.openScopedTarget(
      inst.machineId,
      `${section}/${objectIdOfInstance(resolvedKind, inst)}`
    );
  };
  const requestSwitch = (inst: any) => {
    if (!inst) return;
    if (
      inst === currentInstance ||
      (objectIdOfInstance(resolvedKind, inst) === currentObjectId && inst.machineId === activeMachineId)
    ) {
      return;
    }
    if (dirty) {
      setPendingSwitch(inst);
      return;
    }
    doSwitch(inst);
  };

  const pendingLabel = pendingSwitch
    ? (displayMap.get(pendingSwitch.machineId)?.fullLabel || pendingSwitch.machineId)
    : '';

  const installedCount = Number((asset as any).installedCount ?? 0);
  const applicableCount = Number((asset as any).applicableCount ?? installedCount);

  return (
    <div className="fedAssetInstanceWrap">
      <div className="fedAssetInstanceBar" data-asset-key={(asset as any).assetKey}>
        <div className="fedAssetInstanceMain line wrap">
          <span className="fedInstancePrefix">当前实例:</span>
          <MachinePopupButton
            width={310}
            trigger={(isOpen, toggle) => (
              <button
                type="button"
                className="fedAssetInstanceBtn"
                aria-haspopup="listbox"
                aria-expanded={isOpen}
                aria-label={`当前实例：${currentInfo.fullLabel}`}
                title={currentInfo.fullLabel}
                onClick={() => {
                  setQ('');
                  toggle();
                }}
              >
                <span
                  className={`fedInstanceDot ${currentReadOnly ? 'warn' : 'ok'}`}
                  aria-hidden="true"
                />
                <MachineName info={currentInfo} />
                <MachineCollisionCode info={currentInfo} />
                <ChevronDown aria-hidden="true" />
              </button>
            )}
            panel={(close) => (
              <div className="fedInstancePop" role="listbox" aria-label="选择当前实例机器">
                <div className="search line fedInstanceSearch">
                  <Search aria-hidden="true" />
                  <input
                    aria-label="搜索实例机器"
                    placeholder="搜索机器名称"
                    autoFocus
                    value={q}
                    onChange={(e) => setQ(e.target.value)}
                  />
                </div>
                {sortedInstances.map((inst: any) => {
                  const machine = machines.find((m) => m.machineId === inst.machineId);
                  const info = displayMap.get(inst.machineId) || getDisplayInfo(fed, inst.machineId, machine?.label);
                  const selected = inst === currentInstance ||
                    (inst.machineId === activeMachineId &&
                      objectIdOfInstance(resolvedKind, inst) === currentObjectId);
                  const readOnly = isInstanceReadOnly(
                    fed,
                    machine,
                    inst,
                    inst.machineId === activeMachineId
                  );
                  const diffs =
                    currentInstance &&
                    instanceFingerprint(resolvedKind, inst) !== instanceFingerprint(resolvedKind, currentInstance);
                  const hints: string[] = [];
                  if (machineInstances.filter((x: any) => x.machineId === inst.machineId).length > 1) {
                    const instanceId = objectIdOfInstance(resolvedKind, inst);
                    hints.push(
                      `实例 ${instanceId.length <= 12 ? instanceId : `${instanceId.slice(0, 4)}…${instanceId.slice(-6)}`}`
                    );
                  }
                  if (diffs) hints.push('内容有差异');
                  if (resolvedKind === 'role' && Number(inst.missingSkillCount || 0) > 0) {
                    hints.push(`缺 ${inst.missingSkillCount} 项依赖`);
                  }
                  if (resolvedKind === 'skill' && inst.distributable === false) hints.push('不可分发');
                  if (readOnly) hints.push('只读快照');
                  if (Number(inst.activeSessionCount || 0) > 0) hints.push(`${inst.activeSessionCount} 个活跃会话`);
                  return (
                    <button
                      key={`${inst.machineId}:${objectIdOfInstance(resolvedKind, inst)}`}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      className="fedInstanceOption"
                      onClick={() => {
                        close();
                        requestSwitch(inst);
                      }}
                    >
                      <span className={`fedInstanceDot ${readOnly ? 'warn' : 'ok'}`} aria-hidden="true" />
                      <span className="grow fedInstanceOptionMeta">
                        <span className="line fedOptionNameLine">
                          <b className="grow cut" title={info.fullLabel}>
                            <MachineName info={info} />
                          </b>
                          <MachineCollisionCode info={info} />
                        </span>
                        {hints.length > 0 && <small className="cut">{hints.join(' · ')}</small>}
                      </span>
                      {readOnly && <span className="fedBadge warn">只读</span>}
                      {selected && <Check aria-hidden="true" />}
                    </button>
                  );
                })}
                {sortedInstances.length === 0 && <small className="fedTargetEmpty">暂无已安装实例</small>}
              </div>
            )}
          />
          <span className="fedAssetInstalledSummary fedTabular">
            已装 <b>{installedCount}/{applicableCount}</b>
            {(asset as any).hasVariantDiff && <span className="fedSummaryDiff"> · 有差异</span>}
          </span>
          {currentReadOnly && <span className="fedBadge warn fedReadOnlyTag">只读</span>}
          <span className="grow fedAssetInstanceSpacer" aria-hidden="true" />
          <button
            type="button"
            className="fedAssetDistributeBtn"
            aria-haspopup="dialog"
            aria-expanded={distOpen}
            aria-label={`分发 ${(asset as any).name || ''}`}
            onClick={() => setDistOpen(true)}
          >
            <Send aria-hidden="true" />
            <span>分发</span>
            <ChevronDown aria-hidden="true" />
          </button>
        </div>
      </div>

      {pendingSwitch && (
        <div className="fedInstanceDirtyPrompt" role="alertdialog" aria-label="未保存修改确认">
          <span className="grow">
            当前表单有未保存修改，切换到「{pendingLabel}」将放弃这些修改。
          </span>
          <button type="button" className="border" onClick={() => setPendingSwitch(null)}>
            取消
          </button>
          <button
            type="button"
            className="primary"
            onClick={() => {
              const next = pendingSwitch;
              setPendingSwitch(null);
              doSwitch(next);
            }}
          >
            放弃修改并切换
          </button>
        </div>
      )}

      {distOpen && currentInstance && (
        <AssetDistributePopover
          kind={resolvedKind}
          asset={asset}
          sourceInstance={currentInstance}
          sourceMachineId={currentInstance.machineId}
          dirty={dirty}
          onClose={() => setDistOpen(false)}
        />
      )}
    </div>
  );
}

function sortMachineItems<T>(
  items: readonly T[],
  machineIdOf: (item: T) => string,
  displayMap: ReadonlyMap<string, MachineDisplayInfo>,
  query: string
): T[] {
  const q = query.trim();
  if (!q) return [...items];
  const scored: Array<{ item: T; score: number; index: number }> = [];
  items.forEach((item, index) => {
    const id = machineIdOf(item);
    const info = displayMap.get(id);
    const score = searchMachineScore(q, [
      info?.fullLabel,
      info?.rawLabel,
      info?.alias,
      info?.hostname,
      info?.collisionCode,
      id
    ]);
    if (score !== null) scored.push({ item, score, index });
  });
  scored.sort((a, b) => a.score - b.score || a.index - b.index);
  return scored.map((s) => s.item);
}

/* ------------------------------------------------------------------ */
/* AssetDistributePopover — explicit multi-target preflight & push     */
/* ------------------------------------------------------------------ */

interface DistTarget {
  readonly machine: PanoramaMachine;
  readonly category: 'missing' | 'diff' | 'identical' | 'unavailable';
  readonly unavailableReason: string;
  readonly existingFingerprint: string | null;
}

type PopoverDistributeResult = DistributeCatalogResult & { readonly warnings?: readonly string[] };

const DIST_STATUS_LABEL: Record<string, string> = {
  installed: '已安装',
  updated: '已更新',
  already_identical: '已一致，无需更新',
  conflict_exists: '存在差异，未覆盖',
  skipped_offline: '目标离线，已跳过',
  error: '分发失败'
};

export function AssetDistributePopover({
  kind,
  asset,
  sourceInstance,
  sourceMachineId,
  dirty = false,
  onClose,
  onDone
}: {
  readonly kind: 'role' | 'skill';
  readonly asset: PanoramaRoleAsset | PanoramaSkillAsset;
  readonly sourceInstance: any;
  readonly sourceMachineId?: string;
  readonly dirty?: boolean;
  readonly onClose?: () => void;
  readonly onDone?: (result: DistributeCatalogResult) => void;
}) {
  const app = useApp();
  const fed: FederationController | undefined = app?.federation;
  const machines = useMemo(() => getPanoramaMachines(fed), [fed]);
  const displayMap = useMemo(() => getDisplayMapFor(fed, machines), [fed, machines]);
  const [selected, setSelected] = useState<string[]>([]);
  const [overwriteConfirmed, setOverwriteConfirmed] = useState<string[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<PopoverDistributeResult | null>(null);

  const closeFn = useCallback(() => onClose?.(), [onClose]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeFn();
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [closeFn]);

  const resolvedSourceMachineId = sourceMachineId || sourceInstance?.machineId || fed?.activeScopeMachineId || '';
  const sourceObjectId = objectIdOfInstance(kind, sourceInstance);
  // Lock the source fingerprint for the lifetime of this open popover so a background
  // panorama refresh cannot silently change what the user confirmed to distribute.
  const lockedSourceRef = useRef<{ key: string; fingerprint: string } | null>(null);
  const lockedSourceKey = `${resolvedSourceMachineId}:${sourceObjectId}`;
  if (!lockedSourceRef.current || lockedSourceRef.current.key !== lockedSourceKey) {
    lockedSourceRef.current = {
      key: lockedSourceKey,
      fingerprint: instanceFingerprint(kind, sourceInstance)
    };
  }
  const sourceFingerprint = lockedSourceRef.current.fingerprint;
  const sourceDistributable =
    kind === 'role' ? true : sourceInstance?.distributable !== false;
  const sourceMachine = machines.find((m) => m.machineId === resolvedSourceMachineId) ?? null;
  const activeScopeId = fed?.activeScopeMachineId || fed?.selfMachine?.machineId || '';
  const sourceReadOnly = isInstanceReadOnly(
    fed,
    sourceMachine,
    sourceInstance,
    resolvedSourceMachineId === activeScopeId
  );
  const blocked = !sourceDistributable || sourceReadOnly || Boolean(dirty);
  const unknownIds = new Set(asset.unknownMachineIds ?? []);

  const targets: DistTarget[] = machines
    .filter((m) => m.machineId !== resolvedSourceMachineId)
    .map((machine) => {
      const onMachine = ((asset.instances ?? []) as any[]).filter(
        (inst) => inst.machineId === machine.machineId && !inst.archived
      );
      if (unknownIds.has(machine.machineId)) {
        return {
          machine,
          category: 'unavailable' as const,
          unavailableReason: '实例未同步（未知）',
          existingFingerprint: null
        };
      }
      const online = Boolean(machine.online) && machine.reachability !== 'offline_snapshot' &&
        machine.reachability !== 'unreachable_unknown';
      if (!online) {
        const reason =
          machine.reachability === 'offline_snapshot' || machine.snapshotUpdatedAt ? '离线快照不可写' : '离线';
        return {
          machine,
          category: 'unavailable' as const,
          unavailableReason: reason,
          existingFingerprint: onMachine[0] ? instanceFingerprint(kind, onMachine[0]) : null
        };
      }
      if (onMachine.length === 0) {
        return {
          machine,
          category: 'missing' as const,
          unavailableReason: '',
          existingFingerprint: null
        };
      }
      const identical = onMachine.some((inst) => instanceFingerprint(kind, inst) === sourceFingerprint);
      if (identical) {
        return {
          machine,
          category: 'identical' as const,
          unavailableReason: '',
          existingFingerprint: sourceFingerprint
        };
      }
      const unwritable =
        kind === 'skill' && onMachine.some((inst) => inst.distributable === false);
      if (unwritable) {
        return {
          machine,
          category: 'unavailable' as const,
          unavailableReason: '不可写',
          existingFingerprint: instanceFingerprint(kind, onMachine[0])
        };
      }
      return {
        machine,
        category: 'diff' as const,
        unavailableReason: '',
        existingFingerprint: instanceFingerprint(kind, onMachine[0])
      };
    });

  const missingTargets = targets.filter((t) => t.category === 'missing');
  const diffTargets = targets.filter((t) => t.category === 'diff');
  const identicalTargets = targets.filter((t) => t.category === 'identical');
  const unavailableTargets = targets.filter((t) => t.category === 'unavailable');
  const targetSignature = targets.map((t) => `${t.machine.machineId}:${t.category}`).join('|');

  useEffect(() => {
    const selectable = new Set(
      targets
        .filter((t) => t.category === 'missing' || t.category === 'diff')
        .map((t) => t.machine.machineId)
    );
    const diffIds = new Set(diffTargets.map((t) => t.machine.machineId));
    setSelected((prev) => {
      const next = prev.filter((id) => selectable.has(id));
      return next.length === prev.length ? prev : next;
    });
    setOverwriteConfirmed((prev) => {
      const next = prev.filter((id) => selectable.has(id) && diffIds.has(id));
      return next.length === prev.length ? prev : next;
    });
  }, [targetSignature]);

  const toggleSelected = (machineId: string, checked?: boolean) => {
    if (blocked) return;
    setSelected((prev) => {
      const has = prev.includes(machineId);
      const next = checked === undefined ? !has : checked;
      if (next) return has ? prev : [...prev, machineId];
      return prev.filter((id) => id !== machineId);
    });
  };
  const toggleOverwrite = (machineId: string, checked: boolean) => {
    if (blocked) return;
    setOverwriteConfirmed((prev) => {
      if (checked) return prev.includes(machineId) ? prev : [...prev, machineId];
      return prev.filter((id) => id !== machineId);
    });
    if (checked) toggleSelected(machineId, true);
  };
  const selectAllMissing = () => {
    if (blocked) return;
    setSelected((prev) => [...new Set([...prev, ...missingTargets.map((t) => t.machine.machineId)])]);
  };

  const selectedTargets = targets.filter(
    (t) =>
      selected.includes(t.machine.machineId) &&
      (t.category === 'missing' || t.category === 'diff')
  );
  const confirmedDiffTargets = selectedTargets.filter(
    (t) => t.category === 'diff' && overwriteConfirmed.includes(t.machine.machineId)
  );
  const unconfirmedDiffTargets = selectedTargets.filter(
    (t) => t.category === 'diff' && !overwriteConfirmed.includes(t.machine.machineId)
  );
  const createOnlyTargets = selectedTargets.filter(
    (t) => t.category === 'missing' || (t.category === 'diff' && !overwriteConfirmed.includes(t.machine.machineId))
  );
  const overwriteTargets = confirmedDiffTargets;
  const hasOverwrite = overwriteTargets.length > 0;

  const submit = async () => {
    if (!fed || busy || blocked || !selectedTargets.length) return;
    setBusy(true);
    // Every new submission starts from a clean slate: old receipts/errors must never leak into it.
    setResult(null);
    setError('');
    const labelFor = (machineId: string) => {
      const info = displayMap.get(machineId) || getDisplayInfo(fed, machineId, machineId);
      return info.fullLabel && info.fullLabel !== machineId ? `${info.fullLabel}(${machineId})` : machineId;
    };
    try {
      const batches: Array<{ mode: 'create_only' | 'overwrite_confirmed'; ids: string[] }> = [];
      const pushChunks = (ids: string[], mode: 'create_only' | 'overwrite_confirmed') => {
        for (let i = 0; i < ids.length; i += 50) batches.push({ mode, ids: ids.slice(i, i + 50) });
      };
      pushChunks(createOnlyTargets.map((t) => t.machine.machineId), 'create_only');
      pushChunks(overwriteTargets.map((t) => t.machine.machineId), 'overwrite_confirmed');
      if (!batches.length) return;
      const completedResults: Array<DistributeCatalogResult['results'][number]> = [];
      const mergedWarnings: string[] = [];
      let mergedFingerprint = sourceFingerprint;
      for (let batchIndex = 0; batchIndex < batches.length; batchIndex += 1) {
        const batch = batches[batchIndex]!;
        let response: DistributeCatalogResult;
        try {
          response = await fed.distributeCatalog({
            fromMachineId: resolvedSourceMachineId,
            toMachineIds: batch.ids,
            kind,
            sourceId: sourceObjectId,
            ...(sourceFingerprint ? { expectedFingerprint: sourceFingerprint } : {}),
            mode: batch.mode,
            ...(kind === 'role' ? { includeBoundSkills: true } : {})
          });
        } catch (err: any) {
          const remainingIds = batches.slice(batchIndex).flatMap((b) => b.ids);
          const completedSuccessIds = new Set(
            completedResults
              .filter((r) => r.status === 'installed' || r.status === 'updated' || r.status === 'already_identical')
              .map((r) => r.machineId)
          );
          if (completedResults.length > 0) {
            setResult({
              sourceFingerprint: mergedFingerprint,
              results: [...completedResults],
              ...(mergedWarnings.length > 0 ? { warnings: [...mergedWarnings] } : {})
            });
            setSelected((prev) => prev.filter((id) => !completedSuccessIds.has(id)));
            setOverwriteConfirmed((prev) => prev.filter((id) => !completedSuccessIds.has(id)));
          }
          const reason = `${err?.message || '分发失败'}${err?.code ? `（${err.code}）` : ''}`;
          setError(
            `第 ${batchIndex + 1}/${batches.length} 批失败：${reason}；未完成目标：${remainingIds
              .map(labelFor)
              .join('、')}`
          );
          return;
        }
        if (response?.sourceFingerprint) mergedFingerprint = response.sourceFingerprint;
        const batchResults = Array.isArray(response?.results) ? response.results : [];
        completedResults.push(...batchResults);
        const responseWarnings = Array.isArray((response as any)?.warnings)
          ? ((response as any).warnings as unknown[]).filter((w: unknown): w is string => typeof w === 'string')
          : [];
        const receiptWarnings = batchResults.flatMap((r) =>
          Array.isArray(r.warnings) ? r.warnings.filter((w): w is string => typeof w === 'string') : []
        );
        mergedWarnings.push(...responseWarnings, ...receiptWarnings);
        // Show each completed batch immediately so partial progress is never hidden.
        setResult({
          sourceFingerprint: mergedFingerprint,
          results: [...completedResults],
          ...(mergedWarnings.length > 0 ? { warnings: [...mergedWarnings] } : {})
        });
      }
      const merged: PopoverDistributeResult = {
        sourceFingerprint: mergedFingerprint,
        results: completedResults,
        ...(mergedWarnings.length > 0 ? { warnings: mergedWarnings } : {})
      };
      setResult(merged);
      onDone?.(merged);
    } catch (err: any) {
      setError(err?.message || '分发失败');
    } finally {
      setBusy(false);
    }
  };

  const sourceInfo = getDisplayInfo(fed, resolvedSourceMachineId);

  const renderTargetRow = (target: DistTarget) => {
    const id = target.machine.machineId;
    const info = displayMap.get(id) || getDisplayInfo(fed, id, target.machine.label);
    const selectable = target.category === 'missing' || target.category === 'diff';
    const canSelect = selectable && !blocked;
    const checked = selectable && selected.includes(id);
    const overrideChecked = overwriteConfirmed.includes(id);
    const receipt = result?.results?.find((r) => r.machineId === id);
    return (
      <div
        key={id}
        className={`fedDistTargetRow ${target.category}${checked ? ' selected' : ''}`}
        data-machine-id={id}
      >
        <label className="fedDistTargetLabel line">
          <input
            type="checkbox"
            aria-label={`选择 ${info.fullLabel}`}
            checked={checked}
            disabled={!canSelect}
            onChange={(e) => toggleSelected(id, e.target.checked)}
          />
          <span className="grow fedDistTargetMeta">
            <span className="line fedDistTargetName">
              <b className="grow">
                <MachineName info={info} full />
              </b>
              <MachineCollisionCode info={info} />
            </span>
            <small className="cut">
              {target.category === 'missing'
                ? '在线未装'
                : target.category === 'diff'
                  ? '已有不同版本实例'
                  : target.category === 'identical'
                    ? '内容一致'
                    : target.unavailableReason}
            </small>
          </span>
          {target.category === 'identical' && <span className="fedBadge ok">已一致</span>}
          {target.category === 'unavailable' && <span className="fedBadge muted">不可选</span>}
        </label>
        {target.category === 'diff' && (
          <label className="fedDistOverwrite line">
            <input
              type="checkbox"
              aria-label={`确认覆盖差异实例 ${info.fullLabel}`}
              checked={overrideChecked}
              disabled={!canSelect}
              onChange={(e) => toggleOverwrite(id, e.target.checked)}
            />
            <span>确认覆盖差异实例</span>
          </label>
        )}
        {receipt && (
          <div className={`fedDistReceiptStatus ${receipt.status}`}>
            <span>{DIST_STATUS_LABEL[receipt.status] || receipt.status}</span>
            {receipt.message && <small>{receipt.message}</small>}
            {Array.isArray(receipt.warnings) && receipt.warnings.length > 0 && (
              <ul className="fedDistWarnings">
                {receipt.warnings.map((w, i) => (
                  <li key={i}>{w}</li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>
    );
  };

  return createPortal(
    <div
      className="shade fedDistShade"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) closeFn();
      }}
    >
      <div
        className="fedDistPop"
        role="dialog"
        aria-modal="true"
        aria-label={`分发 ${(asset as any).name || ''}`}
      >
        <header className="line fedDistHead">
          <div className="grow">
            <b>分发 {kind === 'role' ? '智能体' : '技能'} · {(asset as any).name}</b>
            <small className="fedDistSourceLine">
              <span>来源：</span>
              <MachineName info={sourceInfo} full />
              <MachineCollisionCode info={sourceInfo} />
              {sourceFingerprint ? <span> · 指纹 {sourceFingerprint.slice(0, 12)}</span> : null}
            </small>
          </div>
          <button type="button" className="icon" aria-label="关闭分发面板" onClick={closeFn}>
            <X aria-hidden="true" />
          </button>
        </header>

        {!sourceDistributable && (
          <div className="fedDistAlert" role="alert">
            此技能为不可分发实例（仅宿主路径或未打包），无法跨机推送。请改用本机打包后的共享技能。
          </div>
        )}
        {sourceReadOnly && (
          <div className="fedDistAlert" role="alert">
            来源机器当前离线快照（只读），无法分发；请切换到在线实例后再试。
          </div>
        )}
        {dirty && (
          <div className="fedDistAlert" role="alert">
            当前表单有未保存修改，请先保存后再分发。
          </div>
        )}
        {error && (
          <div className="fedDistAlert" role="alert">
            {error}
          </div>
        )}

        <div className="fedDistBody scroll">
          <section className="fedDistSection">
            <div className="line fedDistSectionHead">
              <b className="grow">在线未装 ({missingTargets.length})</b>
              <button
                type="button"
                className="border fedDistSelectAllMissing"
                disabled={missingTargets.length === 0 || blocked}
                onClick={selectAllMissing}
              >
                选择全部在线未装 ({missingTargets.length})
              </button>
            </div>
            {missingTargets.length === 0 ? (
              <small className="fedDistEmpty">所有在线机器均已安装</small>
            ) : (
              missingTargets.map(renderTargetRow)
            )}
          </section>

          <section className="fedDistSection">
            <div className="line fedDistSectionHead">
              <b className="grow">内容有差异 ({diffTargets.length})</b>
            </div>
            {diffTargets.length === 0 ? (
              <small className="fedDistEmpty">暂无可比较的内容差异</small>
            ) : (
              diffTargets.map(renderTargetRow)
            )}
          </section>

          <section className="fedDistSection">
            <div className="line fedDistSectionHead">
              <b className="grow">已一致 ({identicalTargets.length})</b>
            </div>
            {identicalTargets.length === 0 ? (
              <small className="fedDistEmpty">暂无已一致目标</small>
            ) : (
              identicalTargets.map(renderTargetRow)
            )}
          </section>

          <section className="fedDistSection">
            <div className="line fedDistSectionHead">
              <b className="grow">离线或不可写 ({unavailableTargets.length})</b>
            </div>
            {unavailableTargets.length === 0 ? (
              <small className="fedDistEmpty">暂无离线或不可写目标</small>
            ) : (
              unavailableTargets.map(renderTargetRow)
            )}
          </section>

          {result && Array.isArray(result.results) && result.results.length > 0 && (
            <section className="fedDistSection fedDistReceipts" aria-label="分发回执">
              <div className="line fedDistSectionHead">
                <b className="grow">分发回执</b>
              </div>
              {result.results.map((receipt) => {
                const info = displayMap.get(receipt.machineId) ||
                  getDisplayInfo(fed, receipt.machineId, receipt.machineId);
                return (
                  <div
                    key={receipt.machineId}
                    className={`fedDistReceiptRow ${receipt.status}`}
                    data-machine-id={receipt.machineId}
                  >
                    <span className="line fedDistReceiptName">
                      <b className="grow">
                        <MachineName info={info} full />
                      </b>
                      <MachineCollisionCode info={info} />
                    </span>
                    <span className="fedDistReceiptText">
                      {DIST_STATUS_LABEL[receipt.status] || receipt.status}
                    </span>
                    {receipt.message && <small>{receipt.message}</small>}
                    {Array.isArray(receipt.warnings) && receipt.warnings.length > 0 && (
                      <ul className="fedDistWarnings">
                        {receipt.warnings.map((w, i) => (
                          <li key={i}>{w}</li>
                        ))}
                      </ul>
                    )}
                  </div>
                );
              })}
            </section>
          )}
        </div>

        <footer className="line wrap fedDistFoot">
          <small className="grow">
            {hasOverwrite
              ? `已选 ${selectedTargets.length} 台 · 仅补缺失 ${createOnlyTargets.length} 台 · 确认覆盖差异 ${overwriteTargets.length} 台${
                  unconfirmedDiffTargets.length > 0
                    ? ` · ${unconfirmedDiffTargets.length} 台差异未确认覆盖将按冲突跳过`
                    : ''
                }`
              : unconfirmedDiffTargets.length > 0
                ? `已选 ${selectedTargets.length} 台 · 模式：仅补缺失（不覆盖） · ${unconfirmedDiffTargets.length} 台差异未确认覆盖将按冲突跳过`
                : `已选 ${selectedTargets.length} 台 · 模式：仅补缺失（不覆盖）`}
          </small>
          <button type="button" onClick={closeFn}>
            关闭
          </button>
          <button
            type="button"
            className={hasOverwrite ? 'primary danger' : 'primary'}
            disabled={busy || blocked || selectedTargets.length === 0}
            onClick={() => void submit()}
          >
            {busy ? '正在分发…' : `分发给已选 (${selectedTargets.length}) 台`}
          </button>
        </footer>
      </div>
    </div>,
    document.body
  );
}

/* ------------------------------------------------------------------ */
/* SystemsMachineList — vertical machine picker for /runtimes & /connections */
/* ------------------------------------------------------------------ */

function systemsIssueCount(m: PanoramaMachine, section: 'runtimes' | 'connections'): number {
  if (section === 'runtimes') {
    return Math.max(
      Number(m.runtimesSummary?.issueCount ?? 0),
      Number(m.counts?.runtimeIssueCount ?? 0)
    );
  }
  const mcpIssues = Number(m.connectionsSummary?.mcpIssueCount ?? 0);
  const connIssues = m.counts?.connectionIssueCount;
  return Math.max(mcpIssues, typeof connIssues === 'number' ? Math.max(0, connIssues) : 0);
}

function systemsUpdatableCount(m: PanoramaMachine, section: 'runtimes' | 'connections'): number | null {
  // Connections/credentials have no update capability; never leak CLI runtime updates into them.
  if (section !== 'runtimes') return null;
  const summary = m.runtimesSummary?.updatableCount;
  if (typeof summary === 'number') return summary;
  return m.counts?.runtimeUpdateCount ?? null;
}

export function SystemsMachineList({ section }: { section: 'runtimes' | 'connections' }) {
  const app = useApp();
  const fed: FederationController | undefined = app?.federation;
  const machines = useMemo(() => getPanoramaMachines(fed), [fed]);
  const displayMap = useMemo(() => getDisplayMapFor(fed, machines), [fed, machines]);
  const filter = fed?.systemsFilters?.[section] ?? {
    query: '',
    onlyIssues: false,
    onlyUpdatable: false
  };

  if (!fed?.isFederated) return null;

  const selectedMachineId = fed.activeScopeMachineId || fed.selfMachine?.machineId || '';
  const issueMachineCount = machines.filter((m) => systemsIssueCount(m, section) > 0).length;
  const updateMachineCount =
    section === 'runtimes'
      ? machines.filter((m) => {
          const n = systemsUpdatableCount(m, section);
          return typeof n === 'number' && n > 0;
        }).length
      : 0;

  const sorted = sortMachinesForQuery(machines, displayMap, filter.query);
  const filtered = sorted.filter((m) => {
    if (filter.onlyIssues && systemsIssueCount(m, section) <= 0) return false;
    if (section === 'runtimes' && filter.onlyUpdatable) {
      const n = systemsUpdatableCount(m, section);
      if (typeof n !== 'number' || n <= 0) return false;
    }
    return true;
  });

  const selectMachine = (m: PanoramaMachine) => {
    const selfId = fed.selfMachine?.machineId || machines.find((x) => x.isSelf)?.machineId;
    const nextRemoteId = m.machineId === selfId ? null : m.machineId;
    const activeMachineId = fed.activeMachineId ?? null;
    const nav = (app as any)?.nav;
    if (section === 'runtimes' && nextRemoteId === activeMachineId) {
      // 再点当前已选机器行 = 归该机运行时总览
      if (nav) nav.up({ path: 'runtimes', section: 'runtimes', layer: 'overview', machineId: nextRemoteId });
      else if ((app as any)?.go) (app as any).go('runtimes');
    } else if (section === 'runtimes' && nav) {
      // 换机统一归目标机总览（AppShell 的 onScopeChange 也会兜底），不沿用旧 runtimeId
      fed.selectMachine(nextRemoteId);
      nav.replace({ path: 'runtimes', section: 'runtimes', layer: 'overview', machineId: nextRemoteId });
    } else {
      fed.selectMachine(nextRemoteId);
    }
    if (isMobileViewport(app)) app?.mob?.(false);
  };

  return (
    <div className="fedSysMachinePanel">
      <div className="search line fedSysSearch">
        <Search aria-hidden="true" />
        <input
          aria-label="搜索机器"
          placeholder="搜索机器"
          value={filter.query}
          onChange={(e) => fed.setSystemsFilter(section, { query: e.target.value })}
        />
        {filter.query && (
          <button
            type="button"
            aria-label="清空搜索"
            onClick={() => fed.setSystemsFilter(section, { query: '' })}
          >
            <X aria-hidden="true" />
          </button>
        )}
      </div>
      <div className="line wrap fedSysFiltersRow">
        <button
          type="button"
          className="border fedSysFilterBtn"
          aria-pressed={filter.onlyIssues}
          onClick={() => fed.setSystemsFilter(section, { onlyIssues: !filter.onlyIssues })}
        >
          仅异常
        </button>
        {section === 'runtimes' && (
          <button
            type="button"
            className="border fedSysFilterBtn"
            aria-pressed={filter.onlyUpdatable}
            onClick={() => fed.setSystemsFilter(section, { onlyUpdatable: !filter.onlyUpdatable })}
          >
            可更新
          </button>
        )}
        <small className="fedSysCounts grow">
          异常 {issueMachineCount} 台{section === 'runtimes' ? ` · 可更新 ${updateMachineCount} 台` : ''}
        </small>
      </div>
      <div className="fedSysMachineList scroll" role="listbox" aria-label={section === 'runtimes' ? '按机器查看运行时' : '按机器查看连接与凭据'}>
        {filtered.map((machine) => {
          const info = displayMap.get(machine.machineId) ||
            getDisplayInfo(fed, machine.machineId, machine.label);
          const selected = selectedMachineId === machine.machineId;
          const issues = systemsIssueCount(machine, section);
          const updatable = systemsUpdatableCount(machine, section);
          const offline = !machine.online;
          const isSnapshot = offline && (machine.reachability === 'offline_snapshot' || Boolean(machine.snapshotUpdatedAt));
          const reachabilityText = machineReachabilityLabel(machine);
          return (
            <button
              key={machine.machineId}
              type="button"
              role="option"
              aria-selected={selected}
              className={`fedSysMachineRow${selected ? ' selected' : ''}`}
              data-machine-id={machine.machineId}
              title={info.fullLabel}
              onClick={() => selectMachine(machine)}
            >
              <span className={`fedInstanceDot ${offline ? 'warn' : 'ok'}`} aria-hidden="true" />
              <span className="grow fedSysMachineMeta">
                <span className="line fedSysMachineName">
                  <b className="grow cut">
                    <MachineName info={info} />
                  </b>
                  <MachineCollisionCode info={info} />
                </span>
                <small className="cut">{machine.hostname || machine.machineId}</small>
              </span>
              <span className="fedSysBadges line wrap">
                {section === 'runtimes' && updatable !== null && updatable > 0 && (
                  <span className="fedBadge accent fedTabular">更新 {displayCount(updatable)}</span>
                )}
                {issues > 0 && (
                  <span className="fedBadge bad fedTabular">异常 {displayCount(issues)}</span>
                )}
                {offline && (
                  <span className={`fedBadge ${isSnapshot ? 'warn' : 'muted'} fedTabular`}>
                    {isSnapshot ? machineOfflineStatusText(machine) : reachabilityText}
                  </span>
                )}
                {!offline && section === 'runtimes' && updatable === null && (
                  <span className="fedBadge muted">待检查</span>
                )}
              </span>
            </button>
          );
        })}
        {filtered.length === 0 && <Empty>没有匹配的机器</Empty>}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Mobile back helper for systems pages                                */
/* ------------------------------------------------------------------ */

export function SystemsMobileBackButton({ label = '返回机器列表' }: { label?: string }) {
  const app = useApp();
  const fed: FederationController | undefined = app?.federation;
  if (!fed?.isFederated) return null;
  return (
    <button
      type="button"
      className="border fedMobileBackBtn"
      onClick={() => app?.mob?.(true)}
    >
      <ArrowLeft aria-hidden="true" />
      {label}
    </button>
  );
}

export function useFederatedChatView(
  federated: boolean,
  appView: number,
  appSetView: ((v: number) => void) | undefined
): [number, (v: number) => void] {
  const [fedView, setFedView] = useState<number>(() => {
    if (typeof localStorage === 'undefined') return 2;
    try {
      const raw = localStorage.getItem('astra:fedChatGrouping');
      const parsed = raw === null ? null : JSON.parse(raw);
      return parsed === 0 || parsed === 1 || parsed === 2 ? parsed : 2;
    } catch {
      return 2;
    }
  });
  useEffect(() => {
    if (!federated || typeof localStorage === 'undefined') return;
    try {
      localStorage.setItem('astra:fedChatGrouping', JSON.stringify(fedView));
    } catch {
      // ignore storage failures
    }
  }, [fedView, federated]);
  const effective = federated ? fedView : appView;
  const setEffective = (next: number) => {
    if (federated) setFedView(next);
    // Never leak the federated-only value 2 into the single-machine saved app view.
    if (next === 0 || next === 1) appSetView?.(next);
  };
  return [effective, setEffective];
}
