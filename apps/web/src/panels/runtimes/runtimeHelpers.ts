import type {
  RuntimeStaticCapabilities,
  RuntimeUpdateJob
} from '../../shared/types';

export const CAPABILITY_ROWS: readonly {
  readonly key: keyof RuntimeStaticCapabilities;
  readonly label: string;
}[] = [
  { key: 'steer', label: '运行中插话 (steer)' },
  { key: 'images', label: '图片输入' },
  { key: 'manualCompaction', label: '手动上下文压缩' },
  { key: 'stopTask', label: '停止子任务 (stopTask)' },
  { key: 'fileChanges', label: '文件变更追踪' },
  { key: 'nativeSessionFile', label: '原生会话文件' },
  { key: 'sideQuestion', label: '旁路快问 (/btw)' },
  { key: 'ephemeral', label: '临时无痕会话' },
  { key: 'upgrade', label: '后台持久升级' },
  { key: 'historyInjection', label: '历史注入 / 差集接力' },
  { key: 'supportsMcpCredentials', label: 'MCP 零凭据转发桥' },
  { key: 'supportsSystemPromptReplace', label: '支持完整替换 systemPrompt' },
  { key: 'supportsAppendSystemPrompt', label: '支持追加 appendSystemPrompt' },
  { key: 'supportsNativeReadOnly', label: '原生只读权限模式' },
  { key: 'supportsSandboxReadOnlyFallback', label: 'OS 沙箱只读回退' }
];

export const MODEL_COLOR_PALETTE: readonly string[] = [
  '#465bb3',
  '#2f9e6e',
  '#d08a2e',
  '#b3567a',
  '#6e63c9',
  '#2e8ea8',
  '#a16a3a',
  '#6f8f3f',
  '#a44848',
  '#536d8a'
];

export function capabilityValue(
  caps: RuntimeStaticCapabilities,
  key: keyof RuntimeStaticCapabilities
): boolean | readonly string[] | undefined {
  return caps[key];
}

export function renderCapabilityValue(
  value: boolean | readonly string[] | undefined
): string {
  if (Array.isArray(value)) {
    return value.length > 0 ? value.join(' / ') : '不支持';
  }
  return value ? '支持' : '不支持';
}

export function isCapabilityOn(value: boolean | readonly string[] | undefined): boolean {
  if (Array.isArray(value)) return value.length > 0;
  return value === true;
}

export function formatUsd(value: number | undefined | null): string {
  const safe = typeof value === 'number' && Number.isFinite(value) ? value : 0;
  if (safe <= 0) return '$0.00';
  if (safe < 0.01) return `$${safe.toFixed(6)}`;
  return `$${safe.toFixed(4)}`;
}

export function formatTokenCount(value: number | undefined | null): string {
  const safe = typeof value === 'number' && Number.isFinite(value) ? value : 0;
  if (safe >= 1_000_000) return `${(safe / 1_000_000).toFixed(2)}M`;
  if (safe >= 10_000) return `${(safe / 1_000).toFixed(1)}k`;
  return String(Math.round(safe));
}

export function runtimeBrandLabel(runtime: {
  readonly id: string;
  readonly descriptor: { readonly brand?: { readonly name?: string } };
}): string {
  const brandName = runtime.descriptor.brand?.name?.trim();
  if (runtime.id === 'muse') return 'Muse Code';
  if (brandName && brandName.length > 0) return brandName;
  return runtime.id;
}

export function providerLabel(provider: string | null | undefined): string {
  const key = (provider ?? '').toLowerCase();
  if (key === 'anthropic') return 'Anthropic';
  if (key === 'openai') return 'OpenAI';
  if (key === 'google') return 'Google Gemini';
  if (key === 'deepseek') return 'DeepSeek';
  if (key === 'unknown') return '未识别供应商';
  return provider ?? '全部供应商';
}

export function modelColor(model: string, index: number): string {
  const palette = MODEL_COLOR_PALETTE;
  let hash = index;
  if (index < 0) {
    hash = 0;
    for (let i = 0; i < model.length; i += 1) hash = (hash * 31 + model.charCodeAt(i)) >>> 0;
  }
  return palette[hash % palette.length] ?? palette[0]!;
}

export function jobStatusText(job: RuntimeUpdateJob): string {
  switch (job.status) {
    case 'queued':
      return '排队中 (queued)';
    case 'running':
      return '升级中 (running)';
    case 'succeeded':
      return '已完成 (succeeded)';
    case 'failed':
      return '失败 (failed)';
    case 'unsupported':
      return '不支持自动升级 (unsupported)';
  }
}

export function updateableRuntimeIds(
  runtimes: Readonly<Record<string, { readonly updateAvailable: boolean; readonly managedExternally?: boolean } | null>>
): readonly string[] {
  return Object.entries(runtimes)
    .filter(([, info]) => Boolean(info && info.updateAvailable && !info.managedExternally))
    .map(([runtimeId]) => runtimeId)
    .sort();
}
