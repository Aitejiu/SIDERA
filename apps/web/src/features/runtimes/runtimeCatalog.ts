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
  readonly supportsWorkbenchCredential: boolean;
  readonly docUrl?: string;
}

interface RuntimeKindSpec {
  readonly displayName: string;
  readonly shortBadge: string;
  readonly primaryCommand?: string;
  readonly credentialManagement: 'native' | 'external';
  readonly supportsWorkbenchCredential: boolean;
  readonly docUrl?: string;
}

const RUNTIME_KIND_SPECS: Readonly<Record<string, RuntimeKindSpec>> = {
  opencode: {
    displayName: 'OpenCode',
    shortBadge: 'OC',
    credentialManagement: 'native',
    supportsWorkbenchCredential: true,
    docUrl: 'https://opencode.ai/en/docs'
  },
  codex: {
    displayName: 'Codex CLI',
    shortBadge: 'CX',
    credentialManagement: 'native',
    supportsWorkbenchCredential: false,
    docUrl: 'https://developers.openai.com/codex/cli/'
  },
  claude: {
    displayName: 'Claude Code',
    shortBadge: 'CC',
    credentialManagement: 'native',
    supportsWorkbenchCredential: false,
    docUrl: 'https://code.claude.com/docs/en/quickstart'
  },
  pi: {
    displayName: 'Pi coding agent',
    shortBadge: 'PI',
    credentialManagement: 'native',
    supportsWorkbenchCredential: false,
    docUrl: 'https://github.com/earendil-works/pi'
  },
  antigravity: {
    displayName: 'Antigravity',
    shortBadge: 'AG',
    primaryCommand: 'agy',
    credentialManagement: 'native',
    supportsWorkbenchCredential: false
  },
  kimi: {
    displayName: 'Kimi Code',
    shortBadge: 'KM',
    credentialManagement: 'native',
    supportsWorkbenchCredential: false
  },
  grok: {
    displayName: 'Grok CLI',
    shortBadge: 'GK',
    credentialManagement: 'native',
    supportsWorkbenchCredential: false
  },
  qwen: {
    displayName: 'Qwen Code',
    shortBadge: 'QW',
    credentialManagement: 'native',
    supportsWorkbenchCredential: false
  },
  dsh: {
    displayName: 'DeepSeek CLI (dsh)',
    shortBadge: 'DS',
    credentialManagement: 'external',
    supportsWorkbenchCredential: false
  },
  factory: {
    displayName: 'Factory Droid',
    shortBadge: 'FD',
    primaryCommand: 'droid',
    credentialManagement: 'native',
    supportsWorkbenchCredential: false
  },
  qoder: {
    displayName: 'Qoder CLI',
    shortBadge: 'QD',
    primaryCommand: 'qodercli',
    credentialManagement: 'native',
    supportsWorkbenchCredential: false
  },
  codebuddy: {
    displayName: 'CodeBuddy',
    shortBadge: 'CB',
    credentialManagement: 'native',
    supportsWorkbenchCredential: false
  },
  devin: {
    displayName: 'Devin CLI',
    shortBadge: 'DV',
    credentialManagement: 'native',
    supportsWorkbenchCredential: false
  },
  bottega: {
    displayName: 'Bottega',
    shortBadge: 'BT',
    credentialManagement: 'external',
    supportsWorkbenchCredential: true
  }
};

export const RUNTIME_KINDS: readonly RuntimeKindMeta[] = Object.entries(
  RUNTIME_KIND_SPECS
).map(([kind, spec]) => ({
  kind,
  displayName: spec.displayName,
  shortBadge: spec.shortBadge,
  primaryCommand: spec.primaryCommand ?? kind,
  credentialManagement: spec.credentialManagement,
  supportsWorkbenchCredential: spec.supportsWorkbenchCredential,
  ...(spec.docUrl === undefined ? {} : { docUrl: spec.docUrl })
}));

export const DEFAULT_RUNTIME_KIND: string = RUNTIME_KINDS[0]!.kind;

const META_BY_KIND = new Map<string, RuntimeKindMeta>(
  RUNTIME_KINDS.map((entry) => [entry.kind, entry])
);

export function runtimeKindMeta(kind: string): RuntimeKindMeta | undefined {
  return META_BY_KIND.get(kind);
}

export function runtimeDisplayName(kind: string, brand?: RuntimeBrandInfo): string {
  const catalogName = META_BY_KIND.get(kind)?.displayName;
  if (brand?.name && brand.name.trim() !== '') {
    // Keep established friendly names for core four when brand returns short slug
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

export function supportsWorkbenchCredentialMode(kind: string): boolean {
  const meta = META_BY_KIND.get(kind);
  return meta ? meta.supportsWorkbenchCredential : true;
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

export interface ImageCapabilityHint {
  readonly status: 'supported' | 'model-dependent' | 'unsupported' | 'unknown';
  readonly message: string;
}

export function describeRuntimeImageCapability(
  runtime: RuntimeInstallation | undefined
): ImageCapabilityHint {
  if (runtime === undefined) {
    return {
      status: 'unknown',
      message: '支持文本与 PNG 图片附件；图片是否放行按当前角色运行时与模型模态自动核验。'
    };
  }
  const execCap = runtime.capabilities.execution;
  const imagesConstraint = execCap?.constraints?.images;
  const displayName = runtimeDisplayName(runtime.kind, runtime.brand);

  if (imagesConstraint === false) {
    return {
      status: 'unsupported',
      message: `${displayName} 当前安装不支持图片输入；发送 PNG 将被安全拒绝并保留草稿。`
    };
  }
  if (runtime.kind === 'pi') {
    return {
      status: 'model-dependent',
      message: `${displayName} 按所选模型原生模态动态核验 PNG 图片输入；文本模型将拒绝并保留草稿。`
    };
  }
  if (imagesConstraint === true) {
    return {
      status: 'supported',
      message: `${displayName} 支持 PNG 图片输入（如所选模型不支持视觉，发送前将提示并保留草稿）。`
    };
  }
  return {
    status: 'unknown',
    message: `${displayName} 图片输入能力由运行时与所选模型模态动态校验。`
  };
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
