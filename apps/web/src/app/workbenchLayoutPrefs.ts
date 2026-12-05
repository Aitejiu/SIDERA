export type WorkbenchTheme = 'light' | 'dark' | 'system';
export type WorkbenchFrameStyle = 'flush' | 'islands';
export type WorkbenchChatWidth = 'standard' | 'wide' | 'full';
export type WorkbenchSidebarGrouping = 'by-agent' | 'recent';
export type WorkbenchRightPanelLayout = 'tabs' | 'split-terminal';

export interface WorkbenchLayoutPrefs {
  readonly theme: WorkbenchTheme;
  readonly frameStyle: WorkbenchFrameStyle;
  readonly chatWidth: WorkbenchChatWidth;
  readonly sidebarGrouping: WorkbenchSidebarGrouping;
  readonly leftSidebarOpen: boolean;
  readonly leftSidebarWidth: number;
  readonly rightPanelWidth: number;
  readonly rightPanelLayout: WorkbenchRightPanelLayout;
  readonly rightTerminalRatio: number;
}

export const WORKBENCH_LAYOUT_PREFS_STORAGE_KEY = 'workbench.layout-prefs.v1';

export const LEFT_SIDEBAR_WIDTH_MIN = 210;
export const LEFT_SIDEBAR_WIDTH_MAX = 380;
export const LEFT_SIDEBAR_WIDTH_DEFAULT = 264;

export const RIGHT_PANEL_WIDTH_MIN = 260;
export const RIGHT_PANEL_WIDTH_MAX = 560;
export const RIGHT_PANEL_WIDTH_DEFAULT = 324;

export const RIGHT_TERMINAL_RATIO_MIN = 0.25;
export const RIGHT_TERMINAL_RATIO_MAX = 0.75;
export const RIGHT_TERMINAL_RATIO_DEFAULT = 0.42;

export const MIN_CENTER_STAGE_WIDTH = 380;

export const DEFAULT_WORKBENCH_LAYOUT_PREFS: WorkbenchLayoutPrefs = Object.freeze({
  theme: 'light',
  frameStyle: 'flush',
  chatWidth: 'standard',
  sidebarGrouping: 'by-agent',
  leftSidebarOpen: true,
  leftSidebarWidth: LEFT_SIDEBAR_WIDTH_DEFAULT,
  rightPanelWidth: RIGHT_PANEL_WIDTH_DEFAULT,
  rightPanelLayout: 'tabs',
  rightTerminalRatio: RIGHT_TERMINAL_RATIO_DEFAULT
});

const THEMES: ReadonlySet<string> = new Set(['light', 'dark', 'system']);
const FRAME_STYLES: ReadonlySet<string> = new Set(['flush', 'islands']);
const CHAT_WIDTHS: ReadonlySet<string> = new Set(['standard', 'wide', 'full']);
const SIDEBAR_GROUPINGS: ReadonlySet<string> = new Set(['by-agent', 'recent']);
const RIGHT_PANEL_LAYOUTS: ReadonlySet<string> = new Set(['tabs', 'split-terminal']);

function clampInteger(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

function clampRatio(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const clamped = Math.min(max, Math.max(min, value));
  return Math.round(clamped * 100) / 100;
}

export function clampLeftSidebarWidth(width: number, viewportWidth?: number): number {
  const safeMax =
    viewportWidth !== undefined && Number.isFinite(viewportWidth) && viewportWidth >= 960
      ? Math.max(
          LEFT_SIDEBAR_WIDTH_MIN,
          Math.min(LEFT_SIDEBAR_WIDTH_MAX, Math.floor(viewportWidth - MIN_CENTER_STAGE_WIDTH - 16))
        )
      : LEFT_SIDEBAR_WIDTH_MAX;
  return clampInteger(width, LEFT_SIDEBAR_WIDTH_MIN, safeMax, LEFT_SIDEBAR_WIDTH_DEFAULT);
}

export function clampRightPanelWidth(width: number, viewportWidth?: number): number {
  const safeMax =
    viewportWidth !== undefined && Number.isFinite(viewportWidth) && viewportWidth >= 1120
      ? Math.max(
          RIGHT_PANEL_WIDTH_MIN,
          Math.min(RIGHT_PANEL_WIDTH_MAX, Math.floor(viewportWidth - MIN_CENTER_STAGE_WIDTH - 240))
        )
      : RIGHT_PANEL_WIDTH_MAX;
  return clampInteger(width, RIGHT_PANEL_WIDTH_MIN, safeMax, RIGHT_PANEL_WIDTH_DEFAULT);
}

export function normalizeWorkbenchLayoutPrefs(raw: unknown): WorkbenchLayoutPrefs {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return DEFAULT_WORKBENCH_LAYOUT_PREFS;
  }
  const record = raw as Record<string, unknown>;
  const theme =
    typeof record.theme === 'string' && THEMES.has(record.theme)
      ? (record.theme as WorkbenchTheme)
      : DEFAULT_WORKBENCH_LAYOUT_PREFS.theme;
  const frameStyle =
    typeof record.frameStyle === 'string' && FRAME_STYLES.has(record.frameStyle)
      ? (record.frameStyle as WorkbenchFrameStyle)
      : DEFAULT_WORKBENCH_LAYOUT_PREFS.frameStyle;
  const chatWidth =
    typeof record.chatWidth === 'string' && CHAT_WIDTHS.has(record.chatWidth)
      ? (record.chatWidth as WorkbenchChatWidth)
      : DEFAULT_WORKBENCH_LAYOUT_PREFS.chatWidth;
  const sidebarGrouping =
    typeof record.sidebarGrouping === 'string' && SIDEBAR_GROUPINGS.has(record.sidebarGrouping)
      ? (record.sidebarGrouping as WorkbenchSidebarGrouping)
      : DEFAULT_WORKBENCH_LAYOUT_PREFS.sidebarGrouping;
  const leftSidebarOpen =
    typeof record.leftSidebarOpen === 'boolean'
      ? record.leftSidebarOpen
      : DEFAULT_WORKBENCH_LAYOUT_PREFS.leftSidebarOpen;
  const leftSidebarWidth = clampInteger(
    record.leftSidebarWidth,
    LEFT_SIDEBAR_WIDTH_MIN,
    LEFT_SIDEBAR_WIDTH_MAX,
    LEFT_SIDEBAR_WIDTH_DEFAULT
  );
  const rightPanelWidth = clampInteger(
    record.rightPanelWidth,
    RIGHT_PANEL_WIDTH_MIN,
    RIGHT_PANEL_WIDTH_MAX,
    RIGHT_PANEL_WIDTH_DEFAULT
  );
  const rightPanelLayout =
    typeof record.rightPanelLayout === 'string' && RIGHT_PANEL_LAYOUTS.has(record.rightPanelLayout)
      ? (record.rightPanelLayout as WorkbenchRightPanelLayout)
      : DEFAULT_WORKBENCH_LAYOUT_PREFS.rightPanelLayout;
  const rightTerminalRatio = clampRatio(
    record.rightTerminalRatio,
    RIGHT_TERMINAL_RATIO_MIN,
    RIGHT_TERMINAL_RATIO_MAX,
    RIGHT_TERMINAL_RATIO_DEFAULT
  );

  return {
    theme,
    frameStyle,
    chatWidth,
    sidebarGrouping,
    leftSidebarOpen,
    leftSidebarWidth,
    rightPanelWidth,
    rightPanelLayout,
    rightTerminalRatio
  };
}

export function loadWorkbenchLayoutPrefs(
  storage?: Pick<Storage, 'getItem'> | null
): WorkbenchLayoutPrefs {
  try {
    const store = storage ?? (typeof window !== 'undefined' ? window.localStorage : null);
    if (!store) return DEFAULT_WORKBENCH_LAYOUT_PREFS;
    const raw = store.getItem(WORKBENCH_LAYOUT_PREFS_STORAGE_KEY);
    if (raw === null || raw.trim() === '') return DEFAULT_WORKBENCH_LAYOUT_PREFS;
    return normalizeWorkbenchLayoutPrefs(JSON.parse(raw));
  } catch {
    return DEFAULT_WORKBENCH_LAYOUT_PREFS;
  }
}

export function saveWorkbenchLayoutPrefs(
  prefs: WorkbenchLayoutPrefs,
  storage?: Pick<Storage, 'setItem'> | null
): void {
  try {
    const store = storage ?? (typeof window !== 'undefined' ? window.localStorage : null);
    if (!store) return;
    store.setItem(WORKBENCH_LAYOUT_PREFS_STORAGE_KEY, JSON.stringify(normalizeWorkbenchLayoutPrefs(prefs)));
  } catch {
    // Storage may be unavailable in restricted or private browser profiles.
  }
}

export function resolveWorkbenchTheme(
  theme: WorkbenchTheme,
  prefersDark?: boolean
): 'light' | 'dark' {
  if (theme === 'light' || theme === 'dark') return theme;
  if (prefersDark !== undefined) return prefersDark ? 'dark' : 'light';
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  return 'light';
}

export function resolveChatMeasureMax(chatWidth: WorkbenchChatWidth): string {
  switch (chatWidth) {
    case 'standard':
      return '768px';
    case 'wide':
      return '960px';
    case 'full':
      return '100%';
  }
}

export function applyWorkbenchLayoutPrefsToDocument(
  prefs: WorkbenchLayoutPrefs,
  doc?: Document | null,
  prefersDark?: boolean
): 'light' | 'dark' {
  const resolvedTheme = resolveWorkbenchTheme(prefs.theme, prefersDark);
  const targetDoc = doc ?? (typeof document !== 'undefined' ? document : null);
  if (!targetDoc) return resolvedTheme;

  const root = targetDoc.documentElement;
  root.dataset.theme = resolvedTheme;
  root.dataset.frameStyle = prefs.frameStyle;
  root.dataset.chatWidth = prefs.chatWidth;
  root.style.colorScheme = resolvedTheme;
  root.style.setProperty('--left-sidebar-width', `${prefs.leftSidebarWidth}px`);
  root.style.setProperty('--right-panel-width', `${prefs.rightPanelWidth}px`);
  root.style.setProperty('--chat-measure-max', resolveChatMeasureMax(prefs.chatWidth));
  root.style.setProperty('--right-terminal-ratio', `${prefs.rightTerminalRatio}`);

  const colorSchemeMeta = targetDoc.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
  if (colorSchemeMeta) {
    colorSchemeMeta.content = resolvedTheme;
  }

  return resolvedTheme;
}
