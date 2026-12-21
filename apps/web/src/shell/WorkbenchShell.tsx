import * as React from 'react';
import {
  Blocks,
  Bot,
  Cable,
  Columns3,
  Command,
  Cpu,
  LogOut,
  MessagesSquare,
  Monitor,
  Moon,
  Network,
  Palette,
  Smartphone,
  Sun,
  X
} from 'lucide-react';
import { apiFetch, apiRequest, errorMessage } from '../shared/api';
import { FederationProvider } from '../shared/federation/FederationContext';
import { TransferDock } from '../shared/peer-transfer/TransferDock';
import { ContextMenuHost } from '../shared/context-menu';
import {
  clampPaneSize,
  readStoredPaneSize,
  storePaneSize
} from '../shared/pane-resizer';
import { matchPinyin } from '../shared/pinyin-match';
import type {
  AgentProfile,
  ChatListResponse,
  ChatSummary,
  RemoteStatus,
  RolesResponse,
  TaskSpaceListResponse
} from '../shared/types';
import {
  ConfirmHost,
  Modal,
  NoticeHost,
  notice
} from '../shared/ui';
import { ChatsPanel } from '../panels/chats';
import { ConnectionsPanel } from '../panels/connections';
import { PeerMachineModal } from '../panels/federation';
import { RemoteAccessModal, RemoteClaimScreen } from '../panels/remote-access';
import { RolesPanel } from '../panels/roles';
import { RuntimesPanel } from '../panels/runtimes';
import { SkillsPanel } from '../panels/skills';
import { TaskSpacePanel } from '../panels/task-space';
import {
  WorkbenchContext,
  type ReadingWidth,
  type ThemePreference,
  type WorkbenchContextValue,
  type WorkbenchSectionId
} from './WorkbenchContext';

const SECTION_ITEMS: readonly {
  readonly id: WorkbenchSectionId;
  readonly label: string;
  readonly hint: string;
}[] = [
  { id: 'chats', label: '对话', hint: '单聊流式消息、跨 CLI 切换与工作区文件抽屉' },
  { id: 'task-space', label: '任务空间', hint: '席位池、任务 DAG、Worktree 隔离与人工门禁' },
  { id: 'roles', label: '智能体', hint: '角色配置、12 像素头像与运行时兼容性预检' },
  { id: 'runtimes', label: '运行时', hint: '本机 CLI 探测、能力矩阵与手动更新检查' },
  { id: 'connections', label: '连接', hint: 'MCP 服务登记、探针测试与凭据保险箱' },
  { id: 'skills', label: '技能库', hint: '单源 SKILL.md 技能管理与宿主机导入' }
];

function readStored<T extends string>(key: string, fallback: T, allowed: readonly T[]): T {
  try {
    const raw = window.localStorage.getItem(key);
    if (raw && (allowed as readonly string[]).includes(raw)) return raw as T;
  } catch {
    // Local storage can be disabled in hardened browsers.
  }
  return fallback;
}

function storeValue(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Best-effort preference persistence.
  }
}

function sectionIcon(section: WorkbenchSectionId, size = 18): React.ReactElement {
  switch (section) {
    case 'chats':
      return <MessagesSquare size={size} aria-hidden="true" />;
    case 'task-space':
      return <Columns3 size={size} aria-hidden="true" />;
    case 'roles':
      return <Bot size={size} aria-hidden="true" />;
    case 'runtimes':
      return <Cpu size={size} aria-hidden="true" />;
    case 'connections':
      return <Cable size={size} aria-hidden="true" />;
    default:
      return <Blocks size={size} aria-hidden="true" />;
  }
}

function sectionLabel(section: WorkbenchSectionId): string {
  return SECTION_ITEMS.find((item) => item.id === section)?.label ?? section;
}

let rolePrefillSequence = 0;

export function WorkbenchShell(): React.ReactElement {
  const [status, setStatus] = React.useState<RemoteStatus | null>(null);
  const [statusLoading, setStatusLoading] = React.useState(true);
  const [statusError, setStatusError] = React.useState<string | null>(null);
  const [activeSectionState, setActiveSectionState] = React.useState<WorkbenchSectionId>(() =>
    readStored<WorkbenchSectionId>(
      'sidera.section',
      'chats',
      SECTION_ITEMS.map((item) => item.id)
    )
  );
  const [themePreference, setThemePreferenceState] = React.useState<ThemePreference>(() =>
    readStored<ThemePreference>('sidera.theme', 'system', ['light', 'dark', 'system'])
  );
  const [readingWidth, setReadingWidthState] = React.useState<ReadingWidth>(() =>
    readStored<ReadingWidth>('sidera.reading-width', 'standard', ['standard', 'wide', 'full'])
  );
  const [remoteModalOpen, setRemoteModalOpen] = React.useState(false);
  const [federationModalOpen, setFederationModalOpen] = React.useState(false);
  const [commandOpen, setCommandOpen] = React.useState(false);
  const [commandQuery, setCommandQuery] = React.useState('');
  const [commandIndex, setCommandIndex] = React.useState(0);
  const [appearanceOpen, setAppearanceOpen] = React.useState(false);
  const [taskBadgeCount, setTaskBadgeCount] = React.useState(0);
  const [chatCreateNonce, setChatCreateNonce] = React.useState(0);
  const [taskCreateNonce, setTaskCreateNonce] = React.useState(0);
  const [roleCreateRequest, setRoleCreateRequest] = React.useState<{
    readonly runtimeId?: string;
    readonly model?: string;
    readonly nonce: number;
  } | null>(null);
  const [sidebarCollapsed, setSidebarCollapsed] = React.useState<boolean>(() => {
    try {
      return window.localStorage.getItem('sidera.sidebarCollapsed') === '1';
    } catch {
      return false;
    }
  });
  const [sidebarWidth, setSidebarWidthState] = React.useState<number>(() =>
    readStoredPaneSize('sidera.sidebarWidth', 276, 220, 440)
  );
  const [paletteChats, setPaletteChats] = React.useState<readonly ChatSummary[]>([]);
  const [paletteRoles, setPaletteRoles] = React.useState<readonly AgentProfile[]>([]);
  const [pairToken] = React.useState<string | null>(() => {
    if (typeof window === 'undefined') return null;
    try {
      return new URLSearchParams(window.location.search).get('pair');
    } catch {
      return null;
    }
  });
  const appearanceRef = React.useRef<HTMLDivElement | null>(null);
  const commandInputRef = React.useRef<HTMLInputElement | null>(null);

  const refreshStatus = React.useCallback(async (): Promise<void> => {
    try {
      const next = await apiFetch<RemoteStatus>('/api/remote/status');
      setStatus(next);
      setStatusError(null);
    } catch (error) {
      setStatusError(errorMessage(error));
    } finally {
      setStatusLoading(false);
    }
  }, []);

  React.useEffect(() => {
    void refreshStatus();
  }, [refreshStatus]);

  const setActiveSection = React.useCallback((section: WorkbenchSectionId): void => {
    setActiveSectionState(section);
    storeValue('sidera.section', section);
  }, []);

  const setThemePreference = React.useCallback((value: ThemePreference): void => {
    setThemePreferenceState(value);
    storeValue('sidera.theme', value);
  }, []);

  const setReadingWidth = React.useCallback((value: ReadingWidth): void => {
    setReadingWidthState(value);
    storeValue('sidera.reading-width', value);
  }, []);

  React.useEffect(() => {
    const media =
      typeof window !== 'undefined' && typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-color-scheme: dark)')
        : null;
    const apply = (): void => {
      const dark =
        themePreference === 'dark' ||
        (themePreference === 'system' && media?.matches === true);
      document.documentElement.classList.toggle('dark', dark);
      document.documentElement.dataset.theme = themePreference;
    };
    apply();
    if (media && typeof media.addEventListener === 'function') {
      media.addEventListener('change', apply);
      return () => media.removeEventListener('change', apply);
    }
    return undefined;
  }, [themePreference]);

  React.useEffect(() => {
    if (!status || status.authMode === 'unauthenticated') {
      setTaskBadgeCount(0);
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const response = await apiFetch<TaskSpaceListResponse>('/api/task-spaces');
        if (cancelled) return;
        const count = response.spaces.reduce(
          (sum, space) => sum + (space.openGates ?? 0) + (space.inReview ?? 0),
          0
        );
        setTaskBadgeCount(count);
      } catch {
        // Badge refresh is best-effort.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [status?.authMode, activeSectionState, remoteModalOpen]);

  const toggleSidebar = React.useCallback((): void => {
    setSidebarCollapsed((previous) => {
      const next = !previous;
      try {
        window.localStorage.setItem('sidera.sidebarCollapsed', next ? '1' : '0');
      } catch {
        // Best-effort persistence.
      }
      return next;
    });
  }, []);

  const setSidebarWidth = React.useCallback((next: number): void => {
    const clamped = clampPaneSize(next, 220, 440);
    setSidebarWidthState(clamped);
    storePaneSize('sidera.sidebarWidth', clamped);
  }, []);

  React.useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setCommandOpen((previous) => !previous);
        return;
      }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'b') {
        event.preventDefault();
        toggleSidebar();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [toggleSidebar]);

  React.useEffect(() => {
    if (!commandOpen) return;
    let cancelled = false;
    void (async () => {
      const [chatsRes, rolesRes] = await Promise.allSettled([
        apiFetch<ChatListResponse>('/api/chats'),
        apiFetch<RolesResponse>('/api/roles')
      ]);
      if (cancelled) return;
      if (chatsRes.status === 'fulfilled' && Array.isArray(chatsRes.value?.chats)) {
        setPaletteChats(chatsRes.value.chats);
      }
      if (rolesRes.status === 'fulfilled' && Array.isArray(rolesRes.value?.roles)) {
        setPaletteRoles(rolesRes.value.roles);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [commandOpen]);

  React.useEffect(() => {
    if (!commandOpen) return;
    setCommandQuery('');
    setCommandIndex(0);
    const timer = setTimeout(() => commandInputRef.current?.focus(), 20);
    return () => clearTimeout(timer);
  }, [commandOpen]);

  React.useEffect(() => {
    if (!appearanceOpen) return;
    const onPointerDown = (event: MouseEvent): void => {
      if (appearanceRef.current && !appearanceRef.current.contains(event.target as Node)) {
        setAppearanceOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setAppearanceOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [appearanceOpen]);

  const clearPairParam = React.useCallback((): void => {
    if (typeof window === 'undefined') return;
    try {
      const url = new URL(window.location.href);
      if (url.searchParams.has('pair')) {
        url.searchParams.delete('pair');
        window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
      }
    } catch {
      // Ignore history errors in hardened environments.
    }
  }, []);

  const handleClaimed = React.useCallback(
    async (options?: { readonly clearPairParam?: boolean }): Promise<void> => {
      if (options?.clearPairParam) clearPairParam();
      await refreshStatus();
    },
    [clearPairParam, refreshStatus]
  );

  const logoutRemoteDevice = async (): Promise<void> => {
    try {
      await apiRequest('POST', '/api/remote/logout', {});
      notice('已退出此远程设备并吊销当前会话', 'ok');
      await refreshStatus();
    } catch (error) {
      notice(errorMessage(error), 'bad');
    }
  };

  const openNewChat = React.useCallback((): void => {
    setActiveSection('chats');
    setChatCreateNonce((value) => value + 1);
  }, [setActiveSection]);

  const openNewTaskSpace = React.useCallback((): void => {
    setActiveSection('task-space');
    setTaskCreateNonce((value) => value + 1);
  }, [setActiveSection]);

  React.useEffect(() => {
    const onCreateRoleWithModel = (event: Event): void => {
      const detail = (event as CustomEvent<{ readonly runtimeId?: string; readonly model?: string }>)
        .detail;
      rolePrefillSequence += 1;
      setRoleCreateRequest({
        ...(typeof detail?.runtimeId === 'string' && detail.runtimeId.length > 0
          ? { runtimeId: detail.runtimeId }
          : {}),
        ...(typeof detail?.model === 'string' && detail.model.length > 0
          ? { model: detail.model }
          : {}),
        nonce: rolePrefillSequence
      });
      setActiveSection('roles');
    };
    const onStartChatWithRole = (event: Event): void => {
      const detail = (
        event as CustomEvent<{ readonly profileId?: string; readonly roleId?: string }>
      ).detail;
      const profileId = detail?.profileId ?? detail?.roleId;
      if (typeof profileId === 'string' && profileId.length > 0) {
        try {
          window.localStorage.setItem('sidera.pendingChatProfileId', profileId);
        } catch {
          // Best-effort handoff.
        }
      }
      setActiveSection('chats');
      setChatCreateNonce((value) => value + 1);
    };
    const onOpenChatEvent = (event: Event): void => {
      const detail = (event as CustomEvent<{ readonly chatId?: string }>).detail;
      if (typeof detail?.chatId === 'string' && detail.chatId.length > 0) {
        try {
          window.localStorage.setItem('sidera.pendingChatId', detail.chatId);
        } catch {
          // Best-effort handoff.
        }
      }
      setActiveSection('chats');
    };
    window.addEventListener('sidera:create-role-with-model', onCreateRoleWithModel);
    window.addEventListener('sidera:start-chat-with-role', onStartChatWithRole);
    window.addEventListener('sidera:open-chat', onOpenChatEvent);
    return () => {
      window.removeEventListener('sidera:create-role-with-model', onCreateRoleWithModel);
      window.removeEventListener('sidera:start-chat-with-role', onStartChatWithRole);
      window.removeEventListener('sidera:open-chat', onOpenChatEvent);
    };
  }, [setActiveSection]);

  if (statusLoading && !status) {
    return (
      <div className="claim-screen">
        <div className="claim-card" role="status">
          <div className="row">
            <span className="spinner" aria-hidden="true" />
            <span>正在连接 SIDERA 工作台…</span>
          </div>
        </div>
      </div>
    );
  }

  if (!status) {
    return (
      <div className="claim-screen">
        <div className="claim-card">
          <div className="claim-brand">
            <img src="/icons/sidera-icon.svg" alt="SIDERA" />
            <div>
              <h1>SIDERA 工作台</h1>
              <p>无法连接服务端</p>
            </div>
          </div>
          <div className="compat-banner bad">{statusError ?? '未知连接错误'}</div>
          <button
            type="button"
            className="btn primary block"
            onClick={() => {
              setStatusLoading(true);
              void refreshStatus();
            }}
          >
            重试连接
          </button>
        </div>
      </div>
    );
  }

  if (status.authMode === 'unauthenticated') {
    return (
      <>
        <RemoteClaimScreen status={status} pairToken={pairToken} onClaimed={handleClaimed} />
        <NoticeHost />
      </>
    );
  }

  const openChatFromShell = (chatId: string): void => {
    try {
      window.localStorage.setItem('sidera.pendingChatId', chatId);
      window.dispatchEvent(new CustomEvent('sidera:open-chat', { detail: { chatId } }));
    } catch {
      // Best-effort event dispatch.
    }
    setActiveSection('chats');
  };

  const projectMap = new Map<string, { readonly label: string; readonly path: string; readonly chatId: string }>();
  const branchMap = new Map<string, { readonly label: string; readonly branch: string; readonly chatId: string }>();
  for (const chat of paletteChats) {
    if (chat.archived) continue;
    const projectPath = chat.repoRoot ?? chat.worktreePath ?? chat.cwd ?? '';
    if (typeof projectPath === 'string' && projectPath.length > 0) {
      const label = projectPath.replace(/\/+$/, '').split('/').pop() || projectPath;
      if (!projectMap.has(projectPath)) {
        projectMap.set(projectPath, { label, path: projectPath, chatId: chat.id });
      }
    }
    if (chat.branch && !branchMap.has(chat.branch)) {
      branchMap.set(chat.branch, { label: chat.branch, branch: chat.branch, chatId: chat.id });
    }
  }

  const commandItems: readonly {
    readonly id: string;
    readonly label: string;
    readonly hint: string;
    readonly category?: string;
    readonly icon: React.ReactElement;
    readonly run: () => void;
  }[] = [
    ...SECTION_ITEMS.map((item) => ({
      id: `sec-${item.id}`,
      label: `切换到${item.label}`,
      hint: item.hint,
      category: '快捷动作',
      icon: sectionIcon(item.id, 16),
      run: () => setActiveSection(item.id)
    })),
    {
      id: 'toggle-sidebar',
      label: sidebarCollapsed ? '展开侧栏' : '折叠侧栏',
      hint: '侧栏宽度拖拽 & 全局 ⌘/Ctrl+B 折叠',
      category: '快捷动作',
      icon: <Columns3 size={16} aria-hidden="true" />,
      run: toggleSidebar
    },
    ...paletteChats
      .filter((chat) => !chat.archived)
      .map((chat) => ({
        id: `chat-${chat.id}`,
        label: `会话：${chat.title || '未命名对话'}`,
        hint: `${chat.runtimeId}${chat.branch ? ` · 🌿 ${chat.branch}` : ''}${
          typeof chat.cwd === 'string' && chat.cwd.length > 0 ? ` · ${chat.cwd}` : ' · 日常对话'
        }`,
        category: '会话',
        icon: <MessagesSquare size={16} aria-hidden="true" />,
        run: () => openChatFromShell(chat.id)
      })),
    ...[...projectMap.values()].map((project) => ({
      id: `project-${project.path}`,
      label: `项目：${project.label}`,
      hint: project.path,
      category: '项目',
      icon: <Columns3 size={16} aria-hidden="true" />,
      run: () => openChatFromShell(project.chatId)
    })),
    ...[...branchMap.values()].map((branch) => ({
      id: `branch-${branch.branch}`,
      label: `分支：🌿 ${branch.branch}`,
      hint: 'Worktree 分支会话直达',
      category: '分支',
      icon: <Columns3 size={16} aria-hidden="true" />,
      run: () => openChatFromShell(branch.chatId)
    })),
    ...paletteRoles.map((role) => ({
      id: `role-${role.id}`,
      label: `智能体：${role.name}`,
      hint: `${role.id}${role.description ? ` · ${role.description}` : ''}`,
      category: '智能体',
      icon: <Bot size={16} aria-hidden="true" />,
      run: () => {
        try {
          window.localStorage.setItem('sidera.pendingRoleId', role.id);
        } catch {
          // Best-effort handoff.
        }
        setActiveSection('roles');
      }
    })),
    {
      id: 'new-chat',
      label: '新建对话',
      hint: '打开单聊创建窗口',
      icon: <MessagesSquare size={16} aria-hidden="true" />,
      run: openNewChat
    },
    {
      id: 'new-task-space',
      label: '新建任务空间',
      hint: '打开多智能体项目任务空间创建窗口',
      icon: <Columns3 size={16} aria-hidden="true" />,
      run: openNewTaskSpace
    },
    {
      id: 'toggle-theme',
      label: '切换主题（浅色 / 深色）',
      hint: `当前：${themePreference === 'dark' ? '深色' : themePreference === 'light' ? '浅色' : '跟随系统'}`,
      icon: themePreference === 'dark' ? <Moon size={16} aria-hidden="true" /> : <Sun size={16} aria-hidden="true" />,
      run: () => setThemePreference(themePreference === 'dark' ? 'light' : 'dark')
    },
    {
      id: 'remote',
      label: '打开手机远程连接',
      hint: '局域网 / Tailscale 扫码配对',
      icon: <Smartphone size={16} aria-hidden="true" />,
      run: () => setRemoteModalOpen(true)
    }
  ];
  const filteredCommands = commandItems.filter((item) => {
    const keyword = commandQuery.trim();
    if (!keyword) return true;
    return matchPinyin(`${item.label} ${item.hint}`, keyword);
  });
  const activeCommand =
    filteredCommands[Math.min(commandIndex, Math.max(0, filteredCommands.length - 1))];

  const contextValue: WorkbenchContextValue = {
    status,
    activeSection: activeSectionState,
    setActiveSection,
    themePreference,
    setThemePreference,
    readingWidth,
    setReadingWidth,
    openRemoteModal: () => setRemoteModalOpen(true),
    openCommandPalette: () => setCommandOpen(true),
    taskBadgeCount,
    refreshStatus,
    openNewChat,
    openNewTaskSpace,
    sidebarCollapsed,
    toggleSidebar,
    sidebarWidth,
    setSidebarWidth
  };

  return (
    <FederationProvider>
    <WorkbenchContext.Provider value={contextValue}>
      <div
        className={`workbench width-${readingWidth} ${
          sidebarCollapsed ? 'sidebar-collapsed' : ''
        }`}
        data-section={activeSectionState}
        style={{ ['--shelf-width' as string]: `${sidebarWidth}px` }}
      >
        <nav className="rail" aria-label="主导航">
          <div className="rail-brand" title="SIDERA 工作台">
            <img src="/icons/sidera-icon.svg" alt="SIDERA" />
          </div>
          <div className="rail-nav">
            {SECTION_ITEMS.map((item) => (
              <button
                key={item.id}
                type="button"
                className={`rail-btn ${activeSectionState === item.id ? 'active' : ''}`}
                aria-label={item.label}
                aria-current={activeSectionState === item.id ? 'page' : undefined}
                title={`${item.label} · ${item.hint}`}
                onClick={() => setActiveSection(item.id)}
              >
                {sectionIcon(item.id)}
                <span className="rail-label">{item.label}</span>
                {item.id === 'task-space' && taskBadgeCount > 0 ? (
                  <span className="badge-count">{taskBadgeCount > 99 ? '99+' : taskBadgeCount}</span>
                ) : null}
              </button>
            ))}
          </div>
          <div className="rail-bottom">
            <button
              type="button"
              className={`rail-btn ${federationModalOpen ? 'active' : ''}`}
              aria-label="多机互联"
              title="多机互联 · 添加另一台机器"
              onClick={() => setFederationModalOpen(true)}
            >
              <Network size={18} aria-hidden="true" />
              <span className="rail-label">多机互联</span>
            </button>
            <button
              type="button"
              className="rail-btn"
              aria-label="手机远程连接"
              title="手机远程连接"
              onClick={() => setRemoteModalOpen(true)}
            >
              <Smartphone size={18} aria-hidden="true" />
              <span className="rail-label">远程</span>
              {status.remoteEnabled || status.devices.length > 0 ? (
                <span className="rail-indicator" aria-hidden="true" />
              ) : null}
            </button>
            {status.authMode === 'remote_device' ? (
              <button
                type="button"
                className="rail-btn"
                aria-label="退出此远程设备"
                title="退出此远程设备"
                onClick={() => void logoutRemoteDevice()}
              >
                <LogOut size={18} aria-hidden="true" />
                <span className="rail-label">退出</span>
              </button>
            ) : null}
            <button
              type="button"
              className="rail-btn"
              aria-label="命令面板"
              title="命令面板 (⌘/Ctrl+K)"
              onClick={() => setCommandOpen(true)}
            >
              <Command size={18} aria-hidden="true" />
              <span className="rail-label">命令</span>
            </button>
            <button
              type="button"
              className={`rail-btn ${appearanceOpen ? 'active' : ''}`}
              aria-label="外观与阅读宽度"
              title="外观与阅读宽度"
              onClick={() => setAppearanceOpen((previous) => !previous)}
            >
              <Palette size={18} aria-hidden="true" />
              <span className="rail-label">外观</span>
            </button>
          </div>
        </nav>

        <main className="workbench-body">
          {activeSectionState === 'chats' ? (
            <ChatsPanel authMode={status.authMode} openCreateNonce={chatCreateNonce} />
          ) : null}
          {activeSectionState === 'task-space' ? (
            <TaskSpacePanel authMode={status.authMode} openCreateNonce={taskCreateNonce} />
          ) : null}
          {activeSectionState === 'roles' ? <RolesPanel prefill={roleCreateRequest} /> : null}
          {activeSectionState === 'runtimes' ? <RuntimesPanel authMode={status.authMode} /> : null}
          {activeSectionState === 'connections' ? (
            <ConnectionsPanel authMode={status.authMode} />
          ) : null}
          {activeSectionState === 'skills' ? <SkillsPanel authMode={status.authMode} /> : null}
        </main>

        {appearanceOpen ? (
          <div
            ref={appearanceRef}
            className="appearance-popover"
            role="dialog"
            aria-label="外观与阅读宽度"
          >
            <div className="appearance-section">
              <span>主题</span>
              <div className="segmented" role="group" aria-label="主题选择">
                {(
                  [
                    ['light', '浅色', Sun],
                    ['dark', '深色', Moon],
                    ['system', '系统', Monitor]
                  ] as const
                ).map(([value, label, Icon]) => (
                  <button
                    key={value}
                    type="button"
                    className={`segment ${themePreference === value ? 'active' : ''}`}
                    aria-pressed={themePreference === value}
                    onClick={() => setThemePreference(value)}
                  >
                    <Icon size={13} aria-hidden="true" /> {label}
                  </button>
                ))}
              </div>
            </div>
            <div className="appearance-section">
              <span>阅读宽度</span>
              <div className="segmented" role="group" aria-label="阅读宽度选择">
                {(
                  [
                    ['standard', '标准'],
                    ['wide', '宽幅'],
                    ['full', '全宽']
                  ] as const
                ).map(([value, label]) => (
                  <button
                    key={value}
                    type="button"
                    className={`segment ${readingWidth === value ? 'active' : ''}`}
                    aria-pressed={readingWidth === value}
                    onClick={() => setReadingWidth(value)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
            <div className="row between">
              <span className="small muted">快捷键：⌘/Ctrl + K</span>
              <button
                type="button"
                className="btn ghost sm"
                onClick={() => setAppearanceOpen(false)}
              >
                完成
              </button>
            </div>
          </div>
        ) : null}

        {remoteModalOpen ? (
          <RemoteAccessModal
            status={status}
            authMode={status.authMode}
            onClose={() => setRemoteModalOpen(false)}
            onStatusChange={(next) => setStatus(next)}
          />
        ) : null}

        <PeerMachineModal
          open={federationModalOpen}
          authMode={status.authMode}
          onClose={() => setFederationModalOpen(false)}
        />

        <Modal
          open={commandOpen}
          title="命令面板"
          onClose={() => setCommandOpen(false)}
          width={560}
        >
          <div className="command-card">
            <div className="command-input-row">
              <Command size={15} aria-hidden="true" />
              <input
                ref={commandInputRef}
                aria-label="搜索命令"
                placeholder="输入命令或面板名称…"
                value={commandQuery}
                onChange={(event) => {
                  setCommandQuery(event.target.value);
                  setCommandIndex(0);
                }}
                onKeyDown={(event) => {
                  if (event.key === 'ArrowDown') {
                    event.preventDefault();
                    setCommandIndex((index) =>
                      filteredCommands.length === 0 ? 0 : (index + 1) % filteredCommands.length
                    );
                  } else if (event.key === 'ArrowUp') {
                    event.preventDefault();
                    setCommandIndex((index) =>
                      filteredCommands.length === 0
                        ? 0
                        : (index - 1 + filteredCommands.length) % filteredCommands.length
                    );
                  } else if (event.key === 'Enter') {
                    event.preventDefault();
                    if (activeCommand) {
                      activeCommand.run();
                      setCommandOpen(false);
                    }
                  } else if (event.key === 'Escape') {
                    event.preventDefault();
                    setCommandOpen(false);
                  }
                }}
              />
            </div>
            <div className="command-list" role="listbox" aria-label="命令列表">
              {filteredCommands.length === 0 ? (
                <span className="small muted">没有匹配的命令</span>
              ) : (
                filteredCommands.map((item, index) => (
                  <button
                    key={item.id}
                    type="button"
                    role="option"
                    aria-selected={activeCommand?.id === item.id}
                    className={`command-item ${index === commandIndex ? 'active' : ''}`}
                    onMouseEnter={() => setCommandIndex(index)}
                    onClick={() => {
                      item.run();
                      setCommandOpen(false);
                    }}
                  >
                    {item.icon}
                    <span>{item.label}</span>
                    <small>{item.hint}</small>
                  </button>
                ))
              )}
            </div>
            <div className="field-hint">
              ↑↓ 选择 · Enter 执行 · Esc 关闭（支持键盘全局 ⌘/Ctrl+K 唤起）
            </div>
          </div>
        </Modal>

        <TransferDock />
        <NoticeHost />
        <ConfirmHost />
        <ContextMenuHost />
      </div>
    </WorkbenchContext.Provider>
    </FederationProvider>
  );
}

export default WorkbenchShell;
