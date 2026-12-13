import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Menu, MessageSquare, Plus, SlidersHorizontal, X } from 'lucide-react';

import {
  RUNTIME_STATUS_CACHE_TTL_MS,
  chatApi,
  isCachedRuntimeStatusExpired,
  isMatchingCachedRuntimeStatus,
  listAllInputs,
  subscribeRuntimeNativeStatus
} from './shared/api/client.js';
import { ChatWorkspace } from './features/chat/ChatWorkspace.js';
import { ChatDraftHero } from './features/chat/ChatDraftHero.js';
import { CommandPalette } from './shared/ui/CommandPalette.js';
import {
  isChatUnread,
  loadChatReadState,
  markChatUnread,
  markChatVisited,
  seedReadBaseline,
  type ChatReadState
} from './features/chat/unreadState.js';
import { ObjectTabs } from './app/ObjectTabs.js';
import { Sidebar, type SidebarSection } from './app/Sidebar.js';
import { ChatLeftMiniRail, WorkbenchSidebar } from './app/WorkbenchSidebar.js';
import { PaneResizeHandle } from './app/PaneResizeHandle.js';
import { WorkbenchAppearancePopover } from './app/WorkbenchAppearancePopover.js';
import {
  CHAT_LEFT_MINI_RAIL_WIDTH,
  CHAT_RIGHT_MINI_RAIL_WIDTH,
  DEFAULT_SIDERA_LAYOUT_PREFS,
  GLOBAL_SIDEBAR_COLLAPSED_WIDTH,
  GLOBAL_SIDEBAR_EXPANDED_WIDTH,
  LEFT_SIDEBAR_WIDTH_DEFAULT,
  LEFT_SIDEBAR_WIDTH_MIN,
  RIGHT_PANEL_WIDTH_DEFAULT,
  applyWorkbenchLayoutPrefsToDocument,
  loadWorkbenchLayoutPrefs,
  normalizeWorkbenchLayoutPrefs,
  resolveEffectiveWorkbenchWidths,
  resolveWorkbenchTheme,
  saveWorkbenchLayoutPrefs,
  type WorkbenchLayoutPrefs
} from './app/workbenchLayoutPrefs.js';
import {
  activateObjectTab,
  closeObjectTab,
  emptyObjectTabs,
  hydrateObjectTabs,
  objectNeutralPath,
  objectPath,
  objectTabKey,
  openObjectTab,
  renameObjectTab,
  serializeObjectTabs,
  type ObjectKind,
  type ObjectTab,
  type ObjectTabsState
} from './app/workspaceObjectTabs.js';
import { clearObjectDrafts, hasAnyDrafts, hasObjectDrafts } from './app/objectDrafts.js';
import type {
  ChatSummary,
  ChatTopicGroupScope,
  ChatWorkspaceSummary,
  CredentialSummary,
  ResourceSummary,
  RoleSummary,
  RuntimeConfigSummary,
  RuntimeDiscoveryResult,
  RuntimeInstallation,
  RuntimeNativeStatus
} from './features/chat/types.js';
import {
  chatNeedsWorkspaceSummary,
  chatProjectPath,
  chatStatusLabel,
  deriveChatTaskTitle,
  isChatAttention,
  isChatRunning,
  isDefaultChatTitle,
  projectNameFromPath
} from './features/chat/chatOverview.js';
import {
  groupRuntimesByKind,
  runtimeDisplayName,
  setGlobalRuntimeBrands
} from './features/runtimes/runtimeCatalog.js';
import {
  mergeRecentWorkspaces,
  readRecentWorkspaces
} from './features/chat/recentWorkspaces.js';
import { pickDefaultRuntimeModel } from './features/roles/RuntimeModelSelectors.js';
import { RolesPage } from './features/roles/RolesPage.js';
import { RoleDetailPage } from './features/roles/RoleDetailPage.js';
import { NewAgentDialog, type RoleCreatedOptions } from './features/roles/NewAgentDialog.js';
import { RuntimesPage } from './features/runtimes/RuntimesPage.js';
import { RuntimeDetailPage } from './features/runtimes/RuntimeDetailPage.js';
import { RuntimeConfigsPage } from './features/runtimes/RuntimeConfigsPage.js';
import { RuntimeConfigDetailPage } from './features/runtimes/RuntimeConfigDetailPage.js';
import { ConnectionsPage } from './features/connections/ConnectionsPage.js';
import { SkillsPage } from './features/skills/SkillsPage.js';
import { SkillDetailPage } from './features/skills/SkillDetailPage.js';
import { Dialog } from './shared/ui/Dialog.js';
import { ErrorNotice } from './features/config/layout.js';
import {
  ProjectTaskSpacePage,
  notifyTaskSpaceUpdated,
  subscribeTaskSpaceNavigate
} from './features/task-space/index.js';

const TAB_STORAGE_KEY = 'sidera.workspace-tabs.v2';
const LEGACY_TAB_STORAGE_KEY = 'sidera.chat-tabs.v1';
const LAST_ACTIVE_CHAT_STORAGE_KEY = 'sidera.last-active-chat.v1';

function readLastActiveChatId(): string | null {
  try {
    return window.sessionStorage.getItem(LAST_ACTIVE_CHAT_STORAGE_KEY);
  } catch {
    return null;
  }
}

function saveLastActiveChatId(chatId: string | null): void {
  try {
    if (chatId === null) window.sessionStorage.removeItem(LAST_ACTIVE_CHAT_STORAGE_KEY);
    else window.sessionStorage.setItem(LAST_ACTIVE_CHAT_STORAGE_KEY, chatId);
  } catch {
    // Session storage can be unavailable in hardened browser profiles.
  }
}

type PrefetchTask =
  | { readonly kind: 'first-message'; readonly chatId: string; readonly revision: number }
  | { readonly kind: 'workspace'; readonly chatId: string; readonly directory: string };

function prefetchTaskKey(task: PrefetchTask): string {
  return task.kind === 'first-message'
    ? `first:${task.chatId}:${task.revision}`
    : `workspace:${task.chatId}:${task.directory}`;
}

type Route =
  | { readonly kind: 'chat-list' }
  | {
      readonly kind: 'chat-draft';
      readonly roleId?: string;
      readonly directory?: string;
      readonly topic?: string;
      readonly subtopic?: string;
    }
  | { readonly kind: 'chat'; readonly id: string }
  | { readonly kind: 'task-space'; readonly project: string }
  | { readonly kind: 'roles' }
  | { readonly kind: 'role'; readonly id: string }
  | { readonly kind: 'runtimes' }
  | { readonly kind: 'runtime'; readonly id: string }
  | { readonly kind: 'runtime-configs' }
  | { readonly kind: 'runtime-config'; readonly id: string }
  | { readonly kind: 'skills' }
  | { readonly kind: 'skill'; readonly id: string }
  | { readonly kind: 'connections' }
  | { readonly kind: 'unknown'; readonly path: string };

function decodeId(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

function readRoute(): Route {
  const pathname = window.location.pathname;
  if (pathname === '/' || pathname === '/chats' || pathname === '/chats/') {
    return { kind: 'chat-list' };
  }
  if (pathname === '/chats/new' || pathname === '/chats/new/') {
    const params = new URLSearchParams(window.location.search);
    const roleId = params.get('roleId') ?? undefined;
    const directory = params.get('directory') ?? undefined;
    const topic = params.get('topic') ?? undefined;
    const subtopic = params.get('subtopic') ?? undefined;
    return {
      kind: 'chat-draft',
      ...(roleId === undefined || roleId === '' ? {} : { roleId }),
      ...(directory === undefined || directory === '' ? {} : { directory }),
      ...(topic === undefined || topic === '' ? {} : { topic }),
      ...(subtopic === undefined || subtopic === '' ? {} : { subtopic })
    };
  }
  const chat = pathname.match(/^\/chats\/([^/]+)\/?$/);
  if (chat) {
    const id = decodeId(chat[1]);
    return id === null ? { kind: 'unknown', path: pathname } : { kind: 'chat', id };
  }
  if (pathname === '/task-space' || pathname === '/task-space/') {
    const project = new URLSearchParams(window.location.search).get('project')?.trim() ?? '';
    return project === '' ? { kind: 'chat-list' } : { kind: 'task-space', project };
  }
  if (pathname === '/roles' || pathname === '/roles/') return { kind: 'roles' };
  const role = pathname.match(/^\/roles\/([^/]+)\/?$/);
  if (role) {
    const id = decodeId(role[1]);
    return id === null ? { kind: 'unknown', path: pathname } : { kind: 'role', id };
  }
  if (pathname === '/runtimes' || pathname === '/runtimes/') return { kind: 'runtimes' };
  const runtime = pathname.match(/^\/runtimes\/([^/]+)\/?$/);
  if (runtime) {
    const id = decodeId(runtime[1]);
    return id === null ? { kind: 'unknown', path: pathname } : { kind: 'runtime', id };
  }
  if (pathname === '/runtime-configs' || pathname === '/runtime-configs/') {
    return { kind: 'runtime-configs' };
  }
  const config = pathname.match(/^\/runtime-configs\/([^/]+)\/?$/);
  if (config) {
    const id = decodeId(config[1]);
    return id === null ? { kind: 'unknown', path: pathname } : { kind: 'runtime-config', id };
  }
  if (pathname === '/skills' || pathname === '/skills/') return { kind: 'skills' };
  const skill = pathname.match(/^\/skills\/([^/]+)\/?$/);
  if (skill) {
    const id = decodeId(skill[1]);
    return id === null ? { kind: 'unknown', path: pathname } : { kind: 'skill', id };
  }
  if (pathname === '/connections' || pathname === '/connections/') return { kind: 'connections' };
  return { kind: 'unknown', path: pathname };
}

function routeObject(route: Route): { readonly kind: ObjectKind; readonly id: string } | null {
  if (route.kind === 'chat') return { kind: 'chat', id: route.id };
  if (route.kind === 'role') return { kind: 'role', id: route.id };
  if (route.kind === 'runtime') return { kind: 'runtime', id: route.id };
  if (route.kind === 'runtime-config') return { kind: 'runtime-config', id: route.id };
  if (route.kind === 'skill') return { kind: 'skill', id: route.id };
  return null;
}

function routeForObject(kind: ObjectKind, id: string): Route {
  if (kind === 'chat') return { kind: 'chat', id };
  if (kind === 'role') return { kind: 'role', id };
  if (kind === 'runtime') return { kind: 'runtime', id };
  if (kind === 'skill') return { kind: 'skill', id };
  return { kind: 'runtime-config', id };
}

function routeForNeutral(kind: ObjectKind): Route {
  if (kind === 'chat') return { kind: 'chat-list' };
  if (kind === 'role') return { kind: 'roles' };
  if (kind === 'runtime') return { kind: 'runtimes' };
  if (kind === 'skill') return { kind: 'skills' };
  return { kind: 'runtime-configs' };
}

const PLACEHOLDER_TITLES: Readonly<Record<ObjectKind, string>> = {
  chat: '聊天',
  role: '角色',
  runtime: '运行时',
  'runtime-config': '运行配置',
  skill: 'Skill'
};

function navigate(path: string): void {
  const current = `${window.location.pathname}${window.location.search}`;
  if (current !== path) {
    window.history.pushState({}, '', path);
  }
  window.dispatchEvent(new Event('sidera:navigate'));
}

export function chatPageVisibleTabs(tabs: ObjectTabsState): ObjectTabsState {
  const filtered = tabs.tabs.filter(
    (tab) => tab.kind === 'chat' || hasObjectDrafts(tab.kind, tab.id)
  );
  const activeStillVisible =
    tabs.activeKey !== null &&
    filtered.some((tab) => objectTabKey(tab.kind, tab.id) === tabs.activeKey);
  return {
    tabs: filtered,
    activeKey: activeStillVisible ? tabs.activeKey : null
  };
}

export function createCoalescedTask(task: () => Promise<void>): () => Promise<void> {
  let inFlight: Promise<void> | null = null;
  let pendingTrailing = false;
  const run = (): Promise<void> => {
    if (inFlight !== null) {
      pendingTrailing = true;
      return inFlight;
    }
    const current: Promise<void> = (async () => {
      try {
        await task();
      } finally {
        if (pendingTrailing) {
          pendingTrailing = false;
          inFlight = null;
          await run();
        }
      }
    })().finally(() => {
      if (inFlight === current) inFlight = null;
    });
    inFlight = current;
    return current;
  };
  return run;
}

function loadTabs(): ObjectTabsState {
  try {
    return hydrateObjectTabs(
      window.sessionStorage.getItem(TAB_STORAGE_KEY),
      window.sessionStorage.getItem(LEGACY_TAB_STORAGE_KEY)
    );
  } catch {
    return emptyObjectTabs();
  }
}

function saveTabs(tabs: ObjectTabsState): void {
  try {
    window.sessionStorage.setItem(TAB_STORAGE_KEY, serializeObjectTabs(tabs));
  } catch {
    // Session storage can be unavailable in hardened browser profiles.
  }
}

function matchesMediaQuery(query: string): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia(query).matches;
}

export function App() {
  const [layoutPrefs, setLayoutPrefs] = useState<WorkbenchLayoutPrefs>(() => loadWorkbenchLayoutPrefs());
  const [viewportWidth, setViewportWidth] = useState<number>(() =>
    typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 1440
  );
  const [chatRightDrawerDocked, setChatRightDrawerDocked] = useState(false);
  const [systemDark, setSystemDark] = useState<boolean>(() =>
    matchesMediaQuery('(prefers-color-scheme: dark)')
  );
  const [isNarrowViewport, setIsNarrowViewport] = useState<boolean>(() =>
    matchesMediaQuery('(max-width: 959px)')
  );
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const [appearanceOpen, setAppearanceOpen] = useState(false);

  const sidebarAppearanceBtnRef = useRef<HTMLButtonElement | null>(null);
  const utilityAppearanceBtnRef = useRef<HTMLButtonElement | null>(null);
  const mobileMenuBtnRef = useRef<HTMLButtonElement | null>(null);
  const restoreMobileMenuFocusRef = useRef(false);
  const lastSavedPrefsRef = useRef<WorkbenchLayoutPrefs>(layoutPrefs);
  const activeAppearanceAnchorRef = useRef<HTMLButtonElement | null>(null);

  const closeMobileDrawer = useCallback((restoreFocus = false) => {
    if (restoreFocus) {
      restoreMobileMenuFocusRef.current = true;
    }
    setMobileSidebarOpen(false);
  }, []);

  const updateLayoutPrefs = useCallback((patch: Partial<WorkbenchLayoutPrefs>) => {
    setLayoutPrefs((current) => normalizeWorkbenchLayoutPrefs({ ...current, ...patch }));
  }, []);

  const resetLayoutPrefs = useCallback(() => {
    setLayoutPrefs({ ...DEFAULT_SIDERA_LAYOUT_PREFS });
  }, []);

  useEffect(() => {
    if (lastSavedPrefsRef.current === layoutPrefs) return;
    lastSavedPrefsRef.current = layoutPrefs;
    saveWorkbenchLayoutPrefs(layoutPrefs);
  }, [layoutPrefs]);

  useEffect(() => {
    let active = true;
    void chatApi
      .runtimeBrands()
      .then((brands) => {
        if (active) setGlobalRuntimeBrands(brands);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const syncWidth = () => {
      if (window.innerWidth > 0) {
        setViewportWidth(window.innerWidth);
      }
    };
    syncWidth();
    window.addEventListener('resize', syncWidth);

    if (typeof window.matchMedia !== 'function') {
      return () => window.removeEventListener('resize', syncWidth);
    }
    const darkMql = window.matchMedia('(prefers-color-scheme: dark)');
    const narrowMql = window.matchMedia('(max-width: 959px)');
    const onDarkChange = (event?: MediaQueryListEvent) =>
      setSystemDark(event?.matches ?? darkMql.matches);
    const onNarrowChange = (event?: MediaQueryListEvent) => {
      const matches = event?.matches ?? narrowMql.matches;
      setIsNarrowViewport(matches);
      if (!matches) {
        restoreMobileMenuFocusRef.current = false;
        setMobileSidebarOpen(false);
      }
    };
    setSystemDark(darkMql.matches);
    setIsNarrowViewport(narrowMql.matches);
    if (typeof darkMql.addEventListener === 'function') {
      darkMql.addEventListener('change', onDarkChange);
    } else {
      darkMql.addListener?.(onDarkChange);
    }
    if (typeof narrowMql.addEventListener === 'function') {
      narrowMql.addEventListener('change', onNarrowChange);
    } else {
      narrowMql.addListener?.(onNarrowChange);
    }
    return () => {
      window.removeEventListener('resize', syncWidth);
      if (typeof darkMql.removeEventListener === 'function') {
        darkMql.removeEventListener('change', onDarkChange);
      } else {
        darkMql.removeListener?.(onDarkChange);
      }
      if (typeof narrowMql.removeEventListener === 'function') {
        narrowMql.removeEventListener('change', onNarrowChange);
      } else {
        narrowMql.removeListener?.(onNarrowChange);
      }
    };
  }, []);

  useEffect(() => {
    if (!mobileSidebarOpen && restoreMobileMenuFocusRef.current) {
      restoreMobileMenuFocusRef.current = false;
      if (isNarrowViewport) {
        mobileMenuBtnRef.current?.focus();
      }
    }
  }, [isNarrowViewport, mobileSidebarOpen]);

  const toggleAppearance = useCallback((trigger: HTMLButtonElement | null) => {
    activeAppearanceAnchorRef.current = trigger;
    setAppearanceOpen((open) => !open);
  }, []);
  const [chats, setChats] = useState<readonly ChatSummary[]>([]);
  const [roles, setRoles] = useState<readonly RoleSummary[]>([]);
  const [configs, setConfigs] = useState<readonly RuntimeConfigSummary[]>([]);
  const [runtimes, setRuntimes] = useState<readonly RuntimeInstallation[]>([]);
  const [runtimePreferences, setRuntimePreferences] = useState<Readonly<Record<string, string>>>({});
  const [runtimeStatuses, setRuntimeStatuses] = useState<Readonly<Record<string, RuntimeNativeStatus>>>({});
  const [runtimeDiscovery, setRuntimeDiscovery] = useState<RuntimeDiscoveryResult | null>(null);
  const [credentials, setCredentials] = useState<readonly CredentialSummary[]>([]);
  const [resources, setResources] = useState<readonly ResourceSummary[]>([]);
  const [resourcesError, setResourcesError] = useState<string | null>(null);

  const [tabs, setTabs] = useState<ObjectTabsState>(loadTabs);
  const [route, setRoute] = useState<Route>(readRoute);
  const lastSkillsUrlRef = useRef('/skills');
  const [presetCreateRuntimeId, setPresetCreateRuntimeId] = useState<string | null>(null);
  const [presetCreateModel, setPresetCreateModel] = useState<
    { readonly providerId: string; readonly modelId: string } | null
  >(null);
  const [newAgentOpen, setNewAgentOpen] = useState(false);
  const [archivedChats, setArchivedChats] = useState<readonly ChatSummary[]>([]);
  const [sidebarArchivedView, setSidebarArchivedView] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [draftFocusNonce, setDraftFocusNonce] = useState(0);
  const [readState, setReadState] = useState<ChatReadState>(loadChatReadState);
  const [lastActiveChatId, setLastActiveChatId] = useState<string | null>(readLastActiveChatId);
  const [closePrompt, setClosePrompt] = useState<ObjectTab | null>(null);
  const [firstMessageByChatId, setFirstMessageByChatId] = useState<
    Readonly<Record<string, string>>
  >({});
  const [emptyFirstMessageByChatId, setEmptyFirstMessageByChatId] = useState<
    Readonly<Record<string, number>>
  >({});
  const [workspaceByChatId, setWorkspaceByChatId] = useState<
    Readonly<Record<string, ChatWorkspaceSummary>>
  >({});
  const [prefetchTick, setPrefetchTick] = useState(0);
  const [recentlyCompletedIds, setRecentlyCompletedIds] = useState<ReadonlySet<string>>(
    () => new Set()
  );
  const [activityToast, setActivityToast] = useState<{
    readonly chatId: string;
    readonly title: string;
    readonly kind: 'failed' | 'paused';
  } | null>(null);
  const [draftMigrationNotice, setDraftMigrationNotice] = useState<string | null>(null);

  const [loadingChats, setLoadingChats] = useState(true);
  const [chatError, setChatError] = useState<string | null>(null);
  const [roleError, setRoleError] = useState<string | null>(null);
  const [rolesLoaded, setRolesLoaded] = useState(false);
  const [configsError, setConfigsError] = useState<string | null>(null);
  const [runtimesError, setRuntimesError] = useState<string | null>(null);
  const [syncingRuntimes, setSyncingRuntimes] = useState(false);
  const [runtimeSyncError, setRuntimeSyncError] = useState<string | null>(null);
  const [lastRuntimeSyncedAt, setLastRuntimeSyncedAt] = useState<string | null>(null);
  const [runtimeDiscoveryError, setRuntimeDiscoveryError] = useState<string | null>(null);
  const [credentialsError, setCredentialsError] = useState<string | null>(null);
  const [loadingRoles, setLoadingRoles] = useState(true);
  const [loadingConfigs, setLoadingConfigs] = useState(true);
  const [loadingRuntimes, setLoadingRuntimes] = useState(true);
  const [initialGetEmptyEligible, setInitialGetEmptyEligible] = useState(false);
  const [settingPreferredKinds, setSettingPreferredKinds] = useState<ReadonlySet<string>>(
    () => new Set()
  );
  const [loadingRuntimeDiscovery, setLoadingRuntimeDiscovery] = useState(true);
  const [loadingCredentials, setLoadingCredentials] = useState(true);
  const [loadingResources, setLoadingResources] = useState(true);
  const [roleLaunchError, setRoleLaunchError] = useState<{
    readonly roleId: string;
    readonly message: string;
  } | null>(null);
  const resourceRequest = useRef(0);
  const runtimeDiscoveryLoaded = useRef(false);
  const runtimeSyncInFlight = useRef(false);
  const autoSyncAttemptedRef = useRef(false);
  const initialRuntimeGetSettledRef = useRef(false);
  const runtimeGetReqIdRef = useRef(0);
  const runtimeSnapshotSeqRef = useRef(0);
  const prefMutationSeqRef = useRef(0);
  const lastPrefMutationSeqByKindRef = useRef(new Map<string, number>());
  const inFlightPrefPutByKindRef = useRef(new Set<string>());
  const prefetchedRuntimeSignaturesRef = useRef(new Map<string, string>());
  const lastForcedRevalidateRef = useRef(
    new Map<string, { readonly checkedAt: string; readonly atMs: number }>()
  );
  const mountedRef = useRef(true);
  const previousRunningIdsRef = useRef<ReadonlySet<string>>(new Set());
  const previousAttentionIdsRef = useRef<ReadonlySet<string>>(new Set());
  const chatActivityBaselineReadyRef = useRef(false);
  const viewedChatIdRef = useRef<string | null>(null);
  const completionChecksRef = useRef<Set<string>>(new Set());
  const unconfirmedCompletionIdsRef = useRef<Set<string>>(new Set());
  const firstMessageRequestedRef = useRef<Map<string, number>>(new Map());
  const firstMessageByChatIdRef = useRef(firstMessageByChatId);
  firstMessageByChatIdRef.current = firstMessageByChatId;
  const workspaceByChatIdRef = useRef(workspaceByChatId);
  workspaceByChatIdRef.current = workspaceByChatId;
  const prefetchQueueRef = useRef<PrefetchTask[]>([]);
  const prefetchActiveCountRef = useRef(0);
  const prefetchKeysRef = useRef<Set<string>>(new Set());
  const chatsByIdRef = useRef(new Map<string, ChatSummary>());
  chatsByIdRef.current = new Map(chats.map((chat) => [chat.chatId, chat]));
  const allChatsByIdRef = useRef(new Map<string, ChatSummary>());
  allChatsByIdRef.current = new Map(
    [...archivedChats, ...chats].map((chat) => [chat.chatId, chat])
  );
  const backgroundPollKeyRef = useRef<string | null>(null);
  const runtimesRef = useRef(runtimes);
  runtimesRef.current = runtimes;
  const runtimeStatusesRef = useRef(runtimeStatuses);
  runtimeStatusesRef.current = runtimeStatuses;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const applyRuntimeStatusUpdate = useCallback(
    (next: RuntimeNativeStatus, force = false) => {
      if (!next || typeof next.runtimeId !== 'string') return;
      const matched = runtimesRef.current.find((item) => item.runtimeId === next.runtimeId);
      if (matched !== undefined && !isMatchingCachedRuntimeStatus(next, matched)) {
        return;
      }
      setRuntimeStatuses((current) => {
        if (!force) {
          const existing = current[next.runtimeId];
          if (
            existing !== undefined &&
            existing.executablePath === next.executablePath &&
            existing.executableVersion === next.executableVersion
          ) {
            const nextMs = Date.parse(next.checkedAt);
            const existingMs = Date.parse(existing.checkedAt);
            const isOlder =
              Number.isFinite(nextMs) && Number.isFinite(existingMs)
                ? nextMs < existingMs
                : next.checkedAt < existing.checkedAt;
            if (isOlder) {
              return current;
            }
          }
        }
        return {
          ...current,
          [next.runtimeId]: next
        };
      });
    },
    []
  );

  const handleRuntimeStatusUpdated = useCallback(
    (next: RuntimeNativeStatus) => {
      applyRuntimeStatusUpdate(next, false);
    },
    [applyRuntimeStatusUpdate]
  );

  useEffect(
    () => subscribeRuntimeNativeStatus(handleRuntimeStatusUpdated),
    [handleRuntimeStatusUpdated]
  );

  const backgroundRefreshRuntimeStatus = useCallback(
    (installation: RuntimeInstallation, forceRefresh: boolean, priorCheckedAt?: string) => {
      if (installation.capabilities?.metadata?.status !== 'supported') return;
      const signature = `${installation.executablePath}\0${installation.version}`;
      prefetchedRuntimeSignaturesRef.current.set(installation.runtimeId, signature);
      if (forceRefresh && priorCheckedAt !== undefined) {
        lastForcedRevalidateRef.current.set(installation.runtimeId, {
          checkedAt: priorCheckedAt,
          atMs: Date.now()
        });
      }
      const req = forceRefresh
        ? chatApi.nativeStatus(installation.runtimeId, undefined, { refresh: true })
        : chatApi.nativeStatus(installation.runtimeId);
      void Promise.resolve(req)
        .then((result) => {
          if (!mountedRef.current || !result) return;
          applyRuntimeStatusUpdate(result, forceRefresh);
        })
        .catch(() => {
          if (prefetchedRuntimeSignaturesRef.current.get(installation.runtimeId) === signature) {
            prefetchedRuntimeSignaturesRef.current.delete(installation.runtimeId);
          }
        });
    },
    [applyRuntimeStatusUpdate]
  );

  const rememberChatActivity = useCallback((chat: ChatSummary) => {
    const running = isChatRunning(chat);
    const attention = isChatAttention(chat);
    const runningIds = new Set(previousRunningIdsRef.current);
    const attentionIds = new Set(previousAttentionIdsRef.current);
    if (running) runningIds.add(chat.chatId);
    else runningIds.delete(chat.chatId);
    if (attention) attentionIds.add(chat.chatId);
    else attentionIds.delete(chat.chatId);
    previousRunningIdsRef.current = runningIds;
    previousAttentionIdsRef.current = attentionIds;
  }, []);

  const confirmBackgroundCompletion = useCallback(async (chatId: string) => {
    if (completionChecksRef.current.has(chatId)) return;
    completionChecksRef.current.add(chatId);
    try {
      const inputs = await listAllInputs(chatId);
      if (!mountedRef.current) return;
      const current = chatsByIdRef.current.get(chatId);
      if (
        current === undefined ||
        viewedChatIdRef.current === chatId ||
        isChatRunning(current) ||
        isChatAttention(current)
      ) {
        unconfirmedCompletionIdsRef.current.delete(chatId);
        return;
      }
      let latest: (typeof inputs)[number] | undefined;
      for (const input of inputs) {
        if (latest === undefined || input.queueOrder > latest.queueOrder) {
          latest = input;
        }
      }
      if (latest === undefined) {
        unconfirmedCompletionIdsRef.current.delete(chatId);
        return;
      }
      if (latest.kind === 'message' && latest.status === 'succeeded') {
        unconfirmedCompletionIdsRef.current.delete(chatId);
        setRecentlyCompletedIds((currentCompleted) => {
          if (currentCompleted.has(chatId)) return currentCompleted;
          const next = new Set(currentCompleted);
          next.add(chatId);
          return next;
        });
        return;
      }
      const stillInFlight =
        latest.status === 'pending' ||
        latest.status === 'preparing' ||
        latest.status === 'accepted' ||
        latest.status === 'waiting' ||
        latest.status === 'running';
      if (!stillInFlight) unconfirmedCompletionIdsRef.current.delete(chatId);
    } catch {
      // Keep the chat's running baseline so the next chat-list refresh retries.
    } finally {
      completionChecksRef.current.delete(chatId);
    }
  }, []);

  const applyChatList = useCallback((incoming: readonly ChatSummary[]) => {
    const sorted = [...incoming].sort((left, right) =>
      right.updatedAt.localeCompare(left.updatedAt)
    );
    chatsByIdRef.current = new Map(sorted.map((chat) => [chat.chatId, chat]));
    if (!chatActivityBaselineReadyRef.current) {
      setReadState((current) => seedReadBaseline(current, sorted));
    }
    const runningNow = new Set(
      sorted.filter((chat) => isChatRunning(chat)).map((chat) => chat.chatId)
    );
    const attentionNow = new Set(
      sorted.filter((chat) => isChatAttention(chat)).map((chat) => chat.chatId)
    );
    const visibleIds = new Set(sorted.map((chat) => chat.chatId));
    for (const pendingId of [...unconfirmedCompletionIdsRef.current]) {
      if (!visibleIds.has(pendingId)) {
        unconfirmedCompletionIdsRef.current.delete(pendingId);
      }
    }

    if (chatActivityBaselineReadyRef.current) {
      const toastCandidates: ChatSummary[] = [];
      const completedUnviewed: string[] = [];
      for (const chat of sorted) {
        const viewed = viewedChatIdRef.current === chat.chatId;
        const running = runningNow.has(chat.chatId);
        const attention = attentionNow.has(chat.chatId);
        if (viewed || running || attention) {
          unconfirmedCompletionIdsRef.current.delete(chat.chatId);
        }
        if (
          !viewed &&
          !running &&
          !attention &&
          previousRunningIdsRef.current.has(chat.chatId)
        ) {
          completedUnviewed.push(chat.chatId);
        }
        if (
          !viewed &&
          !running &&
          !attention &&
          (previousRunningIdsRef.current.has(chat.chatId) ||
            unconfirmedCompletionIdsRef.current.has(chat.chatId))
        ) {
          unconfirmedCompletionIdsRef.current.add(chat.chatId);
          void confirmBackgroundCompletion(chat.chatId);
        }
        if (
          !previousAttentionIdsRef.current.has(chat.chatId) &&
          attention
        ) {
          toastCandidates.push(chat);
        }
      }
      if (completedUnviewed.length > 0) {
        setReadState((current) => {
          let next = current;
          for (const chatId of completedUnviewed) next = markChatUnread(chatId);
          return next;
        });
      }
      const toast = toastCandidates[0];
      if (toast !== undefined) {
        setActivityToast({
          chatId: toast.chatId,
          title: toast.title.trim() || '后台对话',
          kind: toast.currentExecutionState === 'failed' || toast.currentExecutionState === 'unknown'
            ? 'failed'
            : 'paused'
        });
      }
    }

    previousRunningIdsRef.current = runningNow;
    previousAttentionIdsRef.current = attentionNow;
    chatActivityBaselineReadyRef.current = true;
    setChats(sorted);
    setTabs((current) => {
      let next = current;
      for (const tab of current.tabs) {
        if (tab.kind !== 'chat') continue;
        const matched = chatsByIdRef.current.get(tab.id);
        if (matched !== undefined && matched.title !== tab.title) {
          next = renameObjectTab(next, 'chat', tab.id, matched.title);
        }
      }
      return next;
    });
  }, [confirmBackgroundCompletion]);

  const refreshChatsTask = useCallback(async (): Promise<void> => {
    try {
      const next = await chatApi.listChats(true);
      const active = next.filter((chat) => chat.status === 'active');
      const archived = next
        .filter((chat) => chat.status === 'archived')
        .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
      applyChatList(active);
      setArchivedChats(archived);
      setChatError(null);
    } catch (error) {
      setChatError(error instanceof Error ? error.message : String(error));
    } finally {
      setLoadingChats(false);
    }
  }, [applyChatList]);
  const refreshChats = useMemo(
    () => createCoalescedTask(refreshChatsTask),
    [refreshChatsTask]
  );

  const refreshRoles = useCallback(async () => {
    setLoadingRoles(true);
    try {
      const next = await chatApi.listRoles(true);
      setRoles(next);
      setRoleError(null);
    } catch (error) {
      setRoleError(error instanceof Error ? error.message : String(error));
    } finally {
      setLoadingRoles(false);
      setRolesLoaded(true);
    }
  }, []);

  const refreshConfigs = useCallback(async () => {
    setLoadingConfigs(true);
    try {
      const next = await chatApi.listRuntimeConfigs(true);
      setConfigs(next);
      setConfigsError(null);
    } catch (error) {
      setConfigsError(error instanceof Error ? error.message : String(error));
    } finally {
      setLoadingConfigs(false);
    }
  }, []);

  const mergeRuntimePreferences = useCallback(
    (incoming: Readonly<Record<string, string>>, requestStartSeq: number) => {
      setRuntimePreferences((current) => {
        const merged: Record<string, string> = { ...incoming };
        const inFlight = inFlightPrefPutByKindRef.current;
        const lastByKind = lastPrefMutationSeqByKindRef.current;
        const trackedKinds = new Set([...inFlight, ...lastByKind.keys()]);
        for (const kind of trackedKinds) {
          const mutatedAfterStart = (lastByKind.get(kind) ?? 0) > requestStartSeq;
          if (inFlight.has(kind) || mutatedAfterStart) {
            if (current[kind] !== undefined) merged[kind] = current[kind]!;
            else delete merged[kind];
          }
        }
        return merged;
      });
    },
    []
  );

  const refreshRuntimes = useCallback(async () => {
    const getReqId = ++runtimeGetReqIdRef.current;
    const snapSeq = ++runtimeSnapshotSeqRef.current;
    const prefStartSeq = prefMutationSeqRef.current;
    setLoadingRuntimes(true);
    try {
      const next = await chatApi.listRuntimesWithPreferences();
      if (snapSeq < runtimeSnapshotSeqRef.current) return;
      setRuntimes(next.installations);
      mergeRuntimePreferences(next.preferences, prefStartSeq);
      setRuntimesError(null);
      if (!initialRuntimeGetSettledRef.current) {
        initialRuntimeGetSettledRef.current = true;
        setInitialGetEmptyEligible(
          next.installations.length === 0 && !autoSyncAttemptedRef.current
        );
      } else if (next.installations.length > 0) {
        setInitialGetEmptyEligible(false);
      }
    } catch (error) {
      if (snapSeq < runtimeSnapshotSeqRef.current) return;
      if (!initialRuntimeGetSettledRef.current) {
        initialRuntimeGetSettledRef.current = true;
        setInitialGetEmptyEligible(false);
      }
      setRuntimesError(error instanceof Error ? error.message : String(error));
    } finally {
      if (getReqId === runtimeGetReqIdRef.current) setLoadingRuntimes(false);
    }
  }, [mergeRuntimePreferences]);

  const syncRuntimes = useCallback(async () => {
    if (runtimeSyncInFlight.current) return;
    runtimeSyncInFlight.current = true;
    autoSyncAttemptedRef.current = true;
    setInitialGetEmptyEligible(false);
    const snapSeq = ++runtimeSnapshotSeqRef.current;
    const prefStartSeq = prefMutationSeqRef.current;
    setSyncingRuntimes(true);
    setRuntimeSyncError(null);
    try {
      const result = await chatApi.syncRuntimes();
      if (snapSeq >= runtimeSnapshotSeqRef.current) {
        setRuntimes(result.installations);
        mergeRuntimePreferences(result.preferences, prefStartSeq);
        setLastRuntimeSyncedAt(result.syncedAt);
        setRuntimesError(null);
        setLoadingRuntimes(false);
        prefetchedRuntimeSignaturesRef.current.clear();
        const syncedGroups = groupRuntimesByKind(result.installations, result.preferences);
        for (const group of syncedGroups) {
          backgroundRefreshRuntimeStatus(group.preferred, true);
        }
      }
    } catch (error) {
      setRuntimeSyncError(error instanceof Error ? error.message : String(error));
    } finally {
      runtimeSyncInFlight.current = false;
      setSyncingRuntimes(false);
    }
  }, [mergeRuntimePreferences]);

  const handleSetPreferredRuntime = useCallback(async (kind: string, runtimeId: string) => {
    if (inFlightPrefPutByKindRef.current.has(kind)) return;
    inFlightPrefPutByKindRef.current.add(kind);
    const startSeq = ++prefMutationSeqRef.current;
    lastPrefMutationSeqByKindRef.current.set(kind, startSeq);
    setSettingPreferredKinds(new Set(inFlightPrefPutByKindRef.current));
    try {
      const updated = await chatApi.setPreferredRuntime(kind, runtimeId);
      const commitSeq = ++prefMutationSeqRef.current;
      lastPrefMutationSeqByKindRef.current.set(updated.kind, commitSeq);
      setRuntimePreferences((current) => ({ ...current, [updated.kind]: updated.runtimeId }));
    } finally {
      inFlightPrefPutByKindRef.current.delete(kind);
      setSettingPreferredKinds(new Set(inFlightPrefPutByKindRef.current));
    }
  }, []);

  const refreshRuntimeDiscovery = useCallback(async () => {
    setLoadingRuntimeDiscovery(true);
    try {
      const next = await chatApi.discoverRuntimes();
      setRuntimeDiscovery(next);
      setRuntimeDiscoveryError(null);
    } catch (error) {
      setRuntimeDiscoveryError(error instanceof Error ? error.message : String(error));
    } finally {
      setLoadingRuntimeDiscovery(false);
    }
  }, []);

  const refreshCredentials = useCallback(async () => {
    setLoadingCredentials(true);
    try {
      const next = await chatApi.listCredentials(true);
      setCredentials(next);
      setCredentialsError(null);
    } catch (error) {
      setCredentialsError(error instanceof Error ? error.message : String(error));
    } finally {
      setLoadingCredentials(false);
    }
  }, []);

  const refreshResources = useCallback(async () => {
    const requestId = ++resourceRequest.current;
    setLoadingResources(true);
    try {
      const next = await chatApi.listResources(true);
      if (requestId !== resourceRequest.current) return;
      setResources(next);
      setResourcesError(null);
    } catch (error) {
      if (requestId !== resourceRequest.current) return;
      setResources([]);
      setResourcesError(error instanceof Error ? error.message : String(error));
    } finally {
      if (requestId === resourceRequest.current) setLoadingResources(false);
    }
  }, []);

  useEffect(() => {
    void refreshChats();
    void refreshRoles();
    void refreshConfigs();
    void refreshRuntimes();
    void refreshCredentials();
    void refreshResources();
  }, [refreshChats, refreshConfigs, refreshCredentials, refreshResources, refreshRoles, refreshRuntimes]);

  useEffect(() => {
    viewedChatIdRef.current = route.kind === 'chat' ? route.id : null;
    if (route.kind !== 'chat') return;
    unconfirmedCompletionIdsRef.current.delete(route.id);
    setLastActiveChatId(route.id);
    setRecentlyCompletedIds((current) => {
      if (!current.has(route.id)) return current;
      const next = new Set(current);
      next.delete(route.id);
      return next;
    });
    setActivityToast((current) => (current?.chatId === route.id ? null : current));
  }, [route]);

  useEffect(() => {
    saveLastActiveChatId(lastActiveChatId);
  }, [lastActiveChatId]);

  useEffect(() => {
    if (!activityToast) return;
    const timer = window.setTimeout(() => setActivityToast(null), 10_000);
    return () => window.clearTimeout(timer);
  }, [activityToast]);

  const hasBackgroundRunningChat = useMemo(() => {
    const viewed = route.kind === 'chat' ? route.id : null;
    return chats.some((chat) => chat.chatId !== viewed && isChatRunning(chat));
  }, [chats, route]);

  useEffect(() => {
    const isChatRoute =
      route.kind === 'chat' ||
      route.kind === 'chat-list' ||
      route.kind === 'chat-draft' ||
      route.kind === 'task-space';
    const period = hasBackgroundRunningChat
      ? 1_000
      : isChatRoute && chats.length > 0
        ? 3_000
        : null;
    if (period === null && isChatRoute && chats.length === 0) return;
    if (period === null && tabs.tabs.length === 0) return;
    const tick = async () => {
      if (document.visibilityState !== 'visible') return;
      await refreshChats();
    };
    const timer =
      period === null ? null : window.setInterval(() => void tick(), period);
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') void tick();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    // Chat routes already performed the initial refresh on mount; non-chat
    // routes keep one immediate background tick per route/tab shape.
    const pollKey = `${JSON.stringify(route)}:${tabs.tabs.length}`;
    if (!isChatRoute && backgroundPollKeyRef.current !== pollKey) {
      backgroundPollKeyRef.current = pollKey;
      void tick();
    }
    return () => {
      if (timer !== null) window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [chats.length, hasBackgroundRunningChat, refreshChats, route, tabs.tabs.length]);

  const pumpPrefetchQueue = useCallback(() => {
    while (
      prefetchActiveCountRef.current < 4 &&
      prefetchQueueRef.current.length > 0
    ) {
      const task = prefetchQueueRef.current.shift();
      if (task === undefined) break;
      const key = prefetchTaskKey(task);
      if (task.kind === 'first-message') {
        const current = chatsByIdRef.current.get(task.chatId);
        if (
          current === undefined ||
          current.status !== 'active' ||
          current.revision !== task.revision ||
          firstMessageByChatIdRef.current[task.chatId] !== undefined ||
          firstMessageRequestedRef.current.get(task.chatId) === current.revision
        ) {
          prefetchKeysRef.current.delete(key);
          continue;
        }
      } else {
        const current = allChatsByIdRef.current.get(task.chatId);
        if (
          current === undefined ||
          current.directory !== task.directory ||
          workspaceByChatIdRef.current[task.chatId]?.workspaceDirectory ===
            task.directory
        ) {
          prefetchKeysRef.current.delete(key);
          continue;
        }
      }

      prefetchActiveCountRef.current += 1;
      let failed = false;
      const run =
        task.kind === 'first-message'
          ? chatApi
              .listInputs(task.chatId, 0, 20)
              .then((inputs) => {
                if (!mountedRef.current) return;
                const first = inputs.find(
                  (input) => input.kind === 'message' && input.text.trim() !== ''
                );
                const current = chatsByIdRef.current.get(task.chatId);
                if (first !== undefined) {
                  setFirstMessageByChatId((existing) =>
                    existing[task.chatId] === undefined
                      ? { ...existing, [task.chatId]: first.text }
                      : existing
                  );
                  setEmptyFirstMessageByChatId((existing) => {
                    if (existing[task.chatId] === undefined) return existing;
                    const next = { ...existing };
                    delete next[task.chatId];
                    return next;
                  });
                  firstMessageRequestedRef.current.set(
                    task.chatId,
                    current?.revision ?? task.revision
                  );
                } else if (current?.revision === task.revision) {
                  firstMessageRequestedRef.current.set(task.chatId, task.revision);
                  setEmptyFirstMessageByChatId((existing) =>
                    existing[task.chatId] === task.revision
                      ? existing
                      : { ...existing, [task.chatId]: task.revision }
                  );
                }
              })
              .catch(() => {
                failed = true;
              })
          : chatApi
              .getChatWorkspace(task.chatId)
              .then((result) => {
                if (!mountedRef.current || result === undefined || result === null) {
                  return;
                }
                const current = allChatsByIdRef.current.get(task.chatId);
                if (
                  current === undefined ||
                  current.directory !== task.directory ||
                  result.chatId !== task.chatId ||
                  result.workspaceDirectory !== task.directory
                ) {
                  return;
                }
                setWorkspaceByChatId((currentSummaries) => ({
                  ...currentSummaries,
                  [task.chatId]: result
                }));
              })
              .catch(() => {
                failed = true;
              });

      void run.finally(() => {
        prefetchActiveCountRef.current -= 1;
        prefetchKeysRef.current.delete(key);
        if (mountedRef.current) {
          if (!failed) setPrefetchTick((tick) => tick + 1);
          pumpPrefetchQueue();
        }
      });
    }
  }, []);

  const enqueuePrefetchTask = useCallback(
    (task: PrefetchTask) => {
      const key = prefetchTaskKey(task);
      if (prefetchKeysRef.current.has(key)) return;
      prefetchKeysRef.current.add(key);
      prefetchQueueRef.current.push(task);
      pumpPrefetchQueue();
    },
    [pumpPrefetchQueue]
  );

  useEffect(() => {
    setWorkspaceByChatId((current) => {
      let changed = false;
      const next = { ...current };
      for (const [chatId, summary] of Object.entries(current)) {
        const chat = allChatsByIdRef.current.get(chatId);
        if (
          chat === undefined ||
          chat.directory === undefined ||
          chat.directory !== summary.workspaceDirectory
        ) {
          delete next[chatId];
          changed = true;
        }
      }
      return changed ? next : current;
    });
  }, [archivedChats, chats]);

  useEffect(() => {
    if (!sidebarArchivedView) return;
    for (const chat of archivedChats) {
      if (chat.directory === undefined) continue;
      if (workspaceByChatId[chat.chatId]?.workspaceDirectory === chat.directory) {
        continue;
      }
      enqueuePrefetchTask({
        kind: 'workspace',
        chatId: chat.chatId,
        directory: chat.directory
      });
    }
  }, [archivedChats, enqueuePrefetchTask, sidebarArchivedView, workspaceByChatId]);

  useEffect(() => {
    const workspaceEligible =
      route.kind === 'chat' ||
      route.kind === 'chat-list' ||
      route.kind === 'chat-draft' ||
      route.kind === 'task-space';
    const rolesReady = !(loadingRoles && roles.length === 0);
    for (const chat of chats) {
      if (chat.status !== 'active') continue;
      if (
        workspaceEligible &&
        chatNeedsWorkspaceSummary(chat, workspaceByChatId[chat.chatId])
      ) {
        const directory = chat.directory;
        if (directory !== undefined) {
          enqueuePrefetchTask({
            kind: 'workspace',
            chatId: chat.chatId,
            directory
          });
        }
      }
      if (!rolesReady) continue;
      if (firstMessageByChatId[chat.chatId] !== undefined) continue;
      if (emptyFirstMessageByChatId[chat.chatId] === chat.revision) continue;
      if (firstMessageRequestedRef.current.get(chat.chatId) === chat.revision) {
        continue;
      }
      const roleName = roles.find((role) => role.roleId === chat.roleId)?.name;
      if (!isDefaultChatTitle(chat, roleName)) {
        firstMessageRequestedRef.current.set(chat.chatId, chat.revision);
        continue;
      }
      enqueuePrefetchTask({
        kind: 'first-message',
        chatId: chat.chatId,
        revision: chat.revision
      });
    }
  }, [
    chats,
    enqueuePrefetchTask,
    emptyFirstMessageByChatId,
    firstMessageByChatId,
    loadingRoles,
    prefetchTick,
    roles,
    route.kind,
    workspaceByChatId
  ]);

  // Silent non-blocking prefetch & stale-while-revalidate of preferred supported runtimes.
  useEffect(() => {
    if (runtimes.length === 0) {
      prefetchedRuntimeSignaturesRef.current.clear();
      lastForcedRevalidateRef.current.clear();
      setRuntimeStatuses((current) => (Object.keys(current).length === 0 ? current : {}));
      return;
    }
    const activeById = new Map(runtimes.map((item) => [item.runtimeId, item]));
    setRuntimeStatuses((current) => {
      let changed = false;
      const next: Record<string, RuntimeNativeStatus> = {};
      for (const [id, cached] of Object.entries(current)) {
        const matched = activeById.get(id);
        if (isMatchingCachedRuntimeStatus(cached, matched)) {
          next[id] = cached;
        } else {
          changed = true;
        }
      }
      return changed ? next : current;
    });

    const nowMs = Date.now();
    let earliestRemainingMs: number | undefined;
    const groups = groupRuntimesByKind(runtimes, runtimePreferences);
    for (const group of groups) {
      const preferred = group.preferred;
      if (preferred.capabilities?.metadata?.status !== 'supported') continue;
      const signature = `${preferred.executablePath}\0${preferred.version}`;
      const existingStatus = runtimeStatusesRef.current[preferred.runtimeId];
      const hasMatchingCache = isMatchingCachedRuntimeStatus(existingStatus, preferred);

      if (!hasMatchingCache) {
        if (prefetchedRuntimeSignaturesRef.current.get(preferred.runtimeId) !== signature) {
          backgroundRefreshRuntimeStatus(preferred, false);
        }
        continue;
      }

      const expired = isCachedRuntimeStatusExpired(existingStatus, nowMs);
      const lastForced = lastForcedRevalidateRef.current.get(preferred.runtimeId);
      const suppressedSameCheckedAt =
        lastForced !== undefined &&
        lastForced.checkedAt === existingStatus.checkedAt &&
        nowMs - lastForced.atMs < RUNTIME_STATUS_CACHE_TTL_MS;
      if (expired && !suppressedSameCheckedAt) {
        backgroundRefreshRuntimeStatus(preferred, true, existingStatus.checkedAt);
      } else if (!expired) {
        const checkedMs = Date.parse(existingStatus.checkedAt);
        if (Number.isFinite(checkedMs)) {
          const remaining = Math.max(0, checkedMs + RUNTIME_STATUS_CACHE_TTL_MS - nowMs);
          if (earliestRemainingMs === undefined || remaining < earliestRemainingMs) {
            earliestRemainingMs = remaining;
          }
        }
      }
    }

    if (earliestRemainingMs === undefined) return;
    const timer = window.setTimeout(() => {
      if (!mountedRef.current) return;
      const tickNow = Date.now();
      for (const group of groupRuntimesByKind(runtimesRef.current, runtimePreferences)) {
        const preferred = group.preferred;
        const cached = runtimeStatusesRef.current[preferred.runtimeId];
        if (!isMatchingCachedRuntimeStatus(cached, preferred)) continue;
        const lastForced = lastForcedRevalidateRef.current.get(preferred.runtimeId);
        const suppressed =
          lastForced !== undefined &&
          lastForced.checkedAt === cached.checkedAt &&
          tickNow - lastForced.atMs < RUNTIME_STATUS_CACHE_TTL_MS;
        if (isCachedRuntimeStatusExpired(cached, tickNow) && !suppressed) {
          backgroundRefreshRuntimeStatus(preferred, true, cached.checkedAt);
        }
      }
    }, Math.max(50, earliestRemainingMs));
    return () => {
      window.clearTimeout(timer);
    };
  }, [
    backgroundRefreshRuntimeStatus,
    route.kind,
    runtimePreferences,
    runtimeStatuses,
    runtimes
  ]);

  useEffect(() => {
    if (route.kind !== 'roles' || runtimeDiscoveryLoaded.current) return;
    runtimeDiscoveryLoaded.current = true;
    void refreshRuntimeDiscovery();
  }, [refreshRuntimeDiscovery, route.kind]);

  // App-owned one-shot cold-start auto-sync strictly when the FIRST GET /api/runtimes succeeded with [].
  useEffect(() => {
    if (
      route.kind !== 'runtimes' ||
      !initialGetEmptyEligible ||
      loadingRuntimes ||
      syncingRuntimes ||
      runtimesError !== null ||
      runtimes.length > 0 ||
      autoSyncAttemptedRef.current
    ) {
      return;
    }
    void syncRuntimes();
  }, [
    initialGetEmptyEligible,
    loadingRuntimes,
    route.kind,
    runtimes.length,
    runtimesError,
    syncRuntimes,
    syncingRuntimes
  ]);

  useEffect(() => {
    saveTabs(tabs);
  }, [tabs]);

  useEffect(() => {
    const onPopState = () => {
      setRoute(readRoute());
      setClosePrompt(null);
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  useEffect(() => {
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (!hasAnyDrafts()) return;
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, []);

  useEffect(() => {
    const object = routeObject(route);
    if (object === null) {
      setTabs((current) => (current.activeKey === null ? current : { ...current, activeKey: null }));
      return;
    }
    const key = objectTabKey(object.kind, object.id);
    const known = chats.find((chat) => object.kind === 'chat' && chat.chatId === object.id);
    setTabs((current) => {
      const existing = current.tabs.find((tab) => objectTabKey(tab.kind, tab.id) === key);
      if (existing) return activateObjectTab(current, key);
      return openObjectTab(current, {
        kind: object.kind,
        id: object.id,
        title: known?.title ?? PLACEHOLDER_TITLES[object.kind]
      });
    });
  }, [chats, route]);

  useEffect(() => {
    if (route.kind !== 'chat') return;
    const chat = chats.find((item) => item.chatId === route.id);
    if (!chat) return;
    setTabs((current) => renameObjectTab(current, 'chat', chat.chatId, chat.title));
  }, [chats, route]);

  useEffect(() => {
    if (loadingChats) return;
    setTabs((current) => {
      const known = new Set(chats.map((chat) => chat.chatId));
      const nextTabs = current.tabs.filter(
        (tab) => tab.kind !== 'chat' || known.has(tab.id)
      );
      if (nextTabs.length === current.tabs.length) return current;
      const activeKey =
        current.activeKey !== null &&
        nextTabs.some((tab) => objectTabKey(tab.kind, tab.id) === current.activeKey)
          ? current.activeKey
          : null;
      return { tabs: nextTabs, activeKey };
    });
  }, [chats, loadingChats]);

  const activeChat = useMemo(
    () => (route.kind === 'chat' ? chats.find((chat) => chat.chatId === route.id) : undefined),
    [chats, route]
  );
  const activeRole = activeChat
    ? roles.find((role) => role.roleId === activeChat.roleId)
    : undefined;
  const activeKey = (() => {
    const object = routeObject(route);
    return object === null ? null : objectTabKey(object.kind, object.id);
  })();
  const newChatOpen = route.kind === 'chat-draft';
  const viewedChatId = route.kind === 'chat' ? route.id : null;
  const unreadChatIds = useMemo(() => {
    const ids = new Set<string>();
    for (const chat of chats) {
      if (isChatUnread(chat, readState, viewedChatId)) ids.add(chat.chatId);
    }
    return ids;
  }, [chats, readState, viewedChatId]);

  useEffect(() => {
    if (route.kind !== 'chat' || activeChat === undefined) return;
    const current = loadChatReadState();
    const visitedAt = current.lastVisitedAt[activeChat.chatId];
    const hasManualUnread = current.manualUnread[activeChat.chatId] === true;
    if (!hasManualUnread && visitedAt !== undefined && visitedAt >= activeChat.updatedAt) {
      return;
    }
    const now = new Date().toISOString();
    const at = [visitedAt ?? '', activeChat.updatedAt, now].reduce(
      (latest, value) => (value > latest ? value : latest),
      ''
    );
    setReadState(markChatVisited(activeChat.chatId, at));
  }, [
    activeChat?.chatId,
    activeChat?.updatedAt,
    readState.manualUnread[activeChat?.chatId ?? ''],
    route.kind
  ]);

  const go = useCallback((path: string, next: Route) => {
    navigate(path);
    setRoute(next);
    setClosePrompt(null);
    setMobileSidebarOpen(false);
  }, []);

  const handleOpenChats = useCallback(() => {
    const openChatTab =
      lastActiveChatId === null
        ? undefined
        : tabs.tabs.find(
            (tab) => tab.kind === 'chat' && tab.id === lastActiveChatId
          );
    const remembered =
      openChatTab === undefined
        ? undefined
        : chats.find(
            (chat) => chat.chatId === lastActiveChatId && chat.status === 'active'
          );
    if (remembered !== undefined) {
      setTabs((current) =>
        openObjectTab(current, {
          kind: 'chat',
          id: remembered.chatId,
          title: remembered.title
        })
      );
      go(`/chats/${encodeURIComponent(remembered.chatId)}`, {
        kind: 'chat',
        id: remembered.chatId
      });
      return;
    }
    go('/chats', { kind: 'chat-list' });
  }, [chats, go, lastActiveChatId, tabs.tabs]);
  const handleOpenRoles = useCallback(() => go('/roles', { kind: 'roles' }), [go]);
  const handleOpenRuntimes = useCallback(() => go('/runtimes', { kind: 'runtimes' }), [go]);
  const handleOpenRuntimeConfigs = useCallback(
    () => go('/runtime-configs', { kind: 'runtime-configs' }),
    [go]
  );
  const handleOpenSkills = useCallback(() => go('/skills', { kind: 'skills' }), [go]);
  const handleOpenConnections = useCallback(() => go('/connections', { kind: 'connections' }), [go]);
  const handleOpenMemoryConnections = useCallback(
    () => go('/connections?view=memory', { kind: 'connections' }),
    [go]
  );

  const openObject = useCallback(
    (kind: ObjectKind, id: string, title?: string, search?: string) => {
      setTabs((current) => {
        if (title === undefined) {
          const key = objectTabKey(kind, id);
          if (current.tabs.some((tab) => objectTabKey(tab.kind, tab.id) === key)) {
            return activateObjectTab(current, key);
          }
          return openObjectTab(current, { kind, id, title: PLACEHOLDER_TITLES[kind] });
        }
        return openObjectTab(current, { kind, id, title });
      });
      const basePath = objectPath(kind, id);
      go(search ? `${basePath}${search}` : basePath, routeForObject(kind, id));
    },
    [go]
  );

  const handleOpenRoleSettings = useCallback(
    (roleId: string) => {
      const target = roles.find((item) => item.roleId === roleId);
      openObject('role', roleId, target?.name || undefined, '?view=settings');
    },
    [openObject, roles]
  );

  const handleSelectChat = useCallback(
    (chat: ChatSummary) => {
      openObject('chat', chat.chatId, chat.title);
    },
    [openObject]
  );

  const handleOpenChat = useCallback(
    (chatId: string) => {
      const chat = chats.find((item) => item.chatId === chatId);
      if (chat) openObject('chat', chat.chatId, chat.title);
      else {
        void refreshChats();
        go(`/chats/${encodeURIComponent(chatId)}`, { kind: 'chat', id: chatId });
      }
    },
    [chats, go, openObject, refreshChats]
  );
  const handleOpenTaskSpace = useCallback(
    (project: string) => {
      go(`/task-space?project=${encodeURIComponent(project)}`, {
        kind: 'task-space',
        project
      });
      setTabs((current) => ({ ...current, activeKey: null }));
    },
    [go]
  );
  useEffect(
    () =>
      subscribeTaskSpaceNavigate((target) => {
        if (target.kind === 'board') handleOpenTaskSpace(target.project);
        else handleOpenChat(target.chatId);
      }),
    [handleOpenChat, handleOpenTaskSpace]
  );
  const handleOpenChatRef = useRef(handleOpenChat);
  handleOpenChatRef.current = handleOpenChat;

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.EventSource !== 'function') {
      return;
    }
    const source = new window.EventSource('/api/ui-events');
    const parsePayload = (raw: string): Record<string, unknown> | undefined => {
      try {
        const parsed = JSON.parse(raw) as unknown;
        return typeof parsed === 'object' && parsed !== null
          ? (parsed as Record<string, unknown>)
          : undefined;
      } catch {
        return undefined;
      }
    };
    const onChatsChanged = () => {
      void refreshChats();
      notifyTaskSpaceUpdated({ reason: 'chats.changed' });
    };
    const onTaskSpaceUpdated = (event: MessageEvent<string>) => {
      const payload = parsePayload(event.data);
      notifyTaskSpaceUpdated({
        reason: 'task_space.updated',
        ...(typeof payload?.projectKey === 'string' ? { projectKey: payload.projectKey } : {}),
        ...(typeof payload?.taskId === 'string' ? { taskId: payload.taskId } : {})
      });
    };
    const onCatalogChanged = (event: MessageEvent<string>) => {
      const payload = parsePayload(event.data);
      const resource = payload?.resource;
      if (resource === 'roles') {
        void refreshRoles();
      } else if (resource === 'runtime-configs') {
        void refreshConfigs();
      } else if (resource === 'resources') {
        void refreshResources();
      } else {
        void refreshRoles();
        void refreshConfigs();
        void refreshResources();
      }
    };
    const onChatUnread = (event: MessageEvent<string>) => {
      const payload = parsePayload(event.data);
      if (typeof payload?.chatId === 'string' && payload.chatId !== '') {
        setReadState(markChatUnread(payload.chatId));
      }
    };
    const onUiOpenChat = (event: MessageEvent<string>) => {
      const payload = parsePayload(event.data);
      if (
        payload?.focus === true &&
        typeof payload.chatId === 'string' &&
        payload.chatId !== ''
      ) {
        handleOpenChatRef.current(payload.chatId);
      }
    };

    source.addEventListener?.('chats.changed', onChatsChanged as EventListener);
    source.addEventListener?.('task_space.updated', onTaskSpaceUpdated as EventListener);
    source.addEventListener?.('catalog.changed', onCatalogChanged as EventListener);
    source.addEventListener?.('chat.unread', onChatUnread as EventListener);
    source.addEventListener?.('ui.open_chat', onUiOpenChat as EventListener);

    return () => {
      source.removeEventListener?.('chats.changed', onChatsChanged as EventListener);
      source.removeEventListener?.('task_space.updated', onTaskSpaceUpdated as EventListener);
      source.removeEventListener?.('catalog.changed', onCatalogChanged as EventListener);
      source.removeEventListener?.('chat.unread', onChatUnread as EventListener);
      source.removeEventListener?.('ui.open_chat', onUiOpenChat as EventListener);
      source.close?.();
    };
  }, [refreshChats, refreshConfigs, refreshResources, refreshRoles]);

  const handleNewChat = useCallback(() => {
    setDraftFocusNonce((current) => current + 1);
    go('/chats/new', { kind: 'chat-draft' });
    setTabs((current) => ({ ...current, activeKey: null }));
  }, [go]);

  const handleNewChatInTopic = useCallback(
    (options: {
      readonly directory?: string;
      readonly roleId?: string;
      readonly topic?: string;
      readonly subtopic?: string;
    }) => {
      setDraftFocusNonce((current) => current + 1);
      const query = new URLSearchParams();
      if (options.roleId !== undefined && options.roleId !== '') query.set('roleId', options.roleId);
      if (options.directory !== undefined && options.directory !== '') {
        query.set('directory', options.directory);
      }
      if (options.topic !== undefined && options.topic.trim() !== '') {
        query.set('topic', options.topic.trim());
      }
      if (options.subtopic !== undefined && options.subtopic.trim() !== '') {
        query.set('subtopic', options.subtopic.trim());
      }
      const qs = query.toString();
      go(qs === '' ? '/chats/new' : `/chats/new?${qs}`, {
        kind: 'chat-draft',
        ...(options.directory === undefined || options.directory === ''
          ? {}
          : { directory: options.directory }),
        ...(options.roleId === undefined || options.roleId === '' ? {} : { roleId: options.roleId }),
        ...(options.topic === undefined || options.topic.trim() === ''
          ? {}
          : { topic: options.topic.trim() }),
        ...(options.subtopic === undefined || options.subtopic.trim() === ''
          ? {}
          : { subtopic: options.subtopic.trim() })
      });
      setTabs((current) => ({ ...current, activeKey: null }));
    },
    [go]
  );

  const handleNewChatInProject = useCallback(
    (
      directory: string,
      roleId?: string,
      options?: { readonly topic?: string; readonly subtopic?: string }
    ) => {
      handleNewChatInTopic({
        directory,
        ...(roleId === undefined ? {} : { roleId }),
        ...(options?.topic === undefined ? {} : { topic: options.topic }),
        ...(options?.subtopic === undefined ? {} : { subtopic: options.subtopic })
      });
    },
    [handleNewChatInTopic]
  );

  const handleOpenRoleNewChat = useCallback(
    (roleId: string) => {
      setDraftFocusNonce((current) => current + 1);
      go(`/chats/new?roleId=${encodeURIComponent(roleId)}`, {
        kind: 'chat-draft',
        roleId
      });
      setTabs((current) => ({ ...current, activeKey: null }));
    },
    [go]
  );

  const commitCreatedChat = useCallback(
    (chat: ChatSummary, notice?: string) => {
      setChats((current) => [
        chat,
        ...current.filter((item) => item.chatId !== chat.chatId)
      ]);
      setArchivedChats((current) => current.filter((item) => item.chatId !== chat.chatId));
      setRoleLaunchError(null);
      setDraftMigrationNotice(notice ?? null);
      setTabs((current) =>
        openObjectTab(current, { kind: 'chat', id: chat.chatId, title: chat.title })
      );
      go(`/chats/${encodeURIComponent(chat.chatId)}`, { kind: 'chat', id: chat.chatId });
    },
    [go]
  );

  const handleChatWithRole = handleOpenRoleNewChat;

  const handleQuickStartWithRuntime = useCallback(
    async (runtime: RuntimeInstallation) => {
      const displayName = runtimeDisplayName(runtime.kind, runtime.brand);
      const cachedStatus = runtimeStatuses[runtime.runtimeId];
      const status =
        cachedStatus !== undefined && cachedStatus.models.length > 0
          ? cachedStatus
          : await chatApi.nativeStatus(runtime.runtimeId, undefined, {
              refresh: true
            });
      if (cachedStatus !== status) {
        setRuntimeStatuses((current) => ({
          ...current,
          [runtime.runtimeId]: status
        }));
      }
      const model = pickDefaultRuntimeModel(status.models).model;
      const modelSelection =
        model === undefined
          ? undefined
          : { providerId: model.providerId, modelId: model.modelId };
      if (modelSelection === undefined) {
        // Never persist an unusable config/role: let the user finish login or
        // model selection in the prefilled create-agent dialog instead.
        setPresetCreateModel(null);
        setPresetCreateRuntimeId(runtime.runtimeId);
        return;
      }
      const config = await chatApi.createRuntimeConfig({
        name: `${displayName} 默认配置`,
        description: `使用本机 ${displayName} 的默认配置`,
        runtimeId: runtime.runtimeId,
        authSource: 'native_current',
        credentialIds: [],
        ...(modelSelection === undefined ? {} : { model: modelSelection })
      });
      const role = await chatApi.createRole({
        name: `${displayName} 助手`,
        description: `使用本机 ${displayName} 的个人助手`,
        runtimeConfigId: config.runtimeConfigId,
        ...(modelSelection === undefined ? {} : { model: modelSelection })
      });
      setConfigs((current) => [config, ...current.filter((item) => item.runtimeConfigId !== config.runtimeConfigId)]);
      setRoles((current) => [role, ...current.filter((item) => item.roleId !== role.roleId)]);
      void refreshConfigs();
      void refreshRoles();
      go(`/chats/new?roleId=${encodeURIComponent(role.roleId)}`, {
        kind: 'chat-draft',
        roleId: role.roleId
      });
    },
    [go, refreshConfigs, refreshRoles, runtimeStatuses]
  );

  const handleRoleCreated = useCallback(
    async (role: RoleSummary, options?: RoleCreatedOptions) => {
      setRoles((current) =>
        current.some((item) => item.roleId === role.roleId)
          ? current.map((item) => (item.roleId === role.roleId ? role : item))
          : [role, ...current]
      );
      if (options?.config) {
        const createdConfig = options.config;
        setConfigs((current) =>
          current.some((item) => item.runtimeConfigId === createdConfig.runtimeConfigId)
            ? current.map((item) =>
                item.runtimeConfigId === createdConfig.runtimeConfigId ? createdConfig : item
              )
            : [createdConfig, ...current]
        );
      }
      void refreshRoles();
      void refreshConfigs();
      if (options?.startChat === true) {
        if (role.runnable && !role.archived) {
          setRoleLaunchError(null);
          handleOpenRoleNewChat(role.roleId);
          return;
        }
        openObject('role', role.roleId, role.name || '未命名智能体');
        setRoleLaunchError({
          roleId: role.roleId,
          message: '智能体已创建，但尚未满足开始对话条件；请先补齐配置后再点击上方「开始对话」。'
        });
        return;
      }
      setRoleLaunchError(null);
      openObject('role', role.roleId, role.name || '未命名智能体');
    },
    [handleOpenRoleNewChat, openObject, refreshConfigs, refreshRoles]
  );

  const renameObject = useCallback((kind: ObjectKind, id: string, title: string) => {
    setTabs((current) => renameObjectTab(current, kind, id, title));
  }, []);

  const roleRouteId = route.kind === 'role' ? route.id : null;
  const runtimeRouteId = route.kind === 'runtime' ? route.id : null;
  const configRouteId = route.kind === 'runtime-config' ? route.id : null;
  const renameRoleTitle = useCallback(
    (title: string) => {
      if (roleRouteId !== null) renameObject('role', roleRouteId, title);
    },
    [renameObject, roleRouteId]
  );
  const renameRuntimeTitle = useCallback(
    (title: string) => {
      if (runtimeRouteId !== null) renameObject('runtime', runtimeRouteId, title);
    },
    [renameObject, runtimeRouteId]
  );
  const renameConfigTitle = useCallback(
    (title: string) => {
      if (configRouteId !== null) renameObject('runtime-config', configRouteId, title);
    },
    [configRouteId, renameObject]
  );
  const skillRouteId = route.kind === 'skill' ? route.id : null;
  const renameSkillTitle = useCallback(
    (title: string) => {
      if (skillRouteId !== null) renameObject('skill', skillRouteId, title);
    },
    [renameObject, skillRouteId]
  );
  const handleCloseTabNow = useCallback(
    (tab: ObjectTab) => {
      const key = objectTabKey(tab.kind, tab.id);
      const next = closeObjectTab(tabs, key);
      setTabs(next);
      if (tab.kind === 'chat' && tab.id === lastActiveChatId) {
        const remainingChatTabs = next.tabs.filter((item) => item.kind === 'chat');
        const activeChatTab = remainingChatTabs.find(
          (item) => objectTabKey('chat', item.id) === next.activeKey
        );
        setLastActiveChatId(activeChatTab?.id ?? remainingChatTabs[0]?.id ?? null);
      }
      if (activeKey !== key) return;
      if (next.activeKey === null) {
        go(objectNeutralPath(tab.kind), routeForNeutral(tab.kind));
        return;
      }
      const neighbour = next.tabs.find(
        (item) => objectTabKey(item.kind, item.id) === next.activeKey
      );
      if (neighbour) {
        go(
          objectPath(neighbour.kind, neighbour.id),
          routeForObject(neighbour.kind, neighbour.id)
        );
      }
    },
    [activeKey, go, lastActiveChatId, tabs]
  );

  const handleCloseTab = useCallback(
    (tab: ObjectTab) => {
      if (hasObjectDrafts(tab.kind, tab.id)) {
        setClosePrompt(tab);
        return;
      }
      handleCloseTabNow(tab);
    },
    [handleCloseTabNow]
  );

  const handleActivateTab = useCallback(
    (tab: ObjectTab) => {
      setTabs((current) => activateObjectTab(current, objectTabKey(tab.kind, tab.id)));
      go(objectPath(tab.kind, tab.id), routeForObject(tab.kind, tab.id));
    },
    [go]
  );

  const handleChatChanged = useCallback(
    (chat: ChatSummary) => {
      rememberChatActivity(chat);
      chatsByIdRef.current.set(chat.chatId, chat);
      if (chat.status === 'archived') {
        setChats((current) => current.filter((item) => item.chatId !== chat.chatId));
        setArchivedChats((current) => [
          chat,
          ...current.filter((item) => item.chatId !== chat.chatId)
        ]);
      } else {
        setArchivedChats((current) => current.filter((item) => item.chatId !== chat.chatId));
        setChats((current) => {
          const existing = current.some((item) => item.chatId === chat.chatId);
          const next = existing
            ? current.map((item) => (item.chatId === chat.chatId ? chat : item))
            : [chat, ...current];
          return [...next].sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
        });
      }
      setWorkspaceByChatId((current) => {
        const summary = current[chat.chatId];
        if (summary === undefined) return current;
        if (chat.directory !== undefined && summary.workspaceDirectory === chat.directory) {
          return current;
        }
        const next = { ...current };
        delete next[chat.chatId];
        return next;
      });
      setTabs((current) => renameObjectTab(current, 'chat', chat.chatId, chat.title));
    },
    [rememberChatActivity]
  );

  const handleArchive = useCallback(
    async (chat: ChatSummary) => {
      const wasViewing = route.kind === 'chat' && route.id === chat.chatId;
      const index = chats.findIndex((item) => item.chatId === chat.chatId);
      const neighbour = chats[index + 1] ?? chats[index - 1];
      try {
        const archived = await chatApi.archiveChat(chat.chatId, chat.revision);
        setChats((current) => current.filter((item) => item.chatId !== chat.chatId));
        setArchivedChats((current) => [
          archived,
          ...current.filter((item) => item.chatId !== chat.chatId)
        ]);
        setTabs((current) => closeObjectTab(current, objectTabKey('chat', chat.chatId)));
        if (wasViewing) {
          if (neighbour !== undefined) {
            openObject('chat', neighbour.chatId, neighbour.title);
          } else {
            handleNewChat();
          }
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        setChatError(message);
        throw error;
      }
    },
    [chats, handleNewChat, openObject, route]
  );

  const handleUnarchiveChat = useCallback(
    async (chat: ChatSummary) => {
      try {
        const restored = await chatApi.unarchiveChat(chat.chatId, chat.revision);
        setArchivedChats((current) => current.filter((item) => item.chatId !== chat.chatId));
        setChats((current) => [
          restored,
          ...current.filter((item) => item.chatId !== chat.chatId)
        ]);
      } catch (error) {
        setChatError(error instanceof Error ? error.message : String(error));
      }
    },
    []
  );

  const handleDeleteArchivedChat = useCallback(
    async (chat: ChatSummary) => {
      try {
        await chatApi.deleteChat(chat.chatId, chat.revision);
        setArchivedChats((current) => current.filter((item) => item.chatId !== chat.chatId));
      } catch (error) {
        setChatError(error instanceof Error ? error.message : String(error));
      }
    },
    []
  );

  const handlePinChat = useCallback(async (chat: ChatSummary) => {
    try {
      const updated = await chatApi.pinChat(chat.chatId, chat.pinnedAt === undefined);
      setChats((current) =>
        current.map((item) => (item.chatId === chat.chatId ? updated : item))
      );
    } catch (error) {
      setChatError(error instanceof Error ? error.message : String(error));
    }
  }, []);

  const handleRenameChat = useCallback((chatId: string, title: string) => {
    const trimmed = title.trim();
    if (trimmed === '') return;
    void chatApi
      .renameChat(chatId, { title: trimmed })
      .then((updated) => {
        setChats((current) =>
          current.map((item) => (item.chatId === chatId ? updated : item))
        );
        setTabs((current) => renameObjectTab(current, 'chat', chatId, updated.title));
      })
      .catch((error: unknown) => {
        setChatError(error instanceof Error ? error.message : String(error));
      });
  }, []);

  const handleUpdateChatMetadata = useCallback(
    async (
      chatId: string,
      patch: {
        readonly title?: string;
        readonly topic?: string | null;
        readonly subtopic?: string | null;
      }
    ): Promise<ChatSummary | undefined> => {
      try {
        const updated = await chatApi.updateChatMetadata(chatId, patch);
        handleChatChanged(updated);
        return updated;
      } catch (error) {
        setChatError(error instanceof Error ? error.message : String(error));
        throw error;
      }
    },
    [handleChatChanged]
  );

  const handleRenameTopicGroup = useCallback(
    async (request: {
      readonly scope: ChatTopicGroupScope;
      readonly chatIds: readonly string[];
      readonly toValue: string | null;
      readonly projectDirectory?: string | null;
    }): Promise<void> => {
      try {
        const receipt = await chatApi.renameChatTopicGroup({
          scope: request.scope,
          chatIds: request.chatIds,
          toValue: request.toValue,
          ...(request.projectDirectory === undefined
            ? {}
            : { projectDirectory: request.projectDirectory })
        });
        if (receipt.chats.length > 0) {
          const updatedById = new Map(receipt.chats.map((item) => [item.chatId, item]));
          setChats((current) => {
            const next = current.map((item) => updatedById.get(item.chatId) ?? item);
            return [...next].sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
          });
        }
      } catch (error) {
        setChatError(error instanceof Error ? error.message : String(error));
      }
    },
    []
  );

  const handleSummarizeChatTitle = useCallback(
    async (chatId: string): Promise<ChatSummary | undefined> => {
      try {
        const receipt = await chatApi.summarizeChatTitle(chatId);
        handleChatChanged(receipt.chat);
        return receipt.chat;
      } catch (error) {
        setChatError(error instanceof Error ? error.message : String(error));
        throw error;
      }
    },
    [handleChatChanged]
  );

  const handleStopChat = useCallback(
    async (chat: ChatSummary) => {
      try {
        await chatApi.stop(chat.chatId, crypto.randomUUID());
        void refreshChats();
      } catch (error) {
        setChatError(error instanceof Error ? error.message : String(error));
      }
    },
    [refreshChats]
  );

  const handleMarkUnread = useCallback((chat: ChatSummary) => {
    setReadState(markChatUnread(chat.chatId));
  }, []);

  const handleRolesChanged = useCallback(() => {
    void refreshRoles();
    void refreshChats();
    void refreshConfigs();
  }, [refreshChats, refreshConfigs, refreshRoles]);

  const handleRoleChanged = useCallback(
    (role: RoleSummary) => {
      setRoles((current) =>
        current.some((item) => item.roleId === role.roleId)
          ? current.map((item) => (item.roleId === role.roleId ? role : item))
          : [role, ...current]
      );
      setTabs((current) => renameObjectTab(current, 'role', role.roleId, role.name || '未命名智能体'));
      void refreshChats();
      void refreshConfigs();
    },
    [refreshChats, refreshConfigs]
  );

  const handleConfigsChanged = useCallback(() => {
    void refreshConfigs();
    void refreshCredentials();
    void refreshRoles();
  }, [refreshConfigs, refreshCredentials, refreshRoles]);

  const handleConfigChanged = useCallback((config: RuntimeConfigSummary) => {
    setConfigs((current) =>
      current.some((item) => item.runtimeConfigId === config.runtimeConfigId)
        ? current.map((item) =>
            item.runtimeConfigId === config.runtimeConfigId ? config : item
          )
        : [config, ...current]
    );
    setTabs((current) =>
      renameObjectTab(
        current,
        'runtime-config',
        config.runtimeConfigId,
        config.name || '未命名运行配置'
      )
    );
    void refreshRoles();
  }, [refreshRoles]);

  const handleCredentialsChanged = useCallback(() => {
    void refreshCredentials();
    void refreshConfigs();
    void refreshRoles();
  }, [refreshConfigs, refreshCredentials, refreshRoles]);

  const handleResourcesChanged = useCallback(() => {
    void refreshResources();
    void refreshRoles();
  }, [refreshResources, refreshRoles]);

  const sidebarActive: SidebarSection =
    route.kind === 'chat-list' ||
    route.kind === 'chat' ||
    route.kind === 'chat-draft' ||
    route.kind === 'task-space'
      ? 'chats'
      : route.kind === 'roles' || route.kind === 'role'
        ? 'roles'
        : route.kind === 'runtimes' || route.kind === 'runtime'
          ? 'runtimes'
          : route.kind === 'runtime-configs' || route.kind === 'runtime-config'
            ? 'runtime-configs'
            : route.kind === 'skills' || route.kind === 'skill'
              ? 'skills'
              : route.kind === 'connections'
                ? 'connections'
                : 'none';

  const runningChats = useMemo(() => chats.filter((chat) => isChatRunning(chat)), [chats]);
  const attentionChats = useMemo(
    () => chats.filter((chat) => isChatAttention(chat) && !isChatRunning(chat)),
    [chats]
  );
  const completedChats = useMemo(
    () =>
      chats.filter(
        (chat) =>
          recentlyCompletedIds.has(chat.chatId) &&
          !isChatRunning(chat) &&
          !isChatAttention(chat)
      ),
    [chats, recentlyCompletedIds]
  );
  const sidebarActivity = useMemo(() => {
    const describe = (chat: ChatSummary, kind: 'running' | 'attention' | 'completed') => {
      const roleName = roles.find((role) => role.roleId === chat.roleId)?.name;
      return {
        chatId: chat.chatId,
        title: deriveChatTaskTitle(chat, roleName, firstMessageByChatId[chat.chatId]),
        project: projectNameFromPath(
          chatProjectPath(chat, workspaceByChatId[chat.chatId])
        ),
        status: kind === 'completed' ? '已完成' : chatStatusLabel(chat),
        kind
      };
    };
    return {
      runningCount: runningChats.length,
      attentionCount: attentionChats.length,
      completedCount: completedChats.length,
      items: [
        ...runningChats.map((chat) => describe(chat, 'running')),
        ...attentionChats.map((chat) => describe(chat, 'attention')),
        ...completedChats.map((chat) => describe(chat, 'completed'))
      ].slice(0, 8)
    };
  }, [
    attentionChats,
    completedChats,
    firstMessageByChatId,
    roles,
    runningChats,
    workspaceByChatId
  ]);

  const isChatSection =
    route.kind === 'chat-list' ||
    route.kind === 'chat' ||
    route.kind === 'chat-draft' ||
    route.kind === 'task-space';
  const showGlobalSidebar = !isNarrowViewport;
  const globalRailWidth = showGlobalSidebar
    ? layoutPrefs.globalSidebarCollapsed
      ? GLOBAL_SIDEBAR_COLLAPSED_WIDTH
      : GLOBAL_SIDEBAR_EXPANDED_WIDTH
    : 0;
  const showDesktopChatSidebar =
    !isNarrowViewport && isChatSection && layoutPrefs.leftSidebarOpen;
  const showChatLeftMiniRail =
    !isNarrowViewport && isChatSection && !layoutPrefs.leftSidebarOpen;
  const showUtilityBar =
    isNarrowViewport && !(isChatSection && activeChat !== undefined && !newChatOpen);
  const rightDocked =
    isChatSection && !newChatOpen && activeChat !== undefined && chatRightDrawerDocked;
  const rightMiniRailVisible =
    !isNarrowViewport &&
    isChatSection &&
    !newChatOpen &&
    activeChat !== undefined &&
    !chatRightDrawerDocked &&
    viewportWidth >= 1120;
  const miniRailAllowance =
    (showChatLeftMiniRail ? CHAT_LEFT_MINI_RAIL_WIDTH : 0) +
    (rightMiniRailVisible ? CHAT_RIGHT_MINI_RAIL_WIDTH : 0);

  const handleToggleSidebar = useCallback(() => {
    if (isNarrowViewport) {
      setMobileSidebarOpen((open) => !open);
    } else if (isChatSection) {
      updateLayoutPrefs({ leftSidebarOpen: !layoutPrefs.leftSidebarOpen });
    } else {
      updateLayoutPrefs({ globalSidebarCollapsed: !layoutPrefs.globalSidebarCollapsed });
    }
  }, [
    isChatSection,
    isNarrowViewport,
    layoutPrefs.globalSidebarCollapsed,
    layoutPrefs.leftSidebarOpen,
    updateLayoutPrefs
  ]);

  const handleToggleTheme = useCallback(() => {
    const resolved = resolveWorkbenchTheme(layoutPrefs.theme, systemDark);
    updateLayoutPrefs({ theme: resolved === 'dark' ? 'light' : 'dark' });
  }, [layoutPrefs.theme, systemDark, updateLayoutPrefs]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      if (
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === 'k'
      ) {
        event.preventDefault();
        setPaletteOpen((open) => !open);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const handleOpenArchivedView = useCallback(() => {
    setSidebarArchivedView(true);
    if (!isChatSection) go('/chats', { kind: 'chat-list' });
  }, [go, isChatSection]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      if (
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === 'b'
      ) {
        const target = event.target as HTMLElement | null;
        const modalDialog = target?.closest?.('[role="dialog"][aria-modal="true"]');
        if (modalDialog) {
          if (
            isNarrowViewport &&
            mobileSidebarOpen &&
            modalDialog.classList.contains('workbench-sidebar--drawer')
          ) {
            event.preventDefault();
            closeMobileDrawer(true);
          }
          return;
        }
        event.preventDefault();
        if (isNarrowViewport) {
          if (mobileSidebarOpen) {
            closeMobileDrawer(true);
          } else {
            setMobileSidebarOpen(true);
          }
        } else if (isChatSection) {
          updateLayoutPrefs({ leftSidebarOpen: !layoutPrefs.leftSidebarOpen });
        } else {
          updateLayoutPrefs({ globalSidebarCollapsed: !layoutPrefs.globalSidebarCollapsed });
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    closeMobileDrawer,
    isChatSection,
    isNarrowViewport,
    layoutPrefs.globalSidebarCollapsed,
    layoutPrefs.leftSidebarOpen,
    mobileSidebarOpen,
    updateLayoutPrefs
  ]);

  const effectiveWidths = useMemo(
    () =>
      resolveEffectiveWorkbenchWidths({
        viewportWidth,
        globalRailWidth,
        miniRailAllowance,
        leftDocked: showDesktopChatSidebar,
        rightDocked,
        preferredLeft: layoutPrefs.leftSidebarWidth,
        preferredRight: layoutPrefs.rightPanelWidth,
        frameStyle: layoutPrefs.frameStyle
      }),
    [
      globalRailWidth,
      layoutPrefs.frameStyle,
      layoutPrefs.leftSidebarWidth,
      layoutPrefs.rightPanelWidth,
      miniRailAllowance,
      rightDocked,
      showDesktopChatSidebar,
      viewportWidth
    ]
  );

  useLayoutEffect(() => {
    applyWorkbenchLayoutPrefsToDocument(layoutPrefs, document, systemDark, effectiveWidths);
  }, [effectiveWidths, layoutPrefs, systemDark]);

  const handleLeftWidthChange = useCallback(
    (nextWidth: number) => {
      const resolved = resolveEffectiveWorkbenchWidths({
        viewportWidth,
        globalRailWidth,
        miniRailAllowance,
        leftDocked: true,
        rightDocked,
        preferredLeft: Math.min(nextWidth, effectiveWidths.maxLeft),
        preferredRight: layoutPrefs.rightPanelWidth,
        frameStyle: layoutPrefs.frameStyle
      });
      updateLayoutPrefs({ leftSidebarWidth: resolved.leftWidth });
    },
    [
      effectiveWidths.maxLeft,
      globalRailWidth,
      layoutPrefs.frameStyle,
      layoutPrefs.rightPanelWidth,
      miniRailAllowance,
      rightDocked,
      updateLayoutPrefs,
      viewportWidth
    ]
  );

  const handleLeftWidthReset = useCallback(() => {
    updateLayoutPrefs({ leftSidebarWidth: LEFT_SIDEBAR_WIDTH_DEFAULT });
  }, [updateLayoutPrefs]);

  const handleRightWidthChange = useCallback(
    (nextWidth: number) => {
      const resolved = resolveEffectiveWorkbenchWidths({
        viewportWidth,
        globalRailWidth,
        miniRailAllowance,
        leftDocked: showDesktopChatSidebar,
        rightDocked: true,
        preferredLeft: layoutPrefs.leftSidebarWidth,
        preferredRight: Math.min(nextWidth, effectiveWidths.maxRight),
        frameStyle: layoutPrefs.frameStyle
      });
      updateLayoutPrefs({ rightPanelWidth: resolved.rightWidth });
    },
    [
      effectiveWidths.maxRight,
      globalRailWidth,
      layoutPrefs.frameStyle,
      layoutPrefs.leftSidebarWidth,
      miniRailAllowance,
      showDesktopChatSidebar,
      updateLayoutPrefs,
      viewportWidth
    ]
  );

  const handleRightWidthReset = useCallback(() => {
    updateLayoutPrefs({ rightPanelWidth: RIGHT_PANEL_WIDTH_DEFAULT });
  }, [updateLayoutPrefs]);

  const chatVisibleTabs = useMemo<ObjectTabsState>(
    () => chatPageVisibleTabs(tabs),
    [route.kind, tabs]
  );

  const objectTabsBar = (
    <ObjectTabs
      state={chatVisibleTabs}
      activeKey={chatVisibleTabs.activeKey}
      onActivate={handleActivateTab}
      onClose={handleCloseTab}
    />
  );

  const renderDraftHero = (canCancel: boolean) => (
    <ChatDraftHero
      roles={roles}
      configs={configs}
      runtimes={runtimes}
      resources={resources}
      runtimeStatuses={runtimeStatuses}
      runtimePreferences={runtimePreferences}
      recentDirectories={mergeRecentWorkspaces(readRecentWorkspaces(), chats)}
      initialRoleId={route.kind === 'chat-draft' ? route.roleId : undefined}
      initialDirectory={route.kind === 'chat-draft' ? route.directory : undefined}
      initialTopic={route.kind === 'chat-draft' ? route.topic : undefined}
      initialSubtopic={route.kind === 'chat-draft' ? route.subtopic : undefined}
      focusNonce={draftFocusNonce}
      loading={!rolesLoaded}
      error={roleError}
      canCancel={canCancel}
      onOpenCreateRole={() => setNewAgentOpen(true)}
      onQuickStartWithRuntime={handleQuickStartWithRuntime}
      onCreated={commitCreatedChat}
      onCancel={() => go('/chats', { kind: 'chat-list' })}
    />
  );

  const chatPanel = (
    <>
      {newChatOpen || !activeChat ? objectTabsBar : null}
      {route.kind === 'task-space' ? (
        <ProjectTaskSpacePage
          project={route.project}
          roles={roles}
          onOpenChat={handleOpenChat}
          onChatMutated={() => void refreshChats()}
        />
      ) : newChatOpen ? (
        renderDraftHero(true)
      ) : activeChat ? (
        <ChatWorkspace
          chat={activeChat}
          role={activeRole}
          roles={roles}
          configs={configs}
          runtimes={runtimes}
          runtimePreferences={runtimePreferences}
          runtimeStatuses={runtimeStatuses}
          resources={resources}
          chats={chats}
          workspaceByChatId={workspaceByChatId}
          onOpenChat={handleOpenChat}
          leftSidebarOpen={layoutPrefs.leftSidebarOpen}
          onToggleLeftSidebar={() =>
            updateLayoutPrefs({ leftSidebarOpen: !layoutPrefs.leftSidebarOpen })
          }
          onFirstUserMessage={(chatId, text) => {
            const current = chatsByIdRef.current.get(chatId);
            if (current !== undefined) {
              firstMessageRequestedRef.current.set(chatId, current.revision);
            }
            setFirstMessageByChatId((existing) =>
              existing[chatId] === undefined ? { ...existing, [chatId]: text } : existing
            );
            setEmptyFirstMessageByChatId((existing) => {
              if (existing[chatId] === undefined) return existing;
              const next = { ...existing };
              delete next[chatId];
              return next;
            });
          }}
          onWorkspaceSummary={(chatId, summary) => {
            const current = allChatsByIdRef.current.get(chatId);
            if (
              current === undefined ||
              current.directory === undefined ||
              summary.workspaceDirectory !== current.directory
            ) {
              return;
            }
            setWorkspaceByChatId((currentSummaries) => ({
              ...currentSummaries,
              [chatId]: summary
            }));
          }}
          tabsSlot={objectTabsBar}
          mobileMenuButtonRef={mobileMenuBtnRef}
          onOpenMobileSidebar={() => setMobileSidebarOpen(true)}
          rightPanelWidth={effectiveWidths.rightWidth}
          rightPanelMaxWidth={effectiveWidths.maxRight}
          onRightPanelWidthChange={handleRightWidthChange}
          onRightPanelWidthReset={handleRightWidthReset}
          onRightDrawerDockedChange={setChatRightDrawerDocked}
          onChatChanged={handleChatChanged}
          onUpdateChatMetadata={handleUpdateChatMetadata}
          onSummarizeChatTitle={handleSummarizeChatTitle}
          onArchive={handleArchive}
          onStartNewChat={
            activeChat.roleId
              ? () => handleChatWithRole(activeChat.roleId)
              : handleNewChat
          }
          onStartNewChatInDirectory={handleNewChatInProject}
          onOpenRoleSettings={handleOpenRoleSettings}
        />
      ) : route.kind === 'chat' && !loadingChats ? (
        <div className="chat-neutral" role="status">
          <strong>找不到这个聊天</strong>
          <p>它可能已被归档，或链接中的聊天 ID 不属于当前本机工作台。</p>
          <button type="button" className="quiet-button" onClick={handleNewChat}>
            新建聊天
          </button>
        </div>
      ) : route.kind === 'chat-list' &&
        !loadingChats &&
        rolesLoaded &&
        chatError === null &&
        !chats.some((chat) => chat.status === 'active') ? (
        renderDraftHero(false)
      ) : (
        <div className="chat-neutral" role="status">
          <MessageSquare
            className="chat-neutral__icon"
            size={40}
            strokeWidth={1.4}
            aria-hidden="true"
          />
          <strong>选择一个对话，或点 + 新建</strong>
          <p>聊天记录、执行状态和草稿都只在本机工作台中保存。</p>
          <button type="button" className="quiet-button" onClick={handleNewChat}>
            新建对话
          </button>
        </div>
      )}
    </>
  );

  const configContent = (() => {
    switch (route.kind) {
      case 'roles':
        return (
          <RolesPage
            roles={roles}
            configs={configs}
            chats={chats}
            chatsLoading={loadingChats}
            chatsError={chatError}
            runtimes={runtimes}
            runtimePreferences={runtimePreferences}
            runtimeStatuses={runtimeStatuses}
            onRuntimeStatusUpdated={handleRuntimeStatusUpdated}
            resources={resources}
            discovery={runtimeDiscovery}
            discoveryLoading={loadingRuntimeDiscovery}
            discoveryError={runtimeDiscoveryError}
            credentials={credentials}
            loading={loadingRoles}
            error={roleError}
            onRetry={() => void refreshRoles()}
            onOpenRole={(roleId) => openObject('role', roleId)}
            onChatWithRole={handleChatWithRole}
            onRoleCreated={(role, options) => {
              void handleRoleCreated(role, options);
            }}
            onRolesChanged={handleRolesChanged}
            onRefreshDiscovery={() => void refreshRuntimeDiscovery()}
            onRuntimeRegistered={(runtime) => {
              setRuntimes((current) =>
                current.some((item) => item.runtimeId === runtime.runtimeId)
                  ? current.map((item) =>
                      item.runtimeId === runtime.runtimeId ? runtime : item
                    )
                  : [runtime, ...current]
              );
              setRuntimeStatuses((current) => {
                const cached = current[runtime.runtimeId];
                if (cached === undefined || isMatchingCachedRuntimeStatus(cached, runtime)) {
                  return current;
                }
                const next = { ...current };
                delete next[runtime.runtimeId];
                return next;
              });
              backgroundRefreshRuntimeStatus(runtime, true);
              void refreshRuntimeDiscovery();
            }}
            onOpenConnections={handleOpenConnections}
            onOpenRuntimes={handleOpenRuntimes}
            onReloadResources={() => void refreshResources()}
          />
        );
      case 'role': {
        const roleId = route.id;
        return (
          <RoleDetailPage
            key={roleId}
            roleId={roleId}
            configs={configs}
            roles={roles}
            runtimes={runtimes}
            runtimePreferences={runtimePreferences}
            runtimeStatuses={runtimeStatuses}
            onRuntimeStatusUpdated={handleRuntimeStatusUpdated}
            credentials={credentials}
            credentialsLoading={loadingCredentials}
            credentialsError={credentialsError}
            resources={resources}
            resourcesError={resourcesError}
            onReloadResources={() => void refreshResources()}
            chats={chats}
            onBack={handleOpenRoles}
            onOpenChat={handleOpenChat}
            onChatWithRole={handleChatWithRole}
            onRoleChanged={handleRoleChanged}
            onRoleCreated={handleRoleCreated}
            onConfigChanged={handleConfigChanged}
            onOpenConnections={handleOpenConnections}
            onOpenMemoryConnections={handleOpenMemoryConnections}
            onOpenSkills={handleOpenSkills}
            onRolesChanged={handleRolesChanged}
            onObjectTitle={renameRoleTitle}
            launchError={roleLaunchError?.roleId === roleId ? roleLaunchError.message : null}
            onDismissLaunchError={() => setRoleLaunchError(null)}
          />
        );
      }
      case 'runtimes':
        return (
          <RuntimesPage
            runtimes={runtimes}
            runtimePreferences={runtimePreferences}
            settingPreferredKinds={settingPreferredKinds}
            configs={configs}
            credentials={credentials}
            loading={loadingRuntimes}
            error={runtimesError}
            syncing={syncingRuntimes}
            syncError={runtimeSyncError}
            lastSyncedAt={lastRuntimeSyncedAt}
            onRetry={() => void refreshRuntimes()}
            onSyncRuntimes={syncRuntimes}
            onSetPreferredRuntime={handleSetPreferredRuntime}
            onOpenRuntime={(runtimeId) => openObject('runtime', runtimeId)}
            onOpenRole={(roleId) => openObject('role', roleId)}
            onOpenRuntimeConfigs={handleOpenRuntimeConfigs}
            roles={roles}
            runtimeStatuses={runtimeStatuses}
            onRuntimeStatusUpdated={handleRuntimeStatusUpdated}
            onCreateAgentForRuntime={(runtimeId, model) => {
              setPresetCreateModel(model ?? null);
              setPresetCreateRuntimeId(runtimeId);
            }}
            onChanged={() => {
              void refreshRuntimes();
              void refreshConfigs();
            }}
          />
        );
      case 'runtime': {
        const runtimeId = route.id;
        return (
          <RuntimeDetailPage
            key={runtimeId}
            runtimeId={runtimeId}
            runtimes={runtimes}
            runtimePreferences={runtimePreferences}
            settingPreferredKinds={settingPreferredKinds}
            configs={configs}
            credentials={credentials}
            roles={roles}
            runtimeStatuses={runtimeStatuses}
            onBack={handleOpenRuntimes}
            onOpenRuntime={(id) => openObject('runtime', id)}
            onSetPreferredRuntime={handleSetPreferredRuntime}
            onOpenRole={(roleId) => openObject('role', roleId)}
            onCreateAgentForRuntime={(runtimeId) => {
              setPresetCreateModel(null);
              setPresetCreateRuntimeId(runtimeId);
            }}
            onOpenRuntimeConfig={(configId) => openObject('runtime-config', configId)}
            onOpenRuntimeConfigs={handleOpenRuntimeConfigs}
            onObjectTitle={renameRuntimeTitle}
            onChanged={() => {
              void refreshRuntimes();
              void refreshConfigs();
            }}
          />
        );
      }
      case 'runtime-configs':
        return (
          <RuntimeConfigsPage
            configs={configs}
            runtimes={runtimes}
            credentials={credentials}
            credentialsLoading={loadingCredentials}
            credentialsError={credentialsError}
            onReloadCredentials={() => void refreshCredentials()}
            loading={loadingConfigs}
            error={configsError}
            onRetry={() => void refreshConfigs()}
            onOpenConfig={(configId) => openObject('runtime-config', configId)}
            onChanged={handleConfigsChanged}
          />
        );
      case 'runtime-config': {
        const configId = route.id;
        return (
          <RuntimeConfigDetailPage
            key={configId}
            runtimeConfigId={configId}
            configs={configs}
            runtimes={runtimes}
            runtimePreferences={runtimePreferences}
            credentials={credentials}
            credentialsLoading={loadingCredentials}
            credentialsError={credentialsError}
            onReloadCredentials={() => void refreshCredentials()}
            onBack={handleOpenRuntimeConfigs}
            onOpenRuntime={(runtimeId) => openObject('runtime', runtimeId)}
            onOpenConnection={handleOpenConnections}
            onChanged={handleConfigChanged}
            onObjectTitle={renameConfigTitle}
          />
        );
      }
      case 'skills':
        return (
          <SkillsPage
            resources={resources}
            roles={roles}
            loading={loadingResources}
            error={resourcesError}
            onRetry={() => void refreshResources()}
            onOpenSkill={(resourceId) => {
              lastSkillsUrlRef.current = `${window.location.pathname}${window.location.search}`;
              openObject('skill', resourceId);
            }}
            onChanged={handleResourcesChanged}
          />
        );
      case 'skill': {
        const skillId = route.id;
        return (
          <SkillDetailPage
            key={skillId}
            skillId={skillId}
            roles={roles}
            onBack={() => go(lastSkillsUrlRef.current, { kind: 'skills' })}
            onChanged={handleResourcesChanged}
            onObjectTitle={renameSkillTitle}
          />
        );
      }
      case 'connections':
        return (
          <ConnectionsPage
            credentials={credentials}
            configs={configs}
            configsError={configsError}
            runtimes={runtimes}
            runtimePreferences={runtimePreferences}
            loading={loadingCredentials}
            error={credentialsError}
            onRetry={() => void refreshCredentials()}
            onChanged={handleCredentialsChanged}
            onMemoryChanged={handleResourcesChanged}
            onRolesChanged={handleRolesChanged}
            onOpenRuntimes={handleOpenRuntimes}
            roles={roles}
            rolesLoading={loadingRoles}
            rolesError={roleError}
            resources={resources}
            resourcesError={resourcesError}
            onReloadResources={() => void refreshResources()}
          />
        );
      case 'unknown':
        return (
          <section className="config-page">
            <ErrorNotice
              message={`当前路径 ${route.path} 不属于工作台页面；不会自动猜测对象。`}
              onRetry={handleOpenChats}
              retryLabel="返回聊天"
            />
          </section>
        );
      default:
        return null;
    }
  })();

  const closePromptDialog = closePrompt ? (
    <Dialog
      title="有未保存修改"
      description={`「${closePrompt.title}」有内存草稿。关闭后可以在本会话内保留，或放弃。`}
      onClose={() => setClosePrompt(null)}
      footer={
        <>
          <button type="button" className="quiet-button" onClick={() => setClosePrompt(null)}>
            取消
          </button>
          <button
            type="button"
            className="quiet-button"
            onClick={() => {
              setClosePrompt(null);
              handleCloseTabNow(closePrompt);
            }}
          >
            保留并关闭
          </button>
          <button
            type="button"
            className="primary-button"
            onClick={() => {
              clearObjectDrafts(closePrompt.kind, closePrompt.id);
              setClosePrompt(null);
              handleCloseTabNow(closePrompt);
            }}
          >
            放弃并关闭
          </button>
        </>
      }
    >
      <p>
        保留会在当前页面会话中记住非秘密输入，重新打开同一对象时恢复；放弃会清除这些草稿。
        浏览器刷新持久草稿不在 W07 范围。
      </p>
    </Dialog>
  ) : null;

  const sectionTitle =
    sidebarActive === 'chats'
      ? '对话'
      : sidebarActive === 'roles'
        ? '智能体'
        : sidebarActive === 'runtimes' || sidebarActive === 'runtime-configs'
          ? '运行时'
          : sidebarActive === 'connections'
            ? '连接与凭据'
            : sidebarActive === 'skills'
              ? '技能库'
              : 'SIDERA';

  const chatSidebarNode = (isDrawer: boolean) => (
    <WorkbenchSidebar
      active={sidebarActive}
      chats={chats}
      archivedChats={archivedChats}
      unreadChatIds={unreadChatIds}
      activeChatId={route.kind === 'chat' ? route.id : null}
      roles={roles}
      configs={configs}
      runtimes={runtimes}
      loadingChats={loadingChats}
      chatError={chatError}
      loadingRoles={loadingRoles}
      roleError={roleError}
      grouping={layoutPrefs.sidebarGrouping}
      onGroupingChange={(next) => updateLayoutPrefs({ sidebarGrouping: next })}
      onNewChat={handleNewChat}
      onOpenChats={handleOpenChats}
      onOpenRoles={handleOpenRoles}
      onOpenSkills={handleOpenSkills}
      onOpenRuntimes={handleOpenRuntimes}
      onOpenConnections={handleOpenConnections}
      workspaceByChatId={workspaceByChatId}
      firstMessageByChatId={firstMessageByChatId}
      emptyFirstMessageByChatId={emptyFirstMessageByChatId}
      onNewChatInProject={handleNewChatInProject}
      onNewChatInTopic={handleNewChatInTopic}
      onSelectChat={handleSelectChat}
      onChatWithRole={handleChatWithRole}
      onOpenRoleSettings={handleOpenRoleSettings}
      onRetryChats={() => void refreshChats()}
      onRetryRoles={() => void refreshRoles()}
      onPinChat={handlePinChat}
      onRenameChat={handleRenameChat}
      onUpdateChatMetadata={handleUpdateChatMetadata}
      onRenameTopicGroup={handleRenameTopicGroup}
      onSummarizeChatTitle={handleSummarizeChatTitle}
      onArchiveChat={(chat) => {
        void handleArchive(chat).catch(() => undefined);
      }}
      onStopChat={handleStopChat}
      onUnarchiveChat={handleUnarchiveChat}
      onDeleteChat={handleDeleteArchivedChat}
      onMarkUnread={handleMarkUnread}
      showArchived={sidebarArchivedView}
      onShowArchivedChange={setSidebarArchivedView}
      onCollapse={() => {
        if (isDrawer) {
          closeMobileDrawer(true);
        } else {
          updateLayoutPrefs({ leftSidebarOpen: false });
        }
      }}
      onToggleAppearance={() => toggleAppearance(sidebarAppearanceBtnRef.current)}
      appearanceOpen={appearanceOpen}
      appearanceButtonRef={sidebarAppearanceBtnRef}
      isDrawer={isDrawer}
      showSessionTree={isChatSection}
      activeTaskSpaceProject={route.kind === 'task-space' ? route.project : null}
      onOpenTaskSpace={handleOpenTaskSpace}
    />
  );

  const chatRailMode = !showGlobalSidebar || !isChatSection
    ? 'none'
    : showDesktopChatSidebar
      ? 'expanded'
      : 'collapsed';

  return (
    <div
      className="app-shell"
      data-global-sidebar={showGlobalSidebar ? 'true' : 'false'}
      data-global-collapsed={layoutPrefs.globalSidebarCollapsed ? 'true' : 'false'}
      data-chat-rail={chatRailMode}
      data-sidebar-open={showDesktopChatSidebar ? 'true' : 'false'}
      data-frame-style={layoutPrefs.frameStyle}
    >
      {showGlobalSidebar ? (
        <Sidebar
          active={sidebarActive}
          collapsed={layoutPrefs.globalSidebarCollapsed}
          activity={sidebarActivity}
          onOpenActiveChat={(chatId) => handleOpenChat(chatId)}
          onToggleCollapsed={() =>
            updateLayoutPrefs({
              globalSidebarCollapsed: !layoutPrefs.globalSidebarCollapsed
            })
          }
          onOpenChats={handleOpenChats}
          onOpenRoles={handleOpenRoles}
          onOpenSkills={handleOpenSkills}
          onOpenRuntimes={handleOpenRuntimes}
          onOpenConnections={handleOpenConnections}
          onToggleAppearance={() => toggleAppearance(sidebarAppearanceBtnRef.current)}
          appearanceOpen={appearanceOpen}
          appearanceButtonRef={sidebarAppearanceBtnRef}
        />
      ) : null}

      {showDesktopChatSidebar ? (
        <>
          {chatSidebarNode(false)}
          <PaneResizeHandle
            orientation="vertical"
            value={effectiveWidths.leftWidth}
            min={LEFT_SIDEBAR_WIDTH_MIN}
            max={effectiveWidths.maxLeft}
            defaultValue={LEFT_SIDEBAR_WIDTH_DEFAULT}
            label="调整会话侧栏宽度"
            controlsId="workbench-sidebar"
            onChange={handleLeftWidthChange}
            onReset={handleLeftWidthReset}
          />
        </>
      ) : showChatLeftMiniRail ? (
        <ChatLeftMiniRail
          chats={chats}
          activeChatId={route.kind === 'chat' ? route.id : null}
          activeRoleId={newChatOpen ? (route.roleId ?? null) : (activeChat?.roleId ?? null)}
          roles={roles}
          configs={configs}
          runtimes={runtimes}
          onExpand={() => updateLayoutPrefs({ leftSidebarOpen: true })}
          onNewChat={handleNewChat}
          onSelectChat={handleSelectChat}
          onOpenRoleNewChat={handleOpenRoleNewChat}
        />
      ) : null}

      {isNarrowViewport && mobileSidebarOpen ? (
        <>
          <div
            className="workbench-sidebar-backdrop"
            aria-hidden="true"
            onClick={() => closeMobileDrawer(true)}
          />
          {chatSidebarNode(true)}
        </>
      ) : null}

      <div
        className={isChatSection ? 'workspace-shell' : 'workspace-shell workspace-shell--config'}
        inert={isNarrowViewport && mobileSidebarOpen ? true : undefined}
      >
        {showUtilityBar ? (
          <div className="workspace-utility-bar">
            <div className="workspace-utility-bar__left">
              <button
                ref={mobileMenuBtnRef}
                type="button"
                className="workbench-sidebar__icon-btn"
                aria-label="打开工作台侧栏"
                aria-expanded={mobileSidebarOpen}
                onClick={() => setMobileSidebarOpen(true)}
              >
                <Menu size={15} aria-hidden="true" />
              </button>
              <span className="workspace-utility-bar__title">{sectionTitle}</span>
            </div>
            <div className="workspace-utility-bar__right">
              <button
                type="button"
                className="workbench-sidebar__icon-btn workbench-sidebar__icon-btn--primary"
                aria-label="新建对话"
                title="新建对话"
                onClick={handleNewChat}
              >
                <Plus size={14} aria-hidden="true" />
              </button>
              <button
                ref={utilityAppearanceBtnRef}
                type="button"
                data-appearance-trigger="true"
                className={`workbench-sidebar__icon-btn${appearanceOpen ? ' is-open' : ''}`}
                aria-label="外观与布局"
                aria-expanded={appearanceOpen}
                aria-haspopup="dialog"
                title="外观与布局"
                onClick={() => toggleAppearance(utilityAppearanceBtnRef.current)}
              >
                <SlidersHorizontal size={14} aria-hidden="true" />
              </button>
            </div>
          </div>
        ) : null}

        {isChatSection ? (
          <main className="chat-panel">{chatPanel}</main>
        ) : (
          <main className="config-main">{configContent}</main>
        )}
      </div>

      <WorkbenchAppearancePopover
        open={appearanceOpen}
        prefs={layoutPrefs}
        anchorRef={activeAppearanceAnchorRef}
        onUpdate={updateLayoutPrefs}
        onReset={resetLayoutPrefs}
        onClose={() => setAppearanceOpen(false)}
      />
      {presetCreateRuntimeId !== null || newAgentOpen ? (
        <NewAgentDialog
          initialRuntimeId={presetCreateRuntimeId ?? undefined}
          {...(presetCreateModel === null ? {} : { initialModel: presetCreateModel })}
          configs={configs}
          runtimes={runtimes}
          runtimePreferences={runtimePreferences}
          runtimeStatuses={runtimeStatuses}
          onRuntimeStatusUpdated={handleRuntimeStatusUpdated}
          resources={resources}
          discovery={runtimeDiscovery}
          discoveryLoading={loadingRuntimeDiscovery}
          discoveryError={runtimeDiscoveryError}
          credentials={credentials}
          onClose={() => {
            setPresetCreateRuntimeId(null);
            setPresetCreateModel(null);
            setNewAgentOpen(false);
          }}
          onCreated={(role, options) => {
            setPresetCreateRuntimeId(null);
            setPresetCreateModel(null);
            setNewAgentOpen(false);
            void handleRoleCreated(role, options);
          }}
          onRefreshDiscovery={() => void refreshRuntimeDiscovery()}
          onRuntimeRegistered={(runtime) => {
            setRuntimes((current) =>
              current.some((item) => item.runtimeId === runtime.runtimeId)
                ? current.map((item) =>
                    item.runtimeId === runtime.runtimeId ? runtime : item
                  )
                : [runtime, ...current]
            );
            setRuntimeStatuses((current) => {
              const cached = current[runtime.runtimeId];
              if (cached === undefined || isMatchingCachedRuntimeStatus(cached, runtime)) {
                return current;
              }
              const next = { ...current };
              delete next[runtime.runtimeId];
              return next;
            });
            backgroundRefreshRuntimeStatus(runtime, true);
            void refreshRuntimeDiscovery();
          }}
          onOpenConnections={handleOpenConnections}
          onOpenRuntimes={handleOpenRuntimes}
          onReloadResources={() => void refreshResources()}
        />
      ) : null}
      <CommandPalette
        open={paletteOpen}
        chats={chats}
        roles={roles}
        activeChatId={route.kind === 'chat' ? route.id : null}
        firstMessageByChatId={firstMessageByChatId}
        workspaceByChatId={workspaceByChatId}
        theme={layoutPrefs.theme}
        onClose={() => setPaletteOpen(false)}
        onSelectChat={handleSelectChat}
        onNewChatWithRole={handleOpenRoleNewChat}
        onNewChat={handleNewChat}
        onNewChatInDirectory={handleNewChatInProject}
        onOpenArchived={handleOpenArchivedView}
        onToggleSidebar={handleToggleSidebar}
        onToggleTheme={handleToggleTheme}
        onNavigate={(page) => {
          if (page === 'chats') handleOpenChats();
          else if (page === 'roles') handleOpenRoles();
          else if (page === 'runtimes') handleOpenRuntimes();
          else if (page === 'connections') handleOpenConnections();
          else handleOpenSkills();
        }}
      />
      {closePromptDialog}
      {draftMigrationNotice !== null ? (
        <div className="chat-draft-migration-notice" role="status">
          <span>{draftMigrationNotice}</span>
          <button
            type="button"
            className="quiet-button"
            onClick={() => setDraftMigrationNotice(null)}
          >
            知道了
          </button>
        </div>
      ) : null}
      {activityToast !== null ? (
        <div className={`workbench-activity-toast is-${activityToast.kind}`} role="status">
          <span className="workbench-activity-toast__text">
            <strong>{activityToast.title}</strong>
            <span>
              {activityToast.kind === 'failed' ? '执行失败，等待查看' : '队列暂停，等待处理'}
            </span>
          </span>
          <button
            type="button"
            className="quiet-button"
            onClick={() => {
              const target = activityToast.chatId;
              setActivityToast(null);
              handleOpenChat(target);
            }}
          >
            查看
          </button>
          <button
            type="button"
            className="workbench-activity-toast__close"
            aria-label="关闭后台提示"
            onClick={() => setActivityToast(null)}
          >
            <X size={13} aria-hidden="true" />
          </button>
        </div>
      ) : null}
    </div>
  );
}
