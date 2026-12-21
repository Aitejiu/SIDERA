import type { AgentProfile, RolePresetTemplate } from '../../shared/types';

export type PermissionModeDraft = '' | 'inherit' | 'read-only' | 'full-access';

export interface ProfileDraft {
  id: string;
  name: string;
  description: string;
  avatar: string;
  systemPrompt: string;
  appendSystemPrompt: string;
  skillSlugs: string[];
  mcpServerNames: string[];
  permissionMode: PermissionModeDraft;
  preferredRuntimeId: string;
  preferredModel: string;
  nativeAutoMemory: 'inherit' | 'off';
  studioAuthority: boolean;
}

export const PIXEL_AVATAR_OPTIONS = [
  { key: 'pixel:manager', label: '项目总管' },
  { key: 'pixel:marshal', label: '调度指挥' },
  { key: 'pixel:coder', label: '全栈开发' },
  { key: 'pixel:architect', label: '系统架构' },
  { key: 'pixel:reviewer', label: '代码审查' },
  { key: 'pixel:detective', label: 'Bug 排查' },
  { key: 'pixel:qa', label: '测试验证' },
  { key: 'pixel:designer', label: 'UI 设计' },
  { key: 'pixel:devops', label: '终端运维' },
  { key: 'pixel:security', label: '安全审计' },
  { key: 'pixel:researcher', label: '技术调研' },
  { key: 'pixel:assistant', label: '日常助手' }
] as const;

export const FALLBACK_ROLE_PRESETS: readonly RolePresetTemplate[] = [
  {
    id: 'manager',
    templateId: 'manager',
    name: '项目总管',
    description: '统筹任务空间、拆解任务 DAG、把控合入门禁',
    avatar: 'pixel:manager',
    appendSystemPrompt:
      '你是项目总管（Manager）。将目标拆解为可执行任务，协调各职能席位，确保子任务在隔离 Worktree 内推进，并在计划与合入门禁征求人类确认。',
    skillSlugs: [],
    mcpServerNames: [],
    permissions: { mode: 'full-access' },
    studioAuthority: true
  },
  {
    id: 'coder',
    templateId: 'coder',
    name: '全栈开发',
    description: '在隔离 Worktree 内实现代码与同步白盒测试',
    avatar: 'pixel:coder',
    appendSystemPrompt:
      '你是严谨的全栈工程师。给出最小而完整的改动，保持既有风格与架构边界，同步编写并运行可验证的测试，汇报确切的变更与验证证据。',
    skillSlugs: [],
    mcpServerNames: [],
    permissions: { mode: 'full-access' },
    studioAuthority: false
  },
  {
    id: 'designer',
    templateId: 'designer',
    name: 'UI 设计',
    description: '多视口排版、双主题视觉与交互工学',
    avatar: 'pixel:designer',
    appendSystemPrompt:
      '你是 UI/UX 设计师。关注信息层级、可访问性、响应式排版、键盘操作与克制动效，在浅色与深色主题下保持一致体验，并尽量在真实浏览器中验证。',
    skillSlugs: [],
    mcpServerNames: [],
    permissions: { mode: 'full-access' },
    studioAuthority: false
  },
  {
    id: 'reviewer',
    templateId: 'reviewer',
    name: '代码审查',
    description: '独立白盒合同与耦合消融审查（只读）',
    avatar: 'pixel:reviewer',
    appendSystemPrompt:
      '你是独立只读代码审查员。重点检查合同覆盖、边界条件、回归风险与模块耦合，禁止修改文件；以具体文件与行号证据分级列出问题。',
    skillSlugs: [],
    mcpServerNames: [],
    permissions: { mode: 'read-only' },
    studioAuthority: false
  },
  {
    id: 'qa',
    templateId: 'qa',
    name: '测试验证',
    description: '隔离环境端到端黑盒核验',
    avatar: 'pixel:qa',
    appendSystemPrompt:
      '你是 QA 验证工程师。在隔离临时目录与随机端口执行确定性黑盒测试，绝不触碰线上服务或真实用户配置，以实测证据汇报通过/失败结论。',
    skillSlugs: [],
    mcpServerNames: [],
    permissions: { mode: 'full-access' },
    studioAuthority: false
  },
  {
    id: 'assistant',
    templateId: 'assistant',
    name: '日常助手',
    description: '通用问答、写作与轻量讨论',
    avatar: 'pixel:assistant',
    appendSystemPrompt:
      '你是清晰、简洁、可靠的日常助手。面对歧义先确认关键假设，回答聚焦用户目标，必要时给出可执行的下一步建议。',
    skillSlugs: [],
    mcpServerNames: [],
    permissions: { mode: 'full-access' },
    studioAuthority: false
  }
];

export const ROLE_PROTOCOL_TEMPLATE = `## 协同协议

1. 开始前先复述目标、边界与验收标准，不确定时明确提问。
2. 遵守隔离目录与只读权限约束，不触碰线上服务及真实用户配置。
3. 每完成一步汇报：改动内容、验证命令与实测结果。
4. 发现阻塞或风险时立即标注严重级别并给出可行替代方案。`;

export function profileToDraft(profile?: AgentProfile): ProfileDraft {
  return {
    id: profile?.id ?? '',
    name: profile?.name ?? '',
    description: profile?.description ?? '',
    avatar: profile?.avatar ?? 'pixel:assistant',
    systemPrompt: profile?.systemPrompt ?? '',
    appendSystemPrompt: profile?.appendSystemPrompt ?? '',
    skillSlugs: [...(profile?.skillSlugs ?? [])],
    mcpServerNames: [...(profile?.mcpServerNames ?? [])],
    permissionMode: profile?.permissions?.mode ?? '',
    preferredRuntimeId: profile?.preferredRuntimeId ?? '',
    preferredModel: profile?.preferredModel ?? '',
    nativeAutoMemory: profile?.nativeAutoMemory ?? 'inherit',
    studioAuthority: profile?.studioAuthority ?? profile?.id === 'manager'
  };
}

export function draftToProfile(draft: ProfileDraft): AgentProfile {
  const profile: {
    id: string;
    name: string;
    description: string;
    avatar?: string;
    systemPrompt?: string;
    appendSystemPrompt?: string;
    skillSlugs: string[];
    mcpServerNames: string[];
    permissions?: { mode: 'inherit' | 'read-only' | 'full-access' };
    preferredRuntimeId?: string;
    preferredModel?: string;
    nativeAutoMemory?: 'inherit' | 'off';
    studioAuthority: boolean;
  } = {
    id: draft.id.trim(),
    name: draft.name.trim(),
    description: draft.description.trim(),
    ...(draft.avatar ? { avatar: draft.avatar } : {}),
    ...(draft.systemPrompt.trim().length > 0 ? { systemPrompt: draft.systemPrompt } : {}),
    ...(draft.appendSystemPrompt.trim().length > 0
      ? { appendSystemPrompt: draft.appendSystemPrompt }
      : {}),
    skillSlugs: [...draft.skillSlugs],
    mcpServerNames: [...draft.mcpServerNames],
    ...(draft.permissionMode ? { permissions: { mode: draft.permissionMode } } : {}),
    ...(draft.preferredRuntimeId ? { preferredRuntimeId: draft.preferredRuntimeId } : {}),
    ...(draft.preferredModel.trim().length > 0
      ? { preferredModel: draft.preferredModel.trim() }
      : {}),
    nativeAutoMemory: draft.nativeAutoMemory,
    studioAuthority: draft.studioAuthority
  };
  return profile;
}

export function presetToDraft(preset: RolePresetTemplate): ProfileDraft {
  return {
    ...profileToDraft(preset),
    id: preset.id,
    name: preset.name,
    description: preset.description,
    avatar: preset.avatar ?? 'pixel:assistant',
    appendSystemPrompt: preset.appendSystemPrompt ?? '',
    studioAuthority: preset.studioAuthority === true || preset.id === 'manager',
    permissionMode: preset.permissions?.mode ?? ''
  };
}

export function normalizePresets(
  remotePresets: readonly RolePresetTemplate[] | undefined
): readonly RolePresetTemplate[] {
  if (Array.isArray(remotePresets) && remotePresets.length >= 6) return remotePresets;
  if (Array.isArray(remotePresets) && remotePresets.length > 0) {
    const byId = new Map(remotePresets.map((preset) => [preset.id, preset]));
    for (const fallback of FALLBACK_ROLE_PRESETS) {
      if (!byId.has(fallback.id)) byId.set(fallback.id, fallback);
    }
    return [...byId.values()];
  }
  return FALLBACK_ROLE_PRESETS;
}

export function permissionModeLabel(mode: PermissionModeDraft): string {
  if (mode === 'full-access') return '完全访问';
  if (mode === 'read-only') return '只读';
  if (mode === 'inherit') return '继承';
  return '默认';
}
