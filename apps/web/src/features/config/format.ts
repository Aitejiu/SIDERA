import type { ModelSelection, ThinkingSelection } from '../chat/types.js';

export function modelLabel(model: ModelSelection | undefined): string {
  return model
    ? `${model.providerId} / ${model.modelId}${model.variant ? ` · ${model.variant}` : ''}`
    : '未提供';
}

export function thinkingLabel(thinking: ThinkingSelection | undefined): string {
  return thinking?.variant ? thinking.variant : '未提供';
}

export function shortId(id: string): string {
  return id.length > 12 ? `${id.slice(0, 8)}…` : id;
}

const STATUS_LABELS: Readonly<Record<string, string>> = {
  pending: '待处理',
  preparing: '准备中',
  accepted: '已受理',
  waiting: '等待中',
  running: '进行中',
  succeeded: '已完成',
  failed: '失败',
  interrupted: '已停止',
  unknown: '未确认',
  withdrawn: '已撤回',
  rejected: '已拒绝',
  archived: '已归档',
  active: '可用',
  revoked: '已撤销',
  supported: '支持',
  unsupported: '不支持',
  unconfirmed: '未核验',
  observed: '已观察',
  matched: '元数据匹配',
  mismatch: '不匹配',
  unverified: '未核验'
};

export function statusLabel(status: string): string {
  return STATUS_LABELS[status] ?? status;
}

export interface MissingResourceLookup {
  readonly resourceId: string;
  readonly name: string;
}

const RESOURCE_MISSING_LABELS: Readonly<Record<string, string>> = {
  archived: '已归档',
  ownership: '归属不可用',
  name: '名称为空',
  kind: '类型无效',
  body: '文件包缺失'
};

export function missingLabel(value: string): string;
export function missingLabel(
  value: string,
  resources: readonly MissingResourceLookup[]
): string;
export function missingLabel(
  value: string,
  resources: readonly MissingResourceLookup[] = []
): string {
  if (value === 'name') return '名称为空';
  if (value === 'runtimeConfig') return '未关联运行配置';
  if (value === 'runtime') return '运行配置缺少 Runtime';
  if (value === 'runtime-not-registered') return 'Runtime 未登记';
  if (value === 'runtime-unverified') return 'Runtime 未核验';
  if (value === 'model') return '缺少模型';
  if (value.startsWith('credential:')) {
    if (value.endsWith(':missing')) return '凭据记录缺失';
    if (value.endsWith(':revoked')) return '凭据已撤销';
    if (value.endsWith(':failed')) return '凭据写入失败';
    if (value.endsWith(':pending')) return '凭据待处理';
    if (value.endsWith(':source-unavailable')) return 'Native 账号来源不可用';
    if (value.endsWith(':source-mismatch')) return '凭据来源与宿主不匹配';
    return '凭据不可用';
  }
  if (value.startsWith('resource:')) {
    const list: readonly MissingResourceLookup[] = Array.isArray(resources) ? resources : [];
    const rest = value.slice('resource:'.length);
    const separator = rest.indexOf(':');
    const resourceId = separator >= 0 ? rest.slice(0, separator) : rest;
    const detail = separator >= 0 ? rest.slice(separator + 1) : '';
    const name = list
      .find((resource) => resource.resourceId === resourceId)
      ?.name.trim();
    const detailLabel = RESOURCE_MISSING_LABELS[detail] ?? '';
    if (name !== undefined && name !== '') {
      return detail === 'archived'
        ? `已挂载资源「${name}」已归档`
        : `资源「${name}」${detailLabel || '不可用'}`;
    }
    if (detail === 'archived') return '已挂载资源已归档';
    return detailLabel === '' ? '资源不可用' : `资源${detailLabel}`;
  }
  return value;
}

export function sourceLabel(source: string): string {
  switch (source) {
    case 'macos_keychain':
      return 'macOS 钥匙串';
    case 'linux_secret_service':
      return 'Linux Secret Service';
    case 'native_account':
      return 'Native 账号（不可用）';
    default:
      return source;
  }
}
