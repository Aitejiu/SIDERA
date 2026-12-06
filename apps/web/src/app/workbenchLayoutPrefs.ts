import { setGlobalRuntimeTheme } from '../features/runtimes/runtimeCatalog.js';

export type WorkbenchTheme = 'light' | 'dark' | 'system';
export type WorkbenchFrameStyle = 'flush' | 'islands';
export type WorkbenchChatWidth = 'standard' | 'wide' | 'full';
export type WorkbenchSidebarGrouping = 'by-project' | 'by-agent' | 'recent';
export type WorkbenchRightPanelLayout = 'tabs' | 'split-terminal';

export interface WorkbenchLayoutPrefs {
  readonly theme: WorkbenchTheme;
  readonly frameStyle: WorkbenchFrameStyle;
  readonly chatWidth: WorkbenchChatWidth;
  readonly sidebarGrouping: WorkbenchSidebarGrouping;
  readonly globalSidebarCollapsed: boolean;
  readonly leftSidebarOpen: boolean;
  readonly leftSidebarWidth: number;
  readonly rightPanelWidth: number;
  readonly rightPanelLayout: WorkbenchRightPanelLayout;
  readonly rightTerminalRatio: number;
}

export const WORKBENCH_LAYOUT_PREFS_STORAGE_KEY = 'workbench.layout-prefs.v1';

export const GLOBAL_SIDEBAR_EXPANDED_WIDTH = 188;
export const GLOBAL_SIDEBAR_COLLAPSED_WIDTH = 52;
export const CHAT_LEFT_MINI_RAIL_WIDTH = 44;
export const CHAT_RIGHT_MINI_RAIL_WIDTH = 40;

export const LEFT_SIDEBAR_WIDTH_MIN = 210;
export const LEFT_SIDEBAR_WIDTH_MAX = 360;
export const LEFT_SIDEBAR_WIDTH_DEFAULT = 256;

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
  sidebarGrouping: 'by-project',
  globalSidebarCollapsed: false,
  leftSidebarOpen: true,
  leftSidebarWidth: LEFT_SIDEBAR_WIDTH_DEFAULT,
  rightPanelWidth: RIGHT_PANEL_WIDTH_DEFAULT,
  rightPanelLayout: 'tabs',
  rightTerminalRatio: RIGHT_TERMINAL_RATIO_DEFAULT
});

const THEMES: ReadonlySet<string> = new Set(['light', 'dark', 'system']);
const FRAME_STYLES: ReadonlySet<string> = new Set(['flush', 'islands']);
const CHAT_WIDTHS: ReadonlySet<string> = new Set(['standard', 'wide', 'full']);
const SIDEBAR_GROUPINGS: ReadonlySet<string> = new Set([
  'by-project',
  'by-agent',
  'recent'
]);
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

export interface ResolveWorkbenchWidthsInput {
  readonly viewportWidth: number;
  readonly globalRailWidth?: number;
  readonly miniRailAllowance?: number;
  readonly leftDocked: boolean;
  readonly rightDocked: boolean;
  readonly preferredLeft: number;
  readonly preferredRight: number;
  readonly frameStyle: WorkbenchFrameStyle;
}

export interface EffectiveWorkbenchWidths {
  readonly leftWidth: number;
  readonly rightWidth: number;
  readonly maxLeft: number;
  readonly maxRight: number;
}

export function resolveEffectiveWorkbenchWidths(
  input: ResolveWorkbenchWidthsInput
): EffectiveWorkbenchWidths {
  const preferredLeft = clampInteger(
    input.preferredLeft,
    LEFT_SIDEBAR_WIDTH_MIN,
    LEFT_SIDEBAR_WIDTH_MAX,
    LEFT_SIDEBAR_WIDTH_DEFAULT
  );
  const preferredRight = clampInteger(
    input.preferredRight,
    RIGHT_PANEL_WIDTH_MIN,
    RIGHT_PANEL_WIDTH_MAX,
    RIGHT_PANEL_WIDTH_DEFAULT
  );

  if (!Number.isFinite(input.viewportWidth) || input.viewportWidth <= 0) {
    return {
      leftWidth: preferredLeft,
      rightWidth: preferredRight,
      maxLeft: LEFT_SIDEBAR_WIDTH_MAX,
      maxRight: RIGHT_PANEL_WIDTH_MAX
    };
  }

  const chromeAllowance = input.frameStyle === 'islands' ? 28 : 8;
  const sideBudget = Math.max(
    0,
    Math.floor(input.viewportWidth) -
      (input.globalRailWidth ?? 0) -
      (input.miniRailAllowance ?? 0) -
      MIN_CENTER_STAGE_WIDTH -
      chromeAllowance
  );

  if (input.leftDocked && input.rightDocked) {
    let leftWidth = preferredLeft;
    let rightWidth = preferredRight;
    if (leftWidth + rightWidth > sideBudget) {
      const leftUpperWhenDual = Math.max(
        LEFT_SIDEBAR_WIDTH_MIN,
        Math.min(LEFT_SIDEBAR_WIDTH_MAX, sideBudget - RIGHT_PANEL_WIDTH_MIN)
      );
      leftWidth = clampInteger(
        preferredLeft,
        LEFT_SIDEBAR_WIDTH_MIN,
        leftUpperWhenDual,
        LEFT_SIDEBAR_WIDTH_MIN
      );
      const rightUpperWhenDual = Math.max(
        RIGHT_PANEL_WIDTH_MIN,
        Math.min(RIGHT_PANEL_WIDTH_MAX, sideBudget - leftWidth)
      );
      rightWidth = clampInteger(
        preferredRight,
        RIGHT_PANEL_WIDTH_MIN,
        rightUpperWhenDual,
        RIGHT_PANEL_WIDTH_MIN
      );
    }
    const maxLeft = Math.max(
      LEFT_SIDEBAR_WIDTH_MIN,
      Math.min(LEFT_SIDEBAR_WIDTH_MAX, sideBudget - rightWidth)
    );
    const maxRight = Math.max(
      RIGHT_PANEL_WIDTH_MIN,
      Math.min(RIGHT_PANEL_WIDTH_MAX, sideBudget - leftWidth)
    );
    return { leftWidth, rightWidth, maxLeft, maxRight };
  }

  if (input.leftDocked) {
    const maxLeft = Math.max(
      LEFT_SIDEBAR_WIDTH_MIN,
      Math.min(LEFT_SIDEBAR_WIDTH_MAX, sideBudget)
    );
    const leftWidth = clampInteger(
      preferredLeft,
      LEFT_SIDEBAR_WIDTH_MIN,
      maxLeft,
      LEFT_SIDEBAR_WIDTH_MIN
    );
    return {
      leftWidth,
      rightWidth: preferredRight,
      maxLeft,
      maxRight: RIGHT_PANEL_WIDTH_MAX
    };
  }

  if (input.rightDocked) {
    const maxRight = Math.max(
      RIGHT_PANEL_WIDTH_MIN,
      Math.min(RIGHT_PANEL_WIDTH_MAX, sideBudget)
    );
    const rightWidth = clampInteger(
      preferredRight,
      RIGHT_PANEL_WIDTH_MIN,
      maxRight,
      RIGHT_PANEL_WIDTH_MIN
    );
    return {
      leftWidth: preferredLeft,
      rightWidth,
      maxLeft: LEFT_SIDEBAR_WIDTH_MAX,
      maxRight
    };
  }

  return {
    leftWidth: preferredLeft,
    rightWidth: preferredRight,
    maxLeft: LEFT_SIDEBAR_WIDTH_MAX,
    maxRight: RIGHT_PANEL_WIDTH_MAX
  };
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
  const globalSidebarCollapsed =
    typeof record.globalSidebarCollapsed === 'boolean'
      ? record.globalSidebarCollapsed
      : DEFAULT_WORKBENCH_LAYOUT_PREFS.globalSidebarCollapsed;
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
    globalSidebarCollapsed,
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
): WorkbenchLayoutPrefs {
  const normalized = normalizeWorkbenchLayoutPrefs(prefs);
  try {
    const store = storage ?? (typeof window !== 'undefined' ? window.localStorage : null);
    if (!store) return normalized;
    store.setItem(WORKBENCH_LAYOUT_PREFS_STORAGE_KEY, JSON.stringify(normalized));
  } catch {
    // Storage may be unavailable in restricted or private browser profiles.
  }
  return normalized;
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
      return '800px';
    case 'wide':
      return '960px';
    case 'full':
      return '100%';
  }
}

export function applyWorkbenchLayoutPrefsToDocument(
  prefs: WorkbenchLayoutPrefs,
  doc?: Document | null,
  prefersDark?: boolean,
  effectiveWidths?: Pick<EffectiveWorkbenchWidths, 'leftWidth' | 'rightWidth'>
): 'light' | 'dark' {
  const resolvedTheme = resolveWorkbenchTheme(prefs.theme, prefersDark);
  setGlobalRuntimeTheme(resolvedTheme);
  const targetDoc = doc ?? (typeof document !== 'undefined' ? document : null);
  if (!targetDoc) return resolvedTheme;

  const root = targetDoc.documentElement;
  root.dataset.theme = resolvedTheme;
  root.dataset.frameStyle = prefs.frameStyle;
  root.dataset.chatWidth = prefs.chatWidth;
  root.dataset.globalSidebarCollapsed = prefs.globalSidebarCollapsed ? 'true' : 'false';
  root.style.colorScheme = resolvedTheme;
  root.style.removeProperty('background-color');
  root.style.setProperty(
    '--global-sidebar-width',
    `${prefs.globalSidebarCollapsed ? GLOBAL_SIDEBAR_COLLAPSED_WIDTH : GLOBAL_SIDEBAR_EXPANDED_WIDTH}px`
  );
  root.style.setProperty(
    '--left-sidebar-width',
    `${effectiveWidths?.leftWidth ?? prefs.leftSidebarWidth}px`
  );
  root.style.setProperty(
    '--right-panel-width',
    `${effectiveWidths?.rightWidth ?? prefs.rightPanelWidth}px`
  );
  root.style.setProperty('--chat-measure-max', resolveChatMeasureMax(prefs.chatWidth));
  root.style.setProperty('--right-terminal-ratio', `${prefs.rightTerminalRatio}`);

  const colorSchemeMeta = targetDoc.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
  if (colorSchemeMeta) {
    colorSchemeMeta.content = resolvedTheme;
  }

  return resolvedTheme;
}
