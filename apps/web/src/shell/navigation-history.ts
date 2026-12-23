import { id as newId } from '../shared/core';

export interface SideraNavState {
  readonly v: 1;
  readonly chainId: string;
  readonly entryId: string;
  readonly index: number;
  readonly parentEntryId?: string;
  readonly section: string;
  readonly path: string;
  readonly machineId: string | null;
  readonly layer: string;
  readonly projectRef?: string;
  readonly demandId?: string;
  readonly taskId?: string;
  readonly pane?: string;
}

export interface ViewSnapshot {
  seed?: any;
  scroll?: Record<string, number>;
  search?: Record<string, string>;
  tab?: Record<string, number>;
  filters?: Record<string, any>;
  drawer?: any;
  taskTab?: number;
  mobileShelfOpen?: boolean;
  [key: string]: any;
}

export interface NavFrame extends SideraNavState {
  readonly projectPath?: string;
}

export interface NavTarget {
  readonly path: string;
  readonly layer: string;
  readonly section?: string;
  readonly projectPath?: string;
  readonly projectRef?: string;
  readonly demandId?: string | null;
  readonly taskId?: string | null;
  readonly pane?: string | null;
  readonly machineId?: string | null;
  readonly parent?: boolean;
  readonly mode?: 'auto' | 'push' | 'replace';
  readonly seed?: any;
  readonly snapshot?: Partial<ViewSnapshot>;
}

export interface NavApplyMeta {
  readonly restored: boolean;
  readonly fromPop: boolean;
  readonly notice?: string;
  readonly snapshot: ViewSnapshot;
}

export interface NavigationHistoryOptions {
  readonly history?: History;
  readonly location?: Location;
  readonly apply: (frame: NavFrame, meta: NavApplyMeta) => void;
  readonly getDirty?: () => boolean;
  readonly confirmLeave?: () => Promise<boolean>;
}

export function normalizeNavPath(raw: string): string {
  let path = String(raw ?? '').replace(/^\/+/, '').trim();
  if (path.startsWith('?')) path = path.replace(/^\?.*$/, '');
  if (path === '' || path === 'runtime-configs') return path === 'runtime-configs' ? 'runtimes' : 'chats';
  return path.replace(/\/+$/, '');
}

export function sectionOfPath(path: string): string {
  const normalized = normalizeNavPath(path);
  const first = normalized.split('/')[0] || 'chats';
  return ['chats', 'roles', 'skills', 'runtimes', 'connections'].includes(first) ? first : first;
}

export function inferLayer(path: string): string {
  const normalized = normalizeNavPath(path);
  const [section, ...rest] = normalized.split('/');
  if (section === 'chats') {
    if (normalized === 'chats/new') return 'object';
    return rest.length > 0 && rest[0] ? 'object' : 'list';
  }
  if (section === 'runtimes') return rest.length > 0 && rest[0] ? 'object' : 'overview';
  if (section === 'roles' || section === 'skills') return rest.length > 0 && rest[0] ? 'object' : 'list';
  if (section === 'connections') return 'group';
  return rest.length > 0 && rest[0] ? 'object' : 'list';
}

function readNavState(state: unknown): SideraNavState | null {
  if (!state || typeof state !== 'object') return null;
  const raw = (state as Record<string, unknown>).sideraNav;
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  if (value.v !== 1) return null;
  if (
    typeof value.chainId !== 'string' ||
    typeof value.entryId !== 'string' ||
    typeof value.index !== 'number' ||
    typeof value.path !== 'string' ||
    typeof value.section !== 'string' ||
    typeof value.layer !== 'string'
  ) {
    return null;
  }
  return {
    v: 1,
    chainId: value.chainId,
    entryId: value.entryId,
    index: value.index,
    ...(typeof value.parentEntryId === 'string' ? { parentEntryId: value.parentEntryId } : {}),
    section: value.section,
    path: value.path,
    machineId: typeof value.machineId === 'string' ? value.machineId : null,
    layer: value.layer,
    ...(typeof value.projectRef === 'string' ? { projectRef: value.projectRef } : {}),
    ...(typeof value.demandId === 'string' ? { demandId: value.demandId } : {}),
    ...(typeof value.taskId === 'string' ? { taskId: value.taskId } : {}),
    ...(typeof value.pane === 'string' ? { pane: value.pane } : {})
  };
}

function serializeFrame(frame: NavFrame): SideraNavState {
  return {
    v: 1,
    chainId: frame.chainId,
    entryId: frame.entryId,
    index: frame.index,
    ...(frame.parentEntryId ? { parentEntryId: frame.parentEntryId } : {}),
    section: frame.section,
    path: frame.path,
    machineId: frame.machineId ?? null,
    layer: frame.layer,
    ...(frame.projectRef ? { projectRef: frame.projectRef } : {}),
    ...(frame.demandId ? { demandId: frame.demandId } : {}),
    ...(frame.taskId ? { taskId: frame.taskId } : {}),
    ...(frame.pane ? { pane: frame.pane } : {})
  };
}

function frameKey(frame: {
  section: string;
  path: string;
  layer: string;
  machineId: string | null;
  projectRef?: string;
  demandId?: string;
  taskId?: string;
  pane?: string;
}): string {
  return [
    frame.section,
    frame.path,
    frame.layer,
    frame.machineId ?? '',
    frame.projectRef ?? '',
    frame.demandId ?? '',
    frame.taskId ?? '',
    frame.pane ?? ''
  ].join('|');
}

export class NavigationHistory {
  private readonly history: History;
  private readonly location: Location;
  private readonly apply: NavigationHistoryOptions['apply'];
  private readonly getDirty: () => boolean;
  private readonly confirmLeave: () => Promise<boolean>;
  private chainId = '';
  private current: NavFrame | null = null;
  private records = new Map<number, NavFrame>();
  private snapshots = new Map<string, ViewSnapshot>();
  private projectPaths = new Map<string, string>();
  private projectRefs = new Map<string, string>();
  private pendingGo = false;
  private compensation: { replayDelta: number } | null = null;
  private allowPop = false;
  private busy = false;
  private attached = false;
  private attachedListener: ((event: PopStateEvent) => void) | null = null;

  constructor(options: NavigationHistoryOptions) {
    this.history = options.history ?? window.history;
    this.location = options.location ?? window.location;
    this.apply = options.apply;
    this.getDirty = options.getDirty ?? (() => false);
    this.confirmLeave = options.confirmLeave ?? (async () => true);
  }

  get currentFrame(): NavFrame | null {
    return this.current;
  }

  snapshotOf(entryId?: string): ViewSnapshot {
    const key = entryId ?? this.current?.entryId;
    return key ? this.snapshots.get(key) ?? {} : {};
  }

  patchSnapshot(patch: Partial<ViewSnapshot>, entryId?: string): void {
    const key = entryId ?? this.current?.entryId;
    if (!key) return;
    const prev = this.snapshots.get(key) ?? {};
    this.snapshots.set(key, {
      ...prev,
      ...patch,
      ...(patch.scroll ? { scroll: { ...(prev.scroll ?? {}), ...patch.scroll } } : {}),
      ...(patch.search ? { search: { ...(prev.search ?? {}), ...patch.search } } : {}),
      ...(patch.tab ? { tab: { ...(prev.tab ?? {}), ...patch.tab } } : {}),
      ...(patch.filters ? { filters: { ...(prev.filters ?? {}), ...patch.filters } } : {})
    });
  }

  projectRefFor(path: string): string {
    const existing = this.projectRefs.get(path);
    if (existing) return existing;
    let ref = '';
    do {
      ref = `proj_${this.projectPaths.size + 1}_${newId().slice(0, 6)}`;
    } while (this.projectPaths.has(ref));
    this.projectPaths.set(ref, path);
    this.projectRefs.set(path, ref);
    return ref;
  }

  resolveProjectRef(ref: string | undefined): string | undefined {
    return ref ? this.projectPaths.get(ref) : undefined;
  }

  private makeFrame(
    target: NavTarget,
    base?: Partial<Pick<NavFrame, 'chainId' | 'entryId' | 'index' | 'parentEntryId'>>
  ): NavFrame {
    const path = normalizeNavPath(target.path);
    const section = target.section ?? sectionOfPath(path);
    let projectRef = target.projectRef;
    if (!projectRef && target.projectPath) projectRef = this.projectRefFor(target.projectPath);
    const projectPath = target.projectPath ?? this.resolveProjectRef(projectRef);
    return {
      v: 1,
      chainId: base?.chainId ?? this.chainId,
      entryId: base?.entryId ?? newId(),
      index: base?.index ?? 0,
      ...(base?.parentEntryId ? { parentEntryId: base.parentEntryId } : {}),
      section,
      path,
      machineId: target.machineId !== undefined ? (target.machineId ?? null) : (this.current?.machineId ?? null),
      layer: target.layer,
      ...(projectRef ? { projectRef } : {}),
      ...(projectPath ? { projectPath } : {}),
      ...(target.demandId ? { demandId: target.demandId } : {}),
      ...(target.taskId ? { taskId: target.taskId } : {}),
      ...(target.pane ? { pane: target.pane } : {})
    };
  }

  private writeState(mode: 'push' | 'replace', frame: NavFrame, url?: string): void {
    const existing =
      this.history.state && typeof this.history.state === 'object'
        ? (this.history.state as Record<string, unknown>)
        : {};
    const state = { ...existing, sideraNav: serializeFrame(frame) };
    const targetUrl = url ?? '/' + frame.path;
    if (mode === 'push') this.history.pushState(state, '', targetUrl);
    else this.history.replaceState(state, '', targetUrl);
  }

  private record(frame: NavFrame): void {
    this.records.set(frame.index, frame);
  }

  private setSnapshotForNewEntry(entryId: string, seed: any, extra?: Partial<ViewSnapshot>): void {
    this.snapshots.set(entryId, { ...(seed !== undefined ? { seed } : {}), ...(extra ?? {}) });
  }

  private resolveRestored(raw: SideraNavState): { frame: NavFrame; unresolvedProject: boolean } {
    const projectPath = this.resolveProjectRef(raw.projectRef);
    if (raw.projectRef && !projectPath) {
      const fallback = this.makeFrame({
        path: 'chats',
        layer: 'list',
        section: 'chats',
        machineId: raw.machineId
      });
      return {
        frame: {
          ...fallback,
          chainId: raw.chainId,
          entryId: raw.entryId,
          index: raw.index,
          ...(raw.parentEntryId ? { parentEntryId: raw.parentEntryId } : {})
        },
        unresolvedProject: true
      };
    }
    return {
      frame: {
        ...raw,
        ...(projectPath ? { projectPath } : {})
      },
      unresolvedProject: false
    };
  }

  private shouldReplace(current: NavFrame, target: NavFrame, opts: NavTarget): boolean {
    if (opts.mode === 'replace') return true;
    if (opts.mode === 'push') return false;
    if (current.section !== target.section) return false;
    if (target.layer === 'workspaceList' || target.layer === 'preview') return false;
    if (current.layer === target.layer) {
      if (target.layer === 'object') return true;
      if (target.layer === 'project') return true;
      if (target.layer === 'demand') return true;
      if (target.layer === 'task') return !opts.parent;
      if (target.layer === 'overview') return true;
      if (target.layer === 'group') return true;
      if (target.layer === 'list') return true;
      return current.path === target.path;
    }
    if (
      current.section === 'runtimes' &&
      current.path.startsWith('runtimes/') &&
      target.path.startsWith('runtimes/')
    ) {
      return true;
    }
    return false;
  }

  private isStructuralChild(current: NavFrame, target: NavFrame, opts: NavTarget): boolean {
    if (opts.parent !== undefined) return opts.parent;
    if (current.section !== target.section) return false;
    if (target.layer === 'workspaceList' || target.layer === 'preview') return true;
    if ((current.layer === 'list' || current.layer === 'overview') && target.layer === 'object') {
      return true;
    }
    if (current.layer === 'list' && target.layer === 'project') return true;
    return false;
  }

  initialize(): NavFrame {
    const location = this.location;
    const rawPathname = location.pathname || '/';
    const legacy = rawPathname.startsWith('/runtime-configs');
    const path = legacy
      ? 'runtimes'
      : normalizeNavPath(rawPathname === '/' ? 'chats' : rawPathname.slice(1));
    const existingRaw = readNavState(this.history.state);
    if (existingRaw) {
      const { frame, unresolvedProject } = this.resolveRestored(existingRaw);
      if (
        !unresolvedProject &&
        (existingRaw.path === path || (legacy && existingRaw.path === 'runtimes'))
      ) {
        this.chainId = existingRaw.chainId;
        this.current = frame;
        this.record(frame);
        this.apply(frame, {
          restored: true,
          fromPop: false,
          snapshot: this.snapshotOf(frame.entryId)
        });
        return frame;
      }
      if (unresolvedProject) {
        this.chainId = existingRaw.chainId;
        this.current = frame;
        this.record(frame);
        this.writeState('replace', frame, '/chats');
        const notice = '任务空间已不可用，已返回对话';
        this.apply(frame, {
          restored: false,
          fromPop: false,
          notice,
          snapshot: this.snapshotOf(frame.entryId)
        });
        return frame;
      }
    }
    this.chainId = existingRaw?.chainId ?? newId();
    const frame = this.makeFrame({
      path,
      layer: inferLayer(path),
      section: sectionOfPath(path)
    });
    const initial: NavFrame = {
      ...frame,
      index: 0,
      entryId: existingRaw?.entryId ?? frame.entryId,
      chainId: this.chainId
    };
    this.current = initial;
    this.record(initial);
    // Mark this slot as a managed entry without pushing a new history item.
    this.writeState('replace', initial, rawPathname || '/');
    this.apply(initial, {
      restored: false,
      fromPop: false,
      snapshot: this.snapshotOf(initial.entryId)
    });
    return initial;
  }

  attach(): () => void {
    if (this.attached) return () => undefined;
    this.attached = true;
    this.attachedListener = (event: PopStateEvent) => this.onPopState(event);
    window.addEventListener('popstate', this.attachedListener);
    this.initialize();
    return () => {
      if (this.attachedListener) window.removeEventListener('popstate', this.attachedListener);
      this.attachedListener = null;
      this.attached = false;
    };
  }

  private guard(action: () => void): void {
    if (this.busy) return;
    if (this.current && this.getDirty()) {
      this.busy = true;
      void this.confirmLeave().then((ok) => {
        this.busy = false;
        if (ok) action();
      });
      return;
    }
    action();
  }

  private captureFocus(): void {
    if (typeof document === 'undefined') return;
    const entryId = this.current?.entryId;
    if (!entryId) return;
    const active = document.activeElement as HTMLElement | null;
    if (!active || active === document.body || typeof active.getAttribute !== 'function') return;
    const navKey = active.getAttribute('data-nav-key');
    const aria = active.getAttribute('aria-label');
    if (!navKey && !aria) return;
    this.patchSnapshot(
      { focus: { ...(navKey ? { key: navKey } : {}), ...(aria ? { aria } : {}) } },
      entryId
    );
  }

  enter(target: NavTarget): void {
    if (this.pendingGo || this.busy) return;
    const candidate = this.makeFrame(target);
    if (this.current && frameKey(this.current) === frameKey(candidate)) {
      if (target.seed !== undefined || target.snapshot !== undefined) {
        this.patchSnapshot(
          { ...(target.snapshot ?? {}), ...(target.seed !== undefined ? { seed: target.seed } : {}) },
          this.current.entryId
        );
      }
      // Re-selecting the same row must still let the shell close a mobile overlay.
      this.apply(this.current, {
        restored: false,
        fromPop: false,
        snapshot: this.snapshotOf(this.current.entryId)
      });
      return;
    }
    this.guard(() => this.applyEnter(target, candidate));
  }

  private applyEnter(target: NavTarget, candidate: NavFrame): void {
    this.captureFocus();
    const current = this.current;
    const replace = current ? this.shouldReplace(current, candidate, target) : true;
    const mode = replace ? 'replace' : 'push';
    const structural = current && !replace ? this.isStructuralChild(current, candidate, target) : false;
    const frame: NavFrame = current
      ? replace
        ? {
            ...candidate,
            chainId: current.chainId,
            entryId: current.entryId,
            index: current.index,
            parentEntryId: current.parentEntryId,
            machineId: target.machineId !== undefined ? (target.machineId ?? null) : current.machineId
          }
        : {
            ...candidate,
            chainId: current.chainId,
            index: current.index + 1,
            parentEntryId: structural ? current.entryId : undefined
          }
      : { ...candidate, index: 0 };
    if (mode === 'push') {
      const newIndex = frame.index;
      for (const key of [...this.records.keys()]) {
        if (key >= newIndex) this.records.delete(key);
      }
      this.setSnapshotForNewEntry(frame.entryId, target.seed, target.snapshot);
      this.writeState('push', frame);
    } else {
      const existingSnapshot = this.snapshots.get(frame.entryId) ?? {};
      const merged: ViewSnapshot = { ...existingSnapshot, ...(target.snapshot ?? {}) };
      if (target.seed !== undefined) merged.seed = target.seed;
      else delete merged.seed;
      this.snapshots.set(frame.entryId, merged);
      this.writeState('replace', frame);
    }
    this.current = frame;
    this.record(frame);
    this.apply(frame, {
      restored: false,
      fromPop: false,
      snapshot: this.snapshotOf(frame.entryId)
    });
  }

  private findAncestor(target: NavFrame, direction: 'ancestor' | 'any' = 'ancestor'): NavFrame | null {
    if (!this.current) return null;
    const key = frameKey(target);
    const candidates = [...this.records.values()]
      .filter((entry) => {
        if (entry.chainId !== this.current!.chainId) return false;
        if (frameKey(entry) !== key) return false;
        if (direction === 'ancestor') return entry.index < this.current!.index;
        return entry.index !== this.current!.index;
      })
      .sort((a, b) => b.index - a.index);
    if (!candidates.length) return null;
    if (direction === 'ancestor') {
      // Every index between the candidate and current must be known so history.go is a verified step.
      const candidate = candidates[0]!;
      for (let i = candidate.index + 1; i < this.current!.index; i++) {
        if (!this.records.has(i)) return null;
      }
      return candidate;
    }
    return candidates[0]!;
  }

  private goToRecorded(target: NavFrame): boolean {
    if (!this.current || this.pendingGo) return false;
    const delta = target.index - this.current.index;
    if (delta === 0) return false;
    this.pendingGo = true;
    this.history.go(delta);
    return true;
  }

  private replaceTo(target: NavTarget): void {
    const candidate = this.makeFrame(target);
    if (this.current && frameKey(this.current) === frameKey(candidate)) return;
    this.guard(() => this.applyReplaceWithoutGuard(target, candidate));
  }

  private applyReplaceWithoutGuard(target: NavTarget, candidate: NavFrame): void {
    this.captureFocus();
    const current = this.current;
    const frame: NavFrame = current
      ? {
          ...candidate,
          chainId: current.chainId,
          entryId: current.entryId,
          index: current.index,
          machineId: target.machineId !== undefined ? (target.machineId ?? null) : current.machineId
        }
      : { ...candidate, index: 0 };
    this.writeState('replace', frame);
    this.current = frame;
    this.record(frame);
    if (target.snapshot) this.patchSnapshot(target.snapshot, frame.entryId);
    this.apply(frame, {
      restored: true,
      fromPop: false,
      snapshot: this.snapshotOf(frame.entryId)
    });
  }

  replace(target: NavTarget): void {
    this.replaceTo(target);
  }

  up(target: NavTarget): void {
    if (this.pendingGo || this.busy) return;
    const candidate = this.makeFrame(target);
    if (this.current && frameKey(this.current) === frameKey(candidate)) return;
    this.guard(() => {
      const ancestor = this.findAncestor(candidate, 'ancestor');
      if (ancestor) {
        if (target.snapshot) this.patchSnapshot(target.snapshot, ancestor.entryId);
        if (this.goToRecorded(ancestor)) return;
      }
      this.applyReplaceWithoutGuard(target, candidate);
    });
  }

  jump(target: NavTarget): void {
    if (this.pendingGo || this.busy) return;
    const candidate = this.makeFrame(target);
    if (this.current && frameKey(this.current) === frameKey(candidate)) return;
    this.guard(() => {
      const ancestor = this.findAncestor(candidate, 'any');
      if (ancestor && ancestor.index < (this.current?.index ?? 0) && this.goToRecorded(ancestor)) return;
      this.applyReplaceWithoutGuard(target, candidate);
    });
  }

  root(target: NavTarget): void {
    if (this.pendingGo || this.busy) return;
    const candidate = this.makeFrame(target);
    if (this.current && frameKey(this.current) === frameKey(candidate)) return;
    this.guard(() => {
      const ancestor = this.findAncestor(candidate, 'ancestor');
      if (ancestor && this.goToRecorded(ancestor)) return;
      this.applyReplaceWithoutGuard(target, candidate);
    });
  }

  dismiss(target: NavTarget): void {
    if (this.pendingGo || this.busy) return;
    const candidate = this.makeFrame(target);
    if (this.current && frameKey(this.current) === frameKey(candidate)) return;
    this.guard(() => {
      const ancestor = this.findAncestor(candidate, 'ancestor');
      if (ancestor && this.goToRecorded(ancestor)) return;
      this.applyReplaceWithoutGuard(target, candidate);
    });
  }

  getFrame(entryId: string): NavFrame | null {
    for (const frame of this.records.values()) {
      if (frame.entryId === entryId) return frame;
    }
    return null;
  }

  syncMachine(machineId: string | null): void {
    if (!this.current) return;
    const normalized = machineId ?? null;
    if ((this.current.machineId ?? null) === normalized) return;
    const frame = { ...this.current, machineId: normalized };
    this.writeState('replace', frame);
    this.current = frame;
    this.record(frame);
  }

  private onPopState(event: PopStateEvent): void {
    const raw = readNavState(event.state ?? this.history.state);
    if (this.compensation) {
      const replayDelta = this.compensation.replayDelta;
      this.compensation = null;
      // Compensated back to the old entry: ask before replaying the original delta.
      this.busy = true;
      void this.confirmLeave().then((ok) => {
        this.busy = false;
        if (!ok) return;
        this.allowPop = true;
        this.history.go(replayDelta);
      });
      return;
    }
    const pathFromLocation = normalizeNavPath(
      (this.location.pathname || '/') === '/' ? 'chats' : (this.location.pathname || '').slice(1)
    );
    let resolved: { frame: NavFrame; unresolvedProject: boolean };
    if (raw && raw.path === pathFromLocation) {
      resolved = this.resolveRestored(raw);
    } else if (raw && raw.v === 1 && (raw.path === 'runtimes' || raw.path === 'chats')) {
      resolved = this.resolveRestored(raw);
    } else {
      const fallback = this.makeFrameForLocation(pathFromLocation);
      resolved = { frame: fallback, unresolvedProject: false };
    }
    let { frame } = resolved;
    if (this.allowPop) {
      this.allowPop = false;
    } else if (this.current && this.getDirty()) {
      const delta =
        raw && Number.isFinite(raw.index) && raw.chainId === this.current.chainId
          ? raw.index - this.current.index
          : NaN;
      if (Number.isFinite(delta) && delta !== 0) {
        this.compensation = { replayDelta: delta };
        this.history.go(-delta);
        return;
      }
    }
    if (raw && raw.path !== pathFromLocation && resolved.unresolvedProject) {
      // keep fallback
    }
    if (resolved.unresolvedProject) {
      frame = {
        ...frame,
        chainId: raw?.chainId ?? this.chainId,
        entryId: raw?.entryId ?? frame.entryId,
        index: raw?.index ?? this.current?.index ?? 0
      };
      this.writeState('replace', frame, '/chats');
      this.pendingGo = false;
      this.current = frame;
      this.record(frame);
      this.apply(frame, {
        restored: false,
        fromPop: true,
        notice: '任务空间已不可用，已返回对话',
        snapshot: this.snapshotOf(frame.entryId)
      });
      return;
    }
    this.pendingGo = false;
    this.current = frame;
    this.record(frame);
    this.apply(frame, {
      restored: true,
      fromPop: true,
      snapshot: this.snapshotOf(frame.entryId)
    });
  }


  private makeFrameForLocation(path: string): NavFrame {
    const fallbackIndex = this.current?.index ?? 0;
    const frame = this.makeFrame({
      path,
      layer: inferLayer(path),
      section: sectionOfPath(path)
    });
    return {
      ...frame,
      chainId: this.chainId || newId(),
      entryId: frame.entryId,
      index: fallbackIndex
    };
  }
}
