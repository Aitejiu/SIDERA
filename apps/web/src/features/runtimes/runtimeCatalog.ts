import type {
  CredentialSummary,
  RuntimeBrandInfo,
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
const WORKBENCH_CREDENTIAL_PROVIDERS: ReadonlyMap<string, ReadonlySet<string>> = new Map(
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
  const catalogName = META_BY_KIND.get(kind)?.displayName;
  if (brand?.name && brand.name.trim() !== '') {
    if (kind === 'codex' && brand.name.toLowerCase() === 'codex') return 'Codex CLI';
    if (kind === 'pi' && brand.name.toLowerCase() === 'pi') return 'Pi coding agent';
    return brand.name;
  }
  return catalogName ?? kind;
}

export function runtimeShortBadge(kind: string, brand?: RuntimeBrandInfo): string {
  const known = META_BY_KIND.get(kind)?.shortBadge;
  if (known) return known;
  const source = (brand?.name || kind).replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  return source.slice(0, 2) || 'RT';
}

export function isExternalCredentialRuntime(kind: string): boolean {
  return META_BY_KIND.get(kind)?.credentialManagement === 'external';
}

export function supportsWorkbenchCredentialMode(kind: string, providerId?: string): boolean {
  const providers = WORKBENCH_CREDENTIAL_PROVIDERS.get(kind);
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
 */
export function brandIconDataUri(brand?: RuntimeBrandInfo): string | null {
  const raw = brand?.icons?.light ?? brand?.icon ?? null;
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
    return '支持文本与 PNG 图片附件；图片是否放行按当前角色运行时与模型模态自动核验。';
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

export function formatRatePercent(ratio: number | null | undefined, emptyText = '— / 未报告'): string {
  if (ratio === null || ratio === undefined || !Number.isFinite(ratio)) return emptyText;
  const clamped = Math.max(0, Math.min(1, ratio));
  return `${(clamped * 100).toFixed(1)}%`;
}

export function formatPathCompact(fullPath: string): string {
  if (fullPath.length <= 44) return fullPath;
  const parts = fullPath.split('/').filter(Boolean);
  if (parts.length <= 3) return fullPath;
  return `…/${parts.slice(-3).join('/')}`;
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
  /** Mirrors backend installationOriginTier (3 > 2 > 1). */
  readonly tier: 1 | 2 | 3;
}

export function classifyInstallationOrigin(
  executablePath: string
): RuntimeInstallationOrigin {
  const normalized = executablePath.replace(/\\/g, '/');
  if (
    normalized.includes('.app/Contents/') ||
    normalized.startsWith('/Applications/') ||
    normalized.includes('/Application Support/Claude/')
  ) {
    return { code: 'desktop_app', label: '桌面应用内置', tier: 1 };
  }
  if (normalized.includes('/.nvm/')) {
    return { code: 'nvm', label: 'Node (nvm)', tier: 2 };
  }
  if (normalized.includes('/.fnm/')) {
    return { code: 'fnm', label: 'Node (fnm)', tier: 2 };
  }
  if (normalized.includes('/.volta/')) {
    return { code: 'volta', label: 'Node (Volta)', tier: 2 };
  }
  if (
    /\/(?:\.asdf|\.mise|\.nodenv|\.n|\.npm-global|\.bun)\//.test(normalized) ||
    normalized.includes('/pnpm/') ||
    normalized.includes('/.local/share/pnpm/')
  ) {
    return { code: 'version_manager', label: '版本管理器', tier: 2 };
  }
  if (
    normalized.startsWith('/opt/homebrew/') ||
    normalized.startsWith('/usr/local/Cellar/') ||
    normalized.includes('/homebrew/')
  ) {
    return { code: 'homebrew', label: 'Homebrew', tier: 3 };
  }
  if (
    /\/(?:\.opencode|\.claude|\.codex|\.antigravity|\.kimi|\.qwen|\.pi|\.droid)\//.test(
      normalized
    ) ||
    normalized.includes('/.local/share/claude/')
  ) {
    return { code: 'official', label: '官方安装', tier: 3 };
  }
  if (normalized.includes('/.local/bin/')) {
    return { code: 'user_local', label: '用户本地命令', tier: 3 };
  }
  if (normalized.startsWith('/usr/local/bin/') || normalized.startsWith('/usr/bin/')) {
    return { code: 'system', label: '系统环境', tier: 3 };
  }
  return { code: 'custom', label: '自定义安装', tier: 3 };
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
  readonly prerelease: readonly string[];
}

function parseSemver(raw: string): ParsedSemver | null {
  const cleaned = raw.trim().replace(/^[vV]/, '').split('+')[0] ?? '';
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(cleaned);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split('.') : []
  };
}

function compareSemverDescending(leftVersion: string, rightVersion: string): number {
  const left = parseSemver(leftVersion);
  const right = parseSemver(rightVersion);
  if (left === null && right === null) return 0;
  if (left === null) return 1;
  if (right === null) return -1;
  if (right.major !== left.major) return right.major - left.major;
  if (right.minor !== left.minor) return right.minor - left.minor;
  if (right.patch !== left.patch) return right.patch - left.patch;
  if (left.prerelease.length === 0 && right.prerelease.length === 0) return 0;
  if (left.prerelease.length === 0) return -1;
  if (right.prerelease.length === 0) return 1;
  const maxLen = Math.max(left.prerelease.length, right.prerelease.length);
  for (let i = 0; i < maxLen; i += 1) {
    const a = left.prerelease[i];
    const b = right.prerelease[i];
    if (a === undefined) return 1;
    if (b === undefined) return -1;
    if (a === b) continue;
    const aNum = /^\d+$/.test(a);
    const bNum = /^\d+$/.test(b);
    if (aNum && bNum) return Number(b) - Number(a);
    if (aNum) return 1;
    if (bNum) return -1;
    return b.localeCompare(a);
  }
  return 0;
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
    classifyInstallationOrigin(right.executablePath).tier -
    classifyInstallationOrigin(left.executablePath).tier;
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
