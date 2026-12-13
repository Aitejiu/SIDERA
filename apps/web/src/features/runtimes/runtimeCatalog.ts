import type {
  CredentialSummary,
  RoleSummary,
  RuntimeBrandInfo,
  RuntimeConfigSummary,
  RuntimeInstallation
} from '../chat/types.js';

export interface RuntimeKindMeta {
  readonly kind: string;
  readonly displayName: string;
  readonly shortBadge: string;
  readonly primaryCommand: string;
  readonly credentialManagement: 'native' | 'external';
}

interface RuntimeKindSpec {
  readonly displayName: string;
  readonly shortBadge: string;
  readonly primaryCommand?: string;
  readonly credentialManagement: 'native' | 'external';
}

const RUNTIME_KIND_SPECS: Readonly<Record<string, RuntimeKindSpec>> = {
  opencode: {
    displayName: 'OpenCode',
    shortBadge: 'OC',
    credentialManagement: 'native'
  },
  codex: {
    displayName: 'Codex CLI',
    shortBadge: 'CX',
    credentialManagement: 'native'
  },
  claude: {
    displayName: 'Claude Code',
    shortBadge: 'CC',
    credentialManagement: 'native'
  },
  pi: {
    displayName: 'Pi coding agent',
    shortBadge: 'PI',
    credentialManagement: 'native'
  },
  antigravity: {
    displayName: 'Antigravity',
    shortBadge: 'AG',
    primaryCommand: 'agy',
    credentialManagement: 'native'
  },
  kimi: {
    displayName: 'Kimi Code',
    shortBadge: 'KM',
    credentialManagement: 'native'
  },
  grok: {
    displayName: 'Grok CLI',
    shortBadge: 'GK',
    credentialManagement: 'native'
  },
  qwen: {
    displayName: 'Qwen Code',
    shortBadge: 'QW',
    credentialManagement: 'native'
  },
  dsh: {
    displayName: 'DeepSeek CLI (dsh)',
    shortBadge: 'DS',
    credentialManagement: 'external'
  },
  factory: {
    displayName: 'Factory Droid',
    shortBadge: 'FD',
    primaryCommand: 'droid',
    credentialManagement: 'native'
  },
  qoder: {
    displayName: 'Qoder CLI',
    shortBadge: 'QD',
    primaryCommand: 'qodercli',
    credentialManagement: 'native'
  },
  codebuddy: {
    displayName: 'CodeBuddy',
    shortBadge: 'CB',
    credentialManagement: 'native'
  },
  devin: {
    displayName: 'Devin CLI',
    shortBadge: 'DV',
    credentialManagement: 'native'
  },
  bottega: {
    displayName: 'Bottega',
    shortBadge: 'BT',
    credentialManagement: 'external'
  }
};

export const RUNTIME_KINDS: readonly RuntimeKindMeta[] = Object.entries(
  RUNTIME_KIND_SPECS
).map(([kind, spec]) => ({
  kind,
  displayName: spec.displayName,
  shortBadge: spec.shortBadge,
  primaryCommand: spec.primaryCommand ?? kind,
  credentialManagement: spec.credentialManagement
}));

export const DEFAULT_RUNTIME_KIND: string = RUNTIME_KINDS[0]!.kind;

const META_BY_KIND = new Map<string, RuntimeKindMeta>(
  RUNTIME_KINDS.map((entry) => [entry.kind, entry])
);

const DEFAULT_KIND_PROVIDER_GO = `${DEFAULT_RUNTIME_KIND}-go`;

const PI_AND_BOTTEGA_PROVIDERS: readonly string[] = [
  'anthropic',
  'github-copilot',
  'ant-ling',
  'qwen-token-plan',
  'qwen-token-plan-cn',
  'qwen-token-plan-individual',
  'qwen-token-plan-individual-cn',
  'openai',
  'azure',
  'nvidia',
  'deepseek',
  'google',
  'gemini',
  'google-vertex',
  'groq',
  'cerebras',
  'xai',
  'grok',
  'typesafe',
  'radius',
  'openrouter',
  'vercel-ai-gateway',
  'zai',
  'zai-coding-cn',
  'mistral',
  'minimax',
  'minimax-cn',
  'moonshotai',
  'moonshot',
  'huggingface',
  'fireworks',
  'together',
  'togetherai',
  'baseten',
  DEFAULT_RUNTIME_KIND,
  DEFAULT_KIND_PROVIDER_GO,
  'kimi-coding',
  'meta',
  'cloudflare-workers-ai',
  'xiaomi',
  'xiaomi-token-plan-cn',
  'xiaomi-token-plan-ams',
  'xiaomi-token-plan-sgp',
  'amazon-bedrock'
];

// Mirrors the backend OAR credentials.env secret provider mappings + aliases.
const SIDERA_CREDENTIAL_PROVIDERS: ReadonlyMap<string, ReadonlySet<string>> = new Map(
  Object.entries({
    opencode: [
      DEFAULT_RUNTIME_KIND,
      DEFAULT_KIND_PROVIDER_GO,
      'openai',
      'anthropic',
      'google',
      'gemini',
      'openrouter',
      'deepseek',
      'xai',
      'grok',
      'groq',
      'mistral',
      'cerebras',
      'together',
      'togetherai',
      'azure',
      'amazon-bedrock'
    ],
    codex: ['openai'],
    claude: ['anthropic', 'amazon-bedrock', 'azure-foundry'],
    pi: PI_AND_BOTTEGA_PROVIDERS,
    antigravity: ['google', 'gemini'],
    kimi: ['kimi'],
    grok: ['xai', 'grok'],
    qwen: [
      'openai',
      'anthropic',
      'gemini',
      'google',
      'bailian',
      'openrouter',
      'requesty',
      'dashscope',
      'qwen',
      'qwencloud',
      'moonshot',
      'moonshotai',
      'idealab',
      'modelscope',
      'minimax',
      'zai',
      'deepseek',
      'xai',
      'grok'
    ],
    dsh: ['deepseek'],
    factory: ['factory'],
    qoder: ['qoder'],
    codebuddy: ['codebuddy'],
    devin: ['devin'],
    bottega: PI_AND_BOTTEGA_PROVIDERS
  }).map(([kind, providers]) => [kind, new Set(providers)])
);

export function runtimeDisplayName(kind: string, brand?: RuntimeBrandInfo): string {
  const resolved = brand ?? getGlobalRuntimeBrand(kind);
  const catalogName = META_BY_KIND.get(kind)?.displayName;
  if (resolved?.name && resolved.name.trim() !== '') {
    if (kind === 'codex' && resolved.name.toLowerCase() === 'codex') return 'Codex CLI';
    if (kind === 'pi' && resolved.name.toLowerCase() === 'pi') return 'Pi coding agent';
    return resolved.name;
  }
  return catalogName ?? kind;
}

export function runtimeShortBadge(kind: string, brand?: RuntimeBrandInfo): string {
  const known = META_BY_KIND.get(kind)?.shortBadge;
  if (known) return known;
  const resolved = brand ?? getGlobalRuntimeBrand(kind);
  const source = (resolved?.name || kind).replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  return source.slice(0, 2) || 'RT';
}

let globalRuntimeBrands: Readonly<Record<string, RuntimeBrandInfo>> = {};
let runtimeBrandTheme: 'light' | 'dark' =
  typeof document !== 'undefined' && document.documentElement?.dataset?.theme === 'dark'
    ? 'dark'
    : 'light';
const runtimeBrandListeners = new Set<() => void>();
let runtimeBrandSnapshot = {
  brands: globalRuntimeBrands,
  theme: runtimeBrandTheme,
  version: 0
};

function emitRuntimeBrandStore(): void {
  runtimeBrandSnapshot = {
    brands: globalRuntimeBrands,
    theme: runtimeBrandTheme,
    version: runtimeBrandSnapshot.version + 1
  };
  for (const listener of runtimeBrandListeners) listener();
}

/**
 * Installs the official CLI brand catalog fetched from `GET /api/runtime-brands`.
 * Kept module-level so every existing `RuntimeBrandIcon` call site upgrades
 * without threading new props through the whole app. Failure to load simply
 * leaves the short badge fallback in place.
 */
export function setGlobalRuntimeBrands(
  brands: Readonly<Record<string, RuntimeBrandInfo>>
): void {
  globalRuntimeBrands = brands;
  emitRuntimeBrandStore();
}

export function getGlobalRuntimeBrand(kind: string): RuntimeBrandInfo | undefined {
  return globalRuntimeBrands[kind] ?? globalRuntimeBrands[kind.trim().toLowerCase()];
}

export function setGlobalRuntimeTheme(theme: 'light' | 'dark'): void {
  if (runtimeBrandTheme === theme) return;
  runtimeBrandTheme = theme;
  emitRuntimeBrandStore();
}

export function subscribeRuntimeBrandStore(listener: () => void): () => void {
  runtimeBrandListeners.add(listener);
  return () => {
    runtimeBrandListeners.delete(listener);
  };
}

export function getRuntimeBrandStoreSnapshot(): {
  readonly brands: Readonly<Record<string, RuntimeBrandInfo>>;
  readonly theme: 'light' | 'dark';
  readonly version: number;
} {
  return runtimeBrandSnapshot;
}

export function isExternalCredentialRuntime(kind: string): boolean {
  return META_BY_KIND.get(kind)?.credentialManagement === 'external';
}

export function supportsWorkbenchCredentialMode(kind: string, providerId?: string): boolean {
  const providers = SIDERA_CREDENTIAL_PROVIDERS.get(kind);
  if (providers === undefined) return true;
  if (providerId === undefined || providerId.trim() === '') {
    return providers.size > 0;
  }
  return providers.has(providerId.trim());
}

/**
 * Safely validates and normalizes a runtime brand SVG (raw markup or
 * `data:image/svg+xml,...` data URI returned by the runtime API)
 * into a sandboxed `data:image/svg+xml;utf8,...` image URI.
 * Never returns raw markup for `dangerouslySetInnerHTML`; browsers disable
 * scripts inside `<img src="data:image/svg+xml,...">`.
 * The theme-aware variant prefers the official light/dark SVG for the
 * current document theme and falls back to the neutral icon.
 */
export function brandIconDataUri(
  brand?: RuntimeBrandInfo,
  theme?: 'light' | 'dark',
  kind?: string
): string | null {
  const resolvedBrand = brand ?? (kind === undefined ? undefined : getGlobalRuntimeBrand(kind));
  const currentTheme = theme ?? runtimeBrandTheme;
  const raw =
    currentTheme === 'dark'
      ? resolvedBrand?.dark ?? resolvedBrand?.icons?.dark ?? resolvedBrand?.icon ?? null
      : resolvedBrand?.light ?? resolvedBrand?.icons?.light ?? resolvedBrand?.icon ?? null;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed === '') return null;

  let svgMarkup: string;
  const dataPrefix = /^data:image\/svg\+xml(?:;charset=utf-8|;utf8)?,/i.exec(trimmed);
  if (dataPrefix !== null) {
    const payload = trimmed.slice(dataPrefix[0].length);
    try {
      svgMarkup = decodeURIComponent(payload).trim();
    } catch {
      return null;
    }
  } else {
    svgMarkup = trimmed;
  }

  const normalized = svgMarkup.replace(/^<\?xml[^>]*\?>\s*/i, '').trim();
  if (!/^<svg\b/i.test(normalized) || !/<\/svg>\s*$/i.test(normalized)) {
    return null;
  }
  // Reject script tags, foreignObject, or inline event handlers defensively.
  if (/<script\b|<foreignObject\b|\bon[a-z]+\s*=/i.test(normalized)) {
    return null;
  }
  return `data:image/svg+xml;utf8,${encodeURIComponent(normalized)}`;
}

export function summarizeRuntimeCapabilities(runtime: RuntimeInstallation): string {
  const parts: string[] = [];
  const caps = runtime.capabilities;
  const execConstraints = caps.execution?.constraints ?? {};

  if (caps.move?.status === 'supported') {
    parts.push('支持跨目录原生续接');
  } else if (caps.move?.status === 'unsupported') {
    parts.push('仅同目录会话续接');
  }

  if (execConstraints.images === true) {
    parts.push('支持图片输入');
  } else if (execConstraints.images === false) {
    parts.push('不支持图片输入');
  }

  if (execConstraints.steer === true) {
    parts.push('支持中途引导 (Steer)');
  }

  if (caps.resources?.status === 'supported') {
    const transports = Array.isArray(caps.resources.constraints?.mcpTransports)
      ? (caps.resources.constraints.mcpTransports as unknown[]).filter(
          (item): item is string => typeof item === 'string'
        )
      : [];
    parts.push(
      transports.length > 0
        ? `按需技能与 MCP（${transports.join(' / ')}）`
        : '支持按需技能与 MCP 挂载'
    );
  } else if (caps.resources?.status === 'unsupported') {
    parts.push('不支持托管 MCP 挂载');
  }

  if (caps.approvals?.reasonCode === 'oar_noninteractive_permissions') {
    parts.push('非交互自动权限策略');
  } else if (caps.approvals?.status === 'supported') {
    parts.push('支持会话审批确认');
  }

  if (caps.interactiveTerminal?.status === 'supported') {
    parts.push('支持受管交互终端');
  }

  if (parts.length === 0) {
    return '能力以登记时探测为准，未提供的项不做猜测。';
  }
  return parts.join(' · ');
}

export function describeRuntimeImageCapability(
  runtime: RuntimeInstallation | undefined
): string {
  if (runtime === undefined) {
    return '支持文本与 PNG 图片附件；图片是否放行按当前智能体运行环境与模型模态自动核验。';
  }
  const execCap = runtime.capabilities.execution;
  const imagesConstraint = execCap?.constraints?.images;
  const displayName = runtimeDisplayName(runtime.kind, runtime.brand);

  if (imagesConstraint === false) {
    return `${displayName} 当前安装不支持图片输入；发送 PNG 将被安全拒绝并保留草稿。`;
  }
  if (runtime.kind === 'pi') {
    return `${displayName} 按所选模型原生模态动态核验 PNG 图片输入；文本模型将拒绝并保留草稿。`;
  }
  if (imagesConstraint === true) {
    return `${displayName} 支持 PNG 图片输入（如所选模型不支持视觉，发送前将提示并保留草稿）。`;
  }
  return `${displayName} 图片输入能力由运行时与所选模型模态动态校验。`;
}

export function formatCompactTokens(value: number): string {
  if (!Number.isFinite(value)) return '0';
  const abs = Math.abs(value);
  if (abs >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(2)}B`;
  if (abs >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (abs >= 10_000) return `${(value / 1_000).toFixed(1)}K`;
  return Math.round(value).toLocaleString();
}

export function formatUsdCost(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return '$0.00';
  if (usd < 0.0001) return '<$0.0001';
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  if (usd < 100) return `$${usd.toFixed(2)}`;
  return `$${usd.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  })}`;
}

/**
 * High-contrast, colorblind-friendly Magpie multi-model stacked chart palette.
 * Top 7 models receive distinct hues; remaining models collapse into "其他模型".
 */
export const MODEL_CHART_PALETTE: readonly string[] = [
  '#2563eb', // cobalt
  '#0d9488', // teal
  '#d97706', // amber
  '#7c3aed', // violet
  '#e11d48', // rose
  '#059669', // emerald
  '#ea580c'  // terracotta
];

export const MODEL_CHART_OTHER_COLOR = '#94a3b8';

export function buildModelColorMap(
  orderedModelKeys: readonly string[]
): ReadonlyMap<string, string> {
  const map = new Map<string, string>();
  const topLimit = MODEL_CHART_PALETTE.length;
  for (let i = 0; i < orderedModelKeys.length; i += 1) {
    const key = orderedModelKeys[i]!;
    map.set(key, i < topLimit ? MODEL_CHART_PALETTE[i]! : MODEL_CHART_OTHER_COLOR);
  }
  return map;
}

export function formatRatePercent(ratio: number | null | undefined, emptyText = '— / 未报告'): string {
  if (ratio === null || ratio === undefined || !Number.isFinite(ratio)) return emptyText;
  const clamped = Math.max(0, Math.min(1, ratio));
  return `${(clamped * 100).toFixed(1)}%`;
}

export function formatTimestampSafe(iso: string | undefined): string | null {
  if (!iso) return null;
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return null;
  return new Date(parsed).toLocaleString();
}

export interface RuntimeInstallationOrigin {
  readonly code:
    | 'desktop_app'
    | 'homebrew'
    | 'nvm'
    | 'fnm'
    | 'volta'
    | 'version_manager'
    | 'official'
    | 'user_local'
    | 'system'
    | 'custom';
  readonly label: string;
  /** Strictly mirrors backend packages/runtime/src/installations.ts installationOriginTier (3 > 2 > 1). */
  readonly tier: 1 | 2 | 3;
}

/**
 * Exact mirror of backend `installationOriginTier` for deterministic sorting
 * isomorphism, kept independent of the user-facing Chinese display label.
 */
export function installationOriginTier(executablePath: string): 1 | 2 | 3 {
  const normalized = executablePath.replace(/\\/g, '/');
  if (
    normalized.includes('.app/Contents/') ||
    normalized.startsWith('/Applications/') ||
    normalized.includes('/Application Support/Claude/')
  ) {
    return 1;
  }
  if (
    /\/(?:\.nvm|\.fnm|\.volta|\.asdf|\.mise|\.nodenv|\.n|\.npm-global|\.bun)\//.test(normalized) ||
    normalized.includes('/pnpm/') ||
    normalized.includes('/.local/share/pnpm/')
  ) {
    return 2;
  }
  return 3;
}

export function classifyInstallationOrigin(
  executablePath: string
): RuntimeInstallationOrigin {
  const normalized = executablePath.replace(/\\/g, '/');
  const tier = installationOriginTier(executablePath);

  if (
    normalized.includes('.app/Contents/') ||
    normalized.startsWith('/Applications/') ||
    normalized.startsWith('~/Applications/') ||
    /^\/(?:Users|home)\/[^/]+\/Applications\//.test(normalized) ||
    normalized.includes('/Application Support/Claude/')
  ) {
    return { code: 'desktop_app', label: '桌面应用内置', tier };
  }
  if (
    normalized.startsWith('/opt/homebrew/') ||
    normalized.startsWith('/usr/local/Cellar/') ||
    normalized.includes('/homebrew/') ||
    normalized.includes('linuxbrew')
  ) {
    return { code: 'homebrew', label: 'Homebrew', tier };
  }
  if (normalized.includes('/.nvm/')) {
    return { code: 'nvm', label: 'Node (nvm)', tier };
  }
  if (normalized.includes('/.fnm/') || normalized.includes('/fnm_multishells/')) {
    return { code: 'fnm', label: 'Node (fnm)', tier };
  }
  if (normalized.includes('/.volta/')) {
    return { code: 'volta', label: 'Node (Volta)', tier };
  }
  if (
    /\/(?:\.asdf|\.mise|\.nodenv|\.n|\.npm-global)\//.test(normalized) ||
    normalized.includes('/pnpm/') ||
    normalized.includes('/.local/share/pnpm/')
  ) {
    return { code: 'version_manager', label: '版本管理器', tier };
  }
  if (
    /\/(?:\.opencode|\.claude|\.codex|\.cursor|\.bun|\.antigravity|\.kimi|\.qwen|\.pi|\.droid)\//.test(
      normalized
    ) ||
    normalized.includes('/.cargo/bin/') ||
    normalized.includes('/.local/share/claude/')
  ) {
    return { code: 'official', label: '官方安装', tier };
  }
  if (
    normalized.includes('/.local/bin/') ||
    /^(?:~\/|\/(?:Users|home)\/[^/]+\/)bin\//.test(normalized)
  ) {
    return { code: 'user_local', label: '用户本地命令', tier };
  }
  if (
    normalized.startsWith('/usr/local/bin/') ||
    normalized.startsWith('/usr/bin/') ||
    normalized.startsWith('/bin/')
  ) {
    return { code: 'system', label: '系统环境', tier };
  }
  return { code: 'custom', label: '自定义安装', tier };
}

export function formatRuntimeVersion(version: string): string {
  const trimmed = version.trim();
  if (trimmed === '') return '未知版本';
  if (/^[vV]\d/.test(trimmed)) return `v${trimmed.slice(1)}`;
  if (/^\d/.test(trimmed)) return `v${trimmed}`;
  return trimmed;
}

export function formatInstallationFriendlyLabel(runtime: RuntimeInstallation): string {
  const name = runtimeDisplayName(runtime.kind, runtime.brand);
  const version = formatRuntimeVersion(runtime.version);
  const origin = classifyInstallationOrigin(runtime.executablePath).label;
  return `${name} · ${version} · ${origin}`;
}

interface ParsedSemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly (number | string)[];
}

const SEMVER_PATTERN =
  /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?$/;

function parseSemver(raw: string): ParsedSemver | null {
  const match = SEMVER_PATTERN.exec(raw.trim());
  if (!match) return null;
  const prerelease =
    match[4]?.split('.').map((part) => (/^\d+$/.test(part) ? Number(part) : part)) ?? [];
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease
  };
}

function compareSemver(left: string, right: string): number | null {
  const a = parseSemver(left);
  const b = parseSemver(right);
  if (!a || !b) return null;
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1;
  if (b.prerelease.length === 0) return -1;
  const count = Math.min(a.prerelease.length, b.prerelease.length);
  for (let index = 0; index < count; index += 1) {
    const leftId = a.prerelease[index]!;
    const rightId = b.prerelease[index]!;
    if (leftId === rightId) continue;
    if (typeof leftId === 'number' && typeof rightId === 'number') return leftId - rightId;
    if (typeof leftId === 'number') return -1;
    if (typeof rightId === 'number') return 1;
    return leftId < rightId ? -1 : 1;
  }
  return a.prerelease.length - b.prerelease.length;
}

function compareSemverDescending(leftVersion: string, rightVersion: string): number {
  const left = leftVersion.trim().replace(/^V/, 'v');
  const right = rightVersion.trim().replace(/^V/, 'v');
  const cmp = compareSemver(left, right);
  if (cmp !== null) return -cmp;
  const leftValid = parseSemver(left) !== null;
  const rightValid = parseSemver(right) !== null;
  if (leftValid === rightValid) return 0;
  return leftValid ? -1 : 1;
}

function compareIsoDescending(left: string, right: string): number {
  const leftMs = Date.parse(left);
  const rightMs = Date.parse(right);
  const leftValid = Number.isFinite(leftMs);
  const rightValid = Number.isFinite(rightMs);
  if (leftValid && rightValid && rightMs !== leftMs) return rightMs - leftMs;
  if (leftValid !== rightValid) return leftValid ? -1 : 1;
  if (left === right) return 0;
  return right < left ? -1 : 1;
}

function compareInstallationsForPreference(
  left: RuntimeInstallation,
  right: RuntimeInstallation
): number {
  const leftSupported = left.capabilities.execution?.status === 'supported' ? 1 : 0;
  const rightSupported = right.capabilities.execution?.status === 'supported' ? 1 : 0;
  if (rightSupported !== leftSupported) return rightSupported - leftSupported;

  const semverDiff = compareSemverDescending(left.version, right.version);
  if (semverDiff !== 0) return semverDiff;

  const tierDiff =
    installationOriginTier(right.executablePath) - installationOriginTier(left.executablePath);
  if (tierDiff !== 0) return tierDiff;

  const regDiff = compareIsoDescending(left.registeredAt, right.registeredAt);
  if (regDiff !== 0) return regDiff;

  if (left.executablePath !== right.executablePath) {
    return left.executablePath < right.executablePath ? -1 : 1;
  }
  if (left.runtimeId !== right.runtimeId) {
    return left.runtimeId < right.runtimeId ? -1 : 1;
  }
  return 0;
}

export interface RuntimeBrandGroup {
  readonly kind: string;
  readonly displayName: string;
  readonly shortBadge: string;
  readonly brand?: RuntimeBrandInfo;
  readonly preferred: RuntimeInstallation;
  readonly isPinnedPreferred: boolean;
  readonly installations: readonly RuntimeInstallation[];
}

const KIND_ORDER = new Map<string, number>(
  RUNTIME_KINDS.map((entry, index) => [entry.kind, index])
);

export function groupRuntimesByKind(
  installations: readonly RuntimeInstallation[],
  preferences: Readonly<Record<string, string>> = {}
): readonly RuntimeBrandGroup[] {
  const byKind = new Map<string, RuntimeInstallation[]>();
  for (const installation of installations) {
    const bucket = byKind.get(installation.kind);
    if (bucket) {
      bucket.push(installation);
    } else {
      byKind.set(installation.kind, [installation]);
    }
  }

  const groups: RuntimeBrandGroup[] = [];
  for (const [kind, items] of byKind.entries()) {
    const sorted = [...items].sort(compareInstallationsForPreference);
    const pinnedId = preferences[kind];
    const pinned =
      pinnedId === undefined ? undefined : sorted.find((item) => item.runtimeId === pinnedId);
    const preferred = pinned ?? sorted[0]!;
    const ordered =
      pinned === undefined
        ? sorted
        : [pinned, ...sorted.filter((item) => item.runtimeId !== pinned.runtimeId)];
    groups.push({
      kind,
      displayName: runtimeDisplayName(kind, preferred.brand),
      shortBadge: runtimeShortBadge(kind, preferred.brand),
      brand: preferred.brand,
      preferred,
      isPinnedPreferred: pinned !== undefined,
      installations: ordered
    });
  }

  groups.sort((left, right) => {
    const leftOrder = KIND_ORDER.get(left.kind) ?? Number.MAX_SAFE_INTEGER;
    const rightOrder = KIND_ORDER.get(right.kind) ?? Number.MAX_SAFE_INTEGER;
    if (leftOrder !== rightOrder) return leftOrder - rightOrder;
    return left.displayName.localeCompare(right.displayName) || left.kind.localeCompare(right.kind);
  });

  return groups;
}

export interface SelectVisibleBrandInstallationsInput {
  readonly installations: readonly RuntimeInstallation[];
  readonly preferredRuntimeId?: string;
  readonly configs?: readonly RuntimeConfigSummary[];
  readonly roles?: readonly RoleSummary[];
  readonly activeRuntimeId?: string;
}

export interface VisibleBrandInstallationsResult {
  readonly visible: readonly RuntimeInstallation[];
  readonly hidden: readonly RuntimeInstallation[];
}

/**
 * Silently hides redundant older installations within the same brand that are:
 * - NOT the preferred installation (`preferredRuntimeId`),
 * - NOT bound to any active (non-archived) Role -> non-archived RuntimeConfig,
 * - NOT at the highest installed SemVer version for this brand, and
 * - NOT the explicitly opened `activeRuntimeId`.
 */
export function selectVisibleBrandInstallations(
  input: SelectVisibleBrandInstallationsInput
): VisibleBrandInstallationsResult {
  const { installations, preferredRuntimeId, configs = [], roles = [], activeRuntimeId } = input;
  if (installations.length <= 1) {
    return { visible: installations, hidden: [] };
  }

  const activeConfigById = new Map<string, RuntimeConfigSummary>();
  for (const cfg of configs) {
    if (!cfg.archived) {
      activeConfigById.set(cfg.runtimeConfigId, cfg);
    }
  }

  const boundRuntimeIds = new Set<string>();
  for (const role of roles) {
    if (role.archived || role.runtimeConfigId === undefined) continue;
    const cfg = activeConfigById.get(role.runtimeConfigId);
    if (cfg !== undefined && cfg.runtimeId !== undefined) {
      boundRuntimeIds.add(cfg.runtimeId);
    }
  }

  // Find highest installed SemVer in this brand.
  const sortedByPreference = [...installations].sort(compareInstallationsForPreference);
  const topCandidate = sortedByPreference[0]!;
  const topParsed = parseSemver(topCandidate.version);

  const isHighestVersion = (inst: RuntimeInstallation): boolean => {
    if (inst.runtimeId === topCandidate.runtimeId) return true;
    if (topParsed === null) return false;
    const cmp = compareSemver(inst.version, topCandidate.version);
    return cmp !== null && cmp >= 0;
  };

  const visible: RuntimeInstallation[] = [];
  const hidden: RuntimeInstallation[] = [];
  for (const inst of installations) {
    const keep =
      inst.runtimeId === preferredRuntimeId ||
      boundRuntimeIds.has(inst.runtimeId) ||
      isHighestVersion(inst) ||
      (activeRuntimeId !== undefined && inst.runtimeId === activeRuntimeId);
    if (keep) visible.push(inst);
    else hidden.push(inst);
  }

  return {
    visible: visible.length > 0 ? visible : [topCandidate],
    hidden
  };
}

export interface StandardCredentialProvider {
  readonly id: string;
  readonly label: string;
}

export const STANDARD_CREDENTIAL_PROVIDERS: readonly StandardCredentialProvider[] = [
  { id: 'openai', label: 'OpenAI (openai)' },
  { id: 'anthropic', label: 'Anthropic (anthropic)' },
  { id: 'deepseek', label: 'DeepSeek (deepseek)' },
  { id: 'google', label: 'Google Gemini (google)' },
  { id: 'openrouter', label: 'OpenRouter (openrouter)' },
  { id: 'xai', label: 'xAI / Grok (xai)' },
  { id: 'kimi', label: 'Kimi / Moonshot (kimi)' },
  { id: 'qwen', label: 'Qwen (qwen)' },
  { id: 'dashscope', label: 'DashScope / 阿里云百炼 (dashscope)' },
  { id: 'mistral', label: 'Mistral (mistral)' },
  { id: 'groq', label: 'Groq (groq)' }
];

export function compatibleRuntimeBrandsForProvider(
  providerId: string | undefined,
  runtimes: readonly RuntimeInstallation[],
  preferences: Readonly<Record<string, string>> = {}
): readonly RuntimeBrandGroup[] {
  const groups = groupRuntimesByKind(runtimes, preferences);
  const trimmed = providerId?.trim();
  if (!trimmed) return groups;
  return groups.filter((group) => supportsWorkbenchCredentialMode(group.kind, trimmed));
}

export interface FilteredCredentialsResult {
  readonly matched: readonly CredentialSummary[];
  readonly unscoped: readonly CredentialSummary[];
  readonly visible: readonly CredentialSummary[];
  readonly hiddenCount: number;
}

export function filterCredentialsForProvider(
  credentials: readonly CredentialSummary[],
  selectedProviderId: string | undefined
): FilteredCredentialsResult {
  const activeModelCreds = credentials.filter(
    (c) => c.status === 'active' && (c.usage ?? 'model-provider') === 'model-provider'
  );
  const normalized = selectedProviderId?.trim().toLowerCase();
  if (!normalized) {
    return {
      matched: [],
      unscoped: activeModelCreds,
      visible: activeModelCreds,
      hiddenCount: 0
    };
  }
  const matched: CredentialSummary[] = [];
  const unscoped: CredentialSummary[] = [];
  let hiddenCount = 0;
  for (const cred of activeModelCreds) {
    const credProvider = cred.providerId?.trim().toLowerCase();
    if (!credProvider) {
      unscoped.push(cred);
    } else if (credProvider === normalized) {
      matched.push(cred);
    } else {
      hiddenCount += 1;
    }
  }
  return {
    matched,
    unscoped,
    visible: [...matched, ...unscoped],
    hiddenCount
  };
}
