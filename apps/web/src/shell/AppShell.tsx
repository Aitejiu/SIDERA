import { ContextHost } from '../shared/ContextMenu';
import { visibleTitle } from '../shared/shareText';
import { useState, useEffect, useRef } from 'react';
import { MessagesSquare, Sun, PanelLeft, Menu as Bars, Plus, X, Search, CornerDownLeft, Smartphone, Server } from 'lucide-react';
import { api, apiUrl, askConfirm, ctx, saved, Modal, Icon, ConfirmHost, Empty, matches, by } from '../shared/core';
import {
  NavigationHistory,
  inferLayer,
  normalizeNavPath,
  sectionOfPath,
  type NavFrame,
  type NavTarget,
  type NavApplyMeta
} from './navigation-history';
import { Chat } from '../panels/chats/Chat';
import { Studio } from './StudioRouter';
import { nav as NAV_SECTIONS, Switcher } from './Navigation';
import {
  RemotePairingGate,
  registerServiceWorker,
  useNeedsMeNotifications,
  useRemoteAccess,
  useResumeRefresh
} from '../panels/remote-access/RemoteAccess';
import { useFederation, type OpenScopedTargetExtra } from '../shared/federation-context';
import { OfflineSnapshotBanner } from '../panels/federation/MachineModal';
import { PeerMachineModal } from '../panels/peer-share/PeerMachineModal';
import { TransferDock } from '../panels/peer-share/TransferDock';
import { useWorkspaceSummaries } from '../panels/chats/workspace-loader';
import { Editor as RoleEditor } from '../panels/roles/RoleEditor';
import { ScanSkills } from '../panels/skills/ScanSkillsModal';
import { ProjectNav, TaskSpace } from '../panels/task-space/TaskSpace';
import { ShareTrigger, ShareCard, openShare } from '../panels/task-space/Sharing';
import { ComposerUploads, useComposerUploads } from '../panels/peer-share/ComposerUploads';
import {
  WorkspaceDirectoryUpload,
  WorkspacePreviewActions,
  WorkspaceShareModal,
  downloadWorkspaceEntry,
  hasOnlineShareTargets
} from '../panels/peer-share/WorkspaceFileShare';

function normalizeChats(chats: any[]) {
  chats.forEach((c) => {
    c.title = visibleTitle(c.title);
  });
  chats.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return chats;
}

function initialRoute() {
  return location.pathname.startsWith('/runtime-configs')
    ? 'runtimes'
    : location.pathname.slice(1) || 'chats';
}

export function App() {
  const [path, setPath] = useState(initialRoute()),
    [navFrame, setNavFrame] = useState<NavFrame | null>(null),
    [section, key] = path.split('/'),
    [db, update] = useState<any>(),
    [error, err] = useState(''),
    [toast, tell] = useState(''),
    [popup, pop] = useState<any>(),
    [theme, setTheme] = saved('theme', 0),
    [width, setWidth] = saved('width', 0),
    [view, setView] = saved('chatGrouping', 0),
    [sidebar, side] = saved('side', true),
    [mobile, mob] = useState(false),
    [seed, seedSet] = useState<any>({}),
    [tabs, setTabs] = saved<string[]>('tabs', []),
    [system, sys] = useState(matchMedia('(prefers-color-scheme:dark)').matches);
  const visit = useRef<Record<string, string>>({});
  visit.current[section] = path;
  const [project, openProjectState] = useState('');
  const [pulse, bump] = useState(0),
    [chatPulse, signal] = useState(0),
    [resumePulse, bumpResume] = useState(0),
    [taskSignal, bumpTask] = useState<{ n: number; project?: string }>({ n: 0 });
  const [unread, setUnread] = useState<string[]>([]);
  const invalidate = () => bump((n) => n + 1);
  const dirtyRef = useRef(false);
  const confirmLeaveRef = useRef<() => Promise<boolean>>(async () => true);
  confirmLeaveRef.current = () =>
    askConfirm({
      title: '放弃未保存的修改？',
      description: '离开当前页面将丢弃尚未保存的改动。',
      tone: 'danger',
      action: '放弃修改'
    });
  const applyFrameRef = useRef<(frame: NavFrame, meta: NavApplyMeta) => void>(() => undefined);
  const federationRef = useRef<any>(null);
  const restoringScopeRef = useRef(false);
  const lastApplyMetaRef = useRef<NavApplyMeta | null>(null);
  const forceMobileOpenRef = useRef(false);
  const mobileRef = useRef(false);
  const [nav] = useState(
    () =>
      new NavigationHistory({
        apply: (frame, meta) => applyFrameRef.current(frame, meta),
        getDirty: () => dirtyRef.current,
        confirmLeave: () => confirmLeaveRef.current()
      })
  );
  const setMobileState = (next: boolean, syncOverviewSnapshot = false) => {
    mobileRef.current = next;
    if (next) side(true);
    mob(next);
    if (syncOverviewSnapshot && nav.currentFrame?.layer === 'overview') {
      nav.patchSnapshot({ mobileShelfOpen: next }, nav.currentFrame.entryId);
    }
  };
  const openMobile = (next: boolean) => {
    setMobileState(next, true);
  };
  const dbRef = useRef<any>(undefined);
  dbRef.current = db;
  const loadId = useRef(0);
  const chatsLoadId = useRef(0);
  const chatsAppliedId = useRef(0);
  const scopeEpochRef = useRef(0);
  const chatsInFlightRef = useRef<{ scopeEpoch: number; promise: Promise<void> } | null>(null);
  const chatsDirtyRef = useRef(false);
  const invalidateScopes = () => {
    scopeEpochRef.current += 1;
    loadId.current += 1;
    chatsLoadId.current += 1;
    chatsAppliedId.current = chatsLoadId.current;
    chatsInFlightRef.current = null;
    chatsDirtyRef.current = false;
    update(undefined);
    err('');
  };
  const dark = theme === 1 || (theme === 2 && system);
  const applyFrame = (frame: NavFrame, meta: NavApplyMeta) => {
    lastApplyMetaRef.current = meta;
    setPath(frame.path);
    setProjectState(frame.projectPath || '');
    const snapshot = meta.snapshot ?? {};
    seedSet(snapshot.seed !== undefined ? snapshot.seed : {});
    setNavFrame(frame);
    pop(null);
    const narrow = typeof window !== 'undefined' && (window.innerWidth || 0) <= 800;
    const forceOpenMobile = forceMobileOpenRef.current;
    forceMobileOpenRef.current = false;
    const restoreOverviewShelf = frame.layer === 'overview' && Boolean(snapshot.mobileShelfOpen);
    if (narrow && (frame.layer === 'list' || forceOpenMobile || restoreOverviewShelf)) {
      side(true);
      setMobileState(true, false);
    } else {
      setMobileState(false, false);
    }
    if (narrow && forceOpenMobile && frame.layer === 'overview') nav.patchSnapshot({ mobileShelfOpen: true }, frame.entryId);
    if (frame.section) visit.current[frame.section] = frame.path;
    if (meta.notice) {
      window.dispatchEvent(new CustomEvent('notice', { detail: meta.notice }));
    }
    const fed = federationRef.current;
    if (fed) {
      const desired = frame.machineId ?? null;
      const active = fed.activeMachineId ?? null;
      if (desired !== active) {
        restoringScopeRef.current = true;
        try {
          fed.selectMachine(desired, { preserveRoute: true });
        } finally {
          restoringScopeRef.current = false;
        }
      }
    }
  };
  applyFrameRef.current = applyFrame;
  function setProjectState(next: string) {
    openProjectState(next);
  }
  function openProject(next: string) {
    const current = nav.currentFrame;
    const inTaskSpace =
      current &&
      current.section === 'chats' &&
      (current.layer === 'project' || current.layer === 'demand' || current.layer === 'task');
    if (!next) {
      const entryPath = inTaskSpace ? current!.path : path;
      nav.up({
        path: entryPath === 'chats' ? 'chats' : entryPath,
        layer: entryPath === 'chats' ? 'list' : inferLayer(entryPath),
        section: 'chats',
        projectPath: undefined,
        demandId: undefined,
        taskId: undefined
      });
      return;
    }
    if (inTaskSpace) {
      const curProject = current!.projectPath;
      if (curProject === next) {
        nav.root({
          path: current!.path,
          section: 'chats',
          layer: 'project',
          projectPath: next
        });
        return;
      }
      nav.enter({
        path: current!.path.startsWith('chats') ? current!.path : 'chats',
        section: 'chats',
        layer: 'project',
        projectPath: next,
        mode: 'replace'
      });
      return;
    }
    nav.enter({
      path: path.startsWith('chats') ? path : 'chats',
      section: 'chats',
      layer: 'project',
      projectPath: next,
      parent: true
    });
  }
  function go(s: string, data: any = {}) {
    const wasMobileOpen = mobileRef.current;
    const clean = normalizeNavPath(s);
    const target: NavTarget = {
      path: clean,
      section: sectionOfPath(clean),
      layer: inferLayer(clean),
      seed: data && Object.keys(data).length > 0 ? data : undefined
    };
    const current = nav.currentFrame;
    if (current && current.layer === 'overview' && target.layer === 'object') {
      nav.patchSnapshot({ mobileShelfOpen: wasMobileOpen }, current.entryId);
    }
    if (wasMobileOpen) setMobileState(false, false);
    if (current && current.path === clean && current.layer === target.layer && data && Object.keys(data).length > 0) {
      nav.enter({ ...target, mode: 'replace' });
      return;
    }
    nav.enter(target);
  }
  async function refresh() {
    const startEpoch = scopeEpochRef.current;
    const request = ++loadId.current;
    const chatsRequest = ++chatsLoadId.current;
    const [chats, roles, r, skills, mcps, keys, mem, apps] = await Promise.all(
      [
        'chats?includeArchived=1',
        'roles?includeArchived=true',
        'runtimes',
        'skills?includeArchived=true',
        'connections/mcps?includeArchived=true',
        'credentials?includeRevoked=true',
        'memory-connections?includeArchived=true',
        'local-apps'
      ].map((s) => api(s, undefined, 'GET', s === 'runtimes'))
    );
    if (startEpoch !== scopeEpochRef.current || request !== loadId.current) return;
    normalizeChats(chats);
    update((prev: any) => {
      if (startEpoch !== scopeEpochRef.current || request !== loadId.current) return prev;
      const keepNewerChats = Boolean(prev) && chatsRequest < chatsAppliedId.current;
      if (!keepNewerChats) chatsAppliedId.current = chatsRequest;
      const skillList = Array.isArray(skills) ? skills : [];
      const mcpList = Array.isArray(mcps) ? mcps : [];
      return {
        chats: keepNewerChats ? prev.chats : chats,
        roles,
        configs: [],
        rt: r.data,
        prefs: r.preferences,
        skills: skillList,
        mcps: mcpList,
        res: [...skillList, ...mcpList],
        keys,
        mem,
        apps: apps.apps
      };
    });
    err('');
  }
  function refreshChats(): Promise<void> {
    if (!dbRef.current) return refresh();
    const activeEpoch = scopeEpochRef.current;
    if (chatsInFlightRef.current && chatsInFlightRef.current.scopeEpoch === activeEpoch) {
      chatsDirtyRef.current = true;
      return chatsInFlightRef.current.promise;
    }
    chatsDirtyRef.current = false;
    let promise!: Promise<void>;
    promise = (async () => {
      try {
        for (;;) {
          if (!dbRef.current) {
            await refresh();
            return;
          }
          const startEpoch = scopeEpochRef.current;
          if (startEpoch !== activeEpoch) return;
          const request = ++chatsLoadId.current;
          chatsDirtyRef.current = false;
          const chats = await api('chats?includeArchived=1');
          if (startEpoch !== scopeEpochRef.current) return;
          if (request >= chatsAppliedId.current) {
            normalizeChats(chats);
            update((prev: any) => {
              if (startEpoch !== scopeEpochRef.current) return prev;
              if (!prev) return prev;
              if (request < chatsAppliedId.current) return prev;
              chatsAppliedId.current = request;
              return { ...prev, chats };
            });
            err('');
          }
          if (!chatsDirtyRef.current) return;
        }
      } finally {
        if (chatsInFlightRef.current?.promise === promise) {
          chatsInFlightRef.current = null;
        }
      }
    })();
    chatsInFlightRef.current = { scopeEpoch: activeEpoch, promise };
    return promise;
  }
  const openProjectFromNotice = (target: string) => {
    nav.enter({
      path: 'chats',
      section: 'chats',
      layer: 'project',
      projectPath: target,
      mode: 'push'
    });
  };
  const remote = useRemoteAccess({
    pop,
    onUnauthenticated: () => {
      pop(null);
      invalidateScopes();
    },
    onOpenProject: openProjectFromNotice
  });
  const navigateScopedTarget = (nextPath: string, extra?: OpenScopedTargetExtra & { machineId?: string | null }) => {
    const clean = normalizeNavPath(nextPath);
    nav.enter({
      path: clean,
      section: sectionOfPath(clean),
      layer: inferLayer(clean),
      ...(extra?.projectKey ? { projectPath: extra.projectKey, layer: 'project', section: 'chats', path: clean.startsWith('chats') ? clean : 'chats' } : {}),
      ...(extra && 'machineId' in extra ? { machineId: extra.machineId ?? null } : {}),
      ...(extra?.seed ? { seed: extra.seed } : {})
    });
  };
  const federation = useFederation({
    authenticated: remote.authenticated,
    pop,
    fallbackDb: db,
    confirmBeforeScopeChange: () => {
      if (restoringScopeRef.current || !dirtyRef.current) return true;
      return confirmLeaveRef.current().then((ok) => {
        if (ok) dirtyRef.current = false;
        return ok;
      });
    },
    onNavigate: navigateScopedTarget,
    onScopeChange: (info) => {
      // 解耦范围筛选与实例作用域：切换实例归属机只失效旧数据与浮层，不独立写入导航历史。
      const restoring = restoringScopeRef.current;
      const before = nav.currentFrame;
      const nextMachine = info && 'machineId' in info ? info.machineId ?? null : undefined;
      const machineChanged = nextMachine !== undefined && (before?.machineId ?? null) !== nextMachine;
      if (info && 'machineId' in info) nav.syncMachine(info.machineId ?? null);
      if (
        !restoring &&
        machineChanged &&
        before &&
        before.section === 'runtimes' &&
        before.path !== 'runtimes' &&
        before.layer === 'object'
      ) {
        // 跨机切换绝不残留旧机子路径：从详情切机先归目标机总览（replace，不叠层）。
        nav.replace({
          path: 'runtimes',
          section: 'runtimes',
          layer: 'overview',
          machineId: nextMachine ?? null
        });
      }
      invalidateScopes();
      pop(null);
      setMobileState(false, true);
    },
    renderModal: (initialTab) => <PeerMachineModal initialTab={initialTab} />
  });
  federationRef.current = federation;
  useNeedsMeNotifications({
    enabled: remote.notifyEnabled && remote.authenticated,
    taskPulse: taskSignal.n,
    lastProjectKey: taskSignal.project,
    onOpenProject: openProjectFromNotice
  });
  useResumeRefresh(remote.authenticated, () => {
    refresh().catch(() => undefined);
    invalidate();
    bumpResume((n) => n + 1);
  });
  useEffect(() => {
    registerServiceWorker();
    const media = matchMedia('(prefers-color-scheme:dark)');
    media.onchange = (e) => sys(e.matches);
    let timeout: number;
    window.addEventListener('notice', (e: any) => {
      tell(e.detail);
      clearTimeout(timeout);
      timeout = window.setTimeout(() => tell(''), 3600);
    });
  }, []);
  useEffect(() => nav.attach(), [nav]);
  useEffect(() => {
    if (!navFrame) return;
    const meta = lastApplyMetaRef.current;
    if (!meta || (!meta.fromPop && !meta.restored)) return;
    const focus = nav.snapshotOf(navFrame.entryId)?.focus;
    if (!focus || (!focus.key && !focus.aria)) return;
    const timer = window.setTimeout(() => {
      const visible = (el: HTMLElement | null): el is HTMLElement => {
        if (!el || el.closest('[hidden]') || el.closest('.shade') || el.closest('[aria-hidden="true"]')) return false;
        if (el.hasAttribute('disabled')) return false;
        const style = window.getComputedStyle(el);
        return style.display !== 'none' && style.visibility !== 'hidden';
      };
      let target: HTMLElement | null = null;
      if (focus.key) {
        target =
          [...document.querySelectorAll<HTMLElement>('[data-nav-key]')].find(
            (el) => el.getAttribute('data-nav-key') === focus.key
          ) ?? null;
      }
      if (!visible(target) && focus.aria) {
        target =
          [...document.querySelectorAll<HTMLElement>(`[aria-label]`)].find(
            (el) => el.getAttribute('aria-label') === focus.aria
          ) ?? null;
      }
      if (visible(target)) {
        try {
          target.focus({ preventScroll: true });
        } catch {
          target.focus();
        }
      }
    }, 0);
    return () => window.clearTimeout(timer);
  }, [navFrame?.entryId]);
  useEffect(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (!dirtyRef.current) return;
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, []);
  const current =
    section === 'chats' && key !== 'new'
      ? by(db?.chats || [], 'chatId', key) || (!key && db?.chats.find((c) => c.status !== 'archived'))
      : null;
  const activeId = project ? null : current?.chatId;
  const active = useRef(activeId);
  active.current = activeId;
  useEffect(() => {
    if (activeId) setUnread((xs) => xs.filter((x) => x !== activeId));
  }, [activeId]);
  useEffect(() => {
    if (remote.authenticated) {
      err('');
      refresh().catch((e) => {
        if (e?.code !== 'remote_auth_required') err(e.message);
      });
    }
  }, [remote.authenticated, federation.activeScopeKey]);
  useEffect(() => {
    if (!remote.authenticated || federation.isOfflineSnapshot) return;
    const stream = new EventSource(apiUrl('ui-events'));
    let chatsTimer: number, fullTimer: number, taskTimer: number;
    function scheduleChats() {
      clearTimeout(chatsTimer);
      chatsTimer = window.setTimeout(() => refreshChats().catch((e) => tell(e.message)), 140);
    }
    function scheduleFull() {
      clearTimeout(chatsTimer);
      clearTimeout(fullTimer);
      fullTimer = window.setTimeout(() => refresh().catch((e) => tell(e.message)), 140);
    }
    function onEvent(message: MessageEvent) {
      const e = JSON.parse(message.data);
      if (e.type === 'task_space.updated') {
        federation.schedulePanoramaRefresh();
        clearTimeout(taskTimer);
        taskTimer = window.setTimeout(() => {
          invalidate();
          bumpTask((s) => ({
            n: s.n + 1,
            project: typeof e.projectKey === 'string' ? e.projectKey : undefined
          }));
        }, 90);
        return;
      }
      if (e.type === 'catalog.changed' || e.type === 'chats.changed') federation.schedulePanoramaRefresh();
      if (e.type === 'ui.open_chat' && e.focus === true) go('chats/' + e.chatId);
      if (e.type === 'chat.unread' && e.chatId !== active.current)
        setUnread((xs) => (xs.includes(e.chatId) ? xs : [...xs, e.chatId]));
      if (
        e.type === 'chats.changed' &&
        e.reason !== 'metadata_updated' &&
        e.reason !== 'auto_title_summary'
      ) {
        if (e.chatId && e.chatId === active.current) signal((n) => n + 1);
        clearTimeout(taskTimer);
        taskTimer = window.setTimeout(invalidate, 180);
      }
      if (e.type === 'catalog.changed') scheduleFull();
      else if (
        e.type === 'chats.changed' ||
        e.type === 'chat.metadata_updated' ||
        e.type === 'chat.unread' ||
        e.type === 'ui.open_chat'
      )
        scheduleChats();
    }
    for (const type of [
      'chats.changed',
      'chat.metadata_updated',
      'catalog.changed',
      'chat.unread',
      'ui.open_chat',
      'task_space.updated'
    ])
      stream.addEventListener(type, onEvent);
    let connected = false;
    stream.onopen = () => {
      if (connected) {
        scheduleFull();
        invalidate();
      }
      connected = true;
    };
    stream.onerror = () => remote.onStreamError();
    return () => {
      stream.close();
      clearTimeout(chatsTimer);
      clearTimeout(fullTimer);
      clearTimeout(taskTimer);
    };
  }, [
    remote.authenticated,
    remote.onStreamError,
    federation.activeScopeKey,
    federation.isOfflineSnapshot
  ]);
  useEffect(() => {
    const k = current?.chatId;
    if (k && !tabs.includes(k)) setTabs([...tabs, k]);
  }, [current?.chatId]);
  const work = useWorkspaceSummaries({ chats: db?.chats, current, chatPulse, resumePulse });
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as Element | null;
      if (target?.closest?.('.ptySurface') && !e.metaKey) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        pop(popup === 'cmd' ? null : 'cmd');
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'b') {
        e.preventDefault();
        side(!sidebar);
        return;
      }
      if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing) return;
      if (target && typeof target.closest === 'function' && target.closest('input,textarea,select,[contenteditable="true"],.ptySurface')) return;
      if (document.querySelector('.traceView')) return;
      if (document.querySelector('.modal,.popup,.confirmLayer')) return;
      if (mobile) {
        e.preventDefault();
        e.stopPropagation();
        setMobileState(false, true);
        return;
      }
      const frame = nav.currentFrame;
      if (!frame) return;
      const layer = frame.layer;
      const actionable =
        layer === 'preview' ||
        layer === 'workspaceList' ||
        layer === 'task' ||
        layer === 'demand' ||
        layer === 'project' ||
        ((frame.section === 'roles' || frame.section === 'skills' || frame.section === 'runtimes') && layer === 'object');
      if (!actionable) return;
      e.preventDefault();
      e.stopPropagation();
      upCurrentFrame();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });
  useEffect(() => {
    document.documentElement.classList.toggle('dark', dark);
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', dark ? '#16171b' : '#fdfcfb');
  }, [dark]);
  if (remote.claiming || (remote.ready && remote.status && !remote.status.authenticated)) {
    return (
      <>
        <RemotePairingGate
          status={remote.status}
          claiming={remote.claiming}
          initialError={remote.claimError}
          onClaim={remote.claimWithCode}
        />
        {toast && <div role="status" className="toast">{toast}</div>}
      </>
    );
  }
  if (!db) {
    if (!error) {
      return (
        <div className="empty">
          <p>
            {federation.isRemoteMachine
              ? `正在连接「${federation.activeMachine?.label || '远程机器'}」…`
              : '正在连接本地工作台…'}
          </p>
        </div>
      );
    }
    return (
      <ctx.Provider value={{ federation, pop, close: () => pop(null), refresh, mob: openMobile, remote: remote.status, remoteAccess: remote }}>
        <div className="empty recoveryScreen">
          <div className="recoveryCard">
            <Server aria-hidden="true" />
            <b>
              {federation.isRemoteMachine
                ? `无法连接「${federation.activeMachine?.label || '远程机器'}」`
                : '工作台连接失败'}
            </b>
            <p>{error}</p>
            <div className="line wrap recoveryCardActions">
              <button
                type="button"
                className="primary"
                onClick={() => {
                  err('');
                  refresh().catch((e) => {
                    if (e?.code !== 'remote_auth_required') err(e.message);
                  });
                }}
              >
                重试连接
              </button>
              {federation.isRemoteMachine && (
                <button type="button" className="border" onClick={() => federation.selectMachine(null)}>
                  切回本机
                </button>
              )}
              {federation.supported && (
                <button type="button" className="border" onClick={() => federation.openModal(0)}>
                  机器管理
                </button>
              )}
            </div>
          </div>
        </div>
        <ContextHost />
        <ConfirmHost />
        {popup === 'cmd' ? null : popup}
        {toast && <div role="status" className="toast">{toast}</div>}
      </ctx.Provider>
    );
  }
  const groups = [
    [
      '快捷操作',
      [
        ['新建对话', Plus, () => go('chats/new')],
        ['切换外观', Sun, () => setTheme(+!dark)],
        ['切换会话侧栏', PanelLeft, () => side(!sidebar)],
        ['手机远程与设备配对', Smartphone, remote.openModal],
        ...(federation.supported ? [['多机互联与跨机传输', Server, federation.openModal]] : [])
      ]
    ],
    ['工作台导航', NAV_SECTIONS.map(([s, n, I]) => [n, I, () => go(s)])],
    ['最近对话', db.chats.filter((c) => c.status !== 'archived').map((c) => [c.title, MessagesSquare, () => go('chats/' + c.chatId)])]
  ];
  const frameNavTarget = (frame: any) => ({
    path: frame.path,
    section: frame.section ?? sectionOfPath(frame.path),
    layer: frame.layer,
    projectPath: frame.projectPath,
    machineId: frame.machineId ?? null,
    ...(frame.demandId ? { demandId: frame.demandId } : {}),
    ...(frame.taskId ? { taskId: frame.taskId } : {}),
    ...(frame.pane ? { pane: frame.pane } : {})
  });
  const upCurrentFrame = () => {
    const currentFrame = nav.currentFrame;
    if (!currentFrame) return;
    const parentFrame = currentFrame.parentEntryId ? nav.getFrame(currentFrame.parentEntryId) : null;
    if (parentFrame) {
      nav.up(frameNavTarget(parentFrame));
      return;
    }
    const f: any = currentFrame;
    const machineId = f.machineId ?? null;
    if (f.layer === 'task') {
      if (f.pane === 'demand' && f.demandId) {
        nav.up({ path: f.path, section: 'chats', layer: 'demand', projectPath: f.projectPath, demandId: f.demandId, machineId });
      } else {
        nav.up({ path: f.path, section: 'chats', layer: 'project', projectPath: f.projectPath, machineId });
      }
      return;
    }
    if (f.layer === 'demand') {
      nav.up({ path: f.path, section: 'chats', layer: 'project', projectPath: f.projectPath, machineId });
      return;
    }
    if (f.layer === 'project' || f.layer === 'workspaceList' || f.layer === 'preview') {
      nav.up({ path: f.path, section: 'chats', layer: inferLayer(f.path), machineId });
      return;
    }
    if (f.section === 'roles' || f.section === 'skills' || f.section === 'runtimes') {
      const layer = f.section === 'runtimes' ? 'overview' : 'list';
      nav.up({ path: f.section, section: f.section, layer, machineId });
    }
  };
  const close = () => pop(null);
  const fresh = (roleId?, directory?, extra = {}) =>
    go('chats/new', {
      roleId,
      directory,
      ...extra
    });
  const navApi = {
    enter: (target: NavTarget) => {
      const cur = nav.currentFrame;
      if (cur && cur.layer === 'overview' && target.layer === 'object') {
        nav.patchSnapshot({ mobileShelfOpen: mobileRef.current }, cur.entryId);
      }
      nav.enter(target);
    },
    replace: (target: NavTarget) => nav.enter({ ...target, mode: 'replace' }),
    up: (target: NavTarget) => nav.up(target),
    jump: (target: NavTarget) => nav.jump(target),
    root: (target: NavTarget) => nav.root(target),
    dismiss: (target: NavTarget) => nav.dismiss(target),
    snapshot: (entryId?: string) => nav.snapshotOf(entryId),
    patchSnapshot: (patch: any, entryId?: string) => nav.patchSnapshot(patch, entryId),
    projectRef: (projectPath: string) => nav.projectRefFor(projectPath),
    resolveProjectRef: (ref: string | undefined) => nav.resolveProjectRef(ref),
    getFrame: (entryId: string) => nav.getFrame(entryId),
    current: () => nav.currentFrame
  };
  const setFormDirty = (dirty: boolean) => {
    dirtyRef.current = dirty;
  };
  const resetSection = (nextSection: string) => {
    side(true);
    const narrow = typeof window !== 'undefined' && (window.innerWidth || 0) <= 800;
    forceMobileOpenRef.current = narrow && !dirtyRef.current;
    if (nextSection === 'chats') {
      nav.root({ path: 'chats', section: 'chats', layer: 'list' });
    } else {
      nav.root({
        path: nextSection,
        section: nextSection,
        layer: nextSection === 'connections' ? 'group' : nextSection === 'runtimes' ? 'overview' : 'list'
      });
    }
    const frame = nav.currentFrame;
    const atRoot = Boolean(
      frame &&
        frame.section === nextSection &&
        (nextSection === 'connections'
          ? frame.layer === 'group'
          : nextSection === 'runtimes'
            ? frame.layer === 'overview'
            : frame.layer === 'list')
    );
    if (forceMobileOpenRef.current && atRoot) {
      forceMobileOpenRef.current = false;
      if (narrow) setMobileState(true, true);
    }
  };
  return (
    <ctx.Provider
      value={{
        ...db,
        visit: visit.current,
        project,
        openProject,
        pulse,
        invalidate,
        chatPulse,
        unread,
        setUnread,
        theme,
        setTheme,
        width,
        setWidth,
        command: () => {
          pop('cmd');
        },
        refresh,
        refreshChats,
        seed,
        path,
        section,
        key,
        navFrame,
        nav: navApi,
        setFormDirty,
        resetSection,
        go,
        fresh,
        work,
        current,
        view,
        setView,
        tabs,
        setTabs,
        sidebar,
        side,
        dark,
        pop,
        close,
        mob: openMobile,
        mobile,
        remote: remote.status,
        remoteAccess: remote,
        federation,
        openRoleCreator: (preset?: any, copy?: any) => pop(<RoleEditor preset={preset} copy={copy} />),
        openScanSkills: (onImported?: any) => pop(<ScanSkills onImported={onImported} />),
        renderProjectNav: (projectPath: string) => <ProjectNav path={projectPath} />,
        renderTaskSpace: (projectPath: string) => <TaskSpace key={projectPath} project={projectPath} />,
        renderShareTrigger: (chat: any) => <ShareTrigger chat={chat} />,
        renderShareCard: (props: any) => <ShareCard {...props} />,
        openShareModal: (appArg: any, chat: any, turnIndex?: number) => openShare(appArg, chat, turnIndex),
        useComposerUploadsHook: useComposerUploads,
        renderComposerUploads: (props: any) => <ComposerUploads {...props} />,
        workspaceShareTools: {
          WorkspaceDirectoryUpload,
          WorkspacePreviewActions,
          WorkspaceShareModal,
          downloadWorkspaceEntry,
          hasOnlineShareTargets
        }
      }}
    >
      <div
        className={'app workspace ' + (mobile ? 'mobile ' : '') + (section === 'chats' ? '' : 'management') + (navFrame?.layer ? ' frame-' + navFrame.layer : '')}
        style={
          {
            '--read': ['760px', '924px', '100%'][width]
          } as any
        }
      >
        {mobile && <div className="scrim" onClick={() => setMobileState(false, true)} />}

        <Switcher />
        <Icon
          i={mobile ? X : Bars}
          label="导航"
          className="hamb"
          doIt={() => setMobileState(!mobileRef.current, true)}
        />
        <div className="fedStage">
          <OfflineSnapshotBanner />
          <div className="fedWorkspaceRow">
            {section === 'chats' ? <Chat /> : <Studio key={path} />}
          </div>
        </div>
        <ContextHost />
        <ConfirmHost />
        {popup === 'cmd' ? <Commands groups={groups} close={close} /> : popup}
        <TransferDock />
        {toast && <div role="status" className="toast">{toast}</div>}
      </div>
    </ctx.Provider>
  );
}

function Commands({ groups, close }) {
  const [q, query] = useState(''),
    [index, select] = useState(0);
  const results = groups.flatMap(([name, rows]) =>
    rows.filter(([label]) => matches(q, label)).map((row) => [name, ...row])
  );
  const active = Math.min(index, results.length - 1);
  const list = useRef<HTMLDivElement>(null);
  function choose(i) {
    if (!results[i]) return;
    close();
    results[i][3]();
  }
  return (
    <Modal title="命令面板" commands close={close}>
      <div className="commandSearch line">
        <Search />
        <input
          role="combobox"
          aria-expanded
          aria-controls="commandResults"
          aria-activedescendant={active >= 0 ? 'cmd-' + active : undefined}
          aria-label="搜索命令、对话"
          value={q}
          placeholder="搜索命令、对话…"
          onChange={(e) => {
            query(e.target.value);
            select(0);
            if (list.current) list.current.scrollTop = 0;
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || !results.length) return;
            if (e.key === 'Enter') {
              e.preventDefault();
              choose(active);
            }
            if (['ArrowDown', 'ArrowUp'].includes(e.key)) {
              e.preventDefault();
              const next = (active + (e.key === 'ArrowDown' ? 1 : -1) + results.length) % results.length;
              select(next);
              document.getElementById('cmd-' + next)?.scrollIntoView({ block: 'nearest' });
            }
          }}
        />
        <button onClick={close} aria-label="关闭命令面板">
          <kbd>ESC</kbd>
        </button>
      </div>
      <div ref={list} id="commandResults" className="commands scroll" role="listbox">
        {results.map(([name, label, I], i) => (
          <div key={i}>
            {name !== results[i - 1]?.[0] && <small>{name}</small>}
            <button
              id={'cmd-' + i}
              role="option"
              aria-selected={active === i}
              tabIndex={-1}
              onMouseMove={() => select(i)}
              onClick={() => choose(i)}
            >
              <I />
              <span className="grow cut">{label}</span>
              {active === i && <CornerDownLeft />}
            </button>
          </div>
        ))}
        {!results.length && <Empty>没有匹配的命令或对话</Empty>}
      </div>
    </Modal>
  );
}
