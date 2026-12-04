import type {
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
  return providers.has(providerId.trim().toLowerCase());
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
