import { useEffect, useMemo, useState } from 'react';
import {
  ChevronDown,
  FileText,
  RefreshCw,
  Search,
  Sparkles,
  Upload
} from 'lucide-react';

import type {
  ExecutionPermissionMode,
  ResourceSummary,
  RuntimeDiscoveryResult,
  RuntimeInstallation,
  RuntimeNativeModel,
  RuntimeNativeStatus
} from '../chat/types.js';
import { StudioSelect } from '../../shared/ui/StudioSelect.js';
import { RuntimeBrandIcon } from '../runtimes/RuntimeBrandIcon.js';
import { formatRuntimeVersion } from '../runtimes/runtimeCatalog.js';
import {
  ThinkingEffortPills,
  buildRuntimeBrandGroups,
  pickDefaultRuntimeModel
} from './RuntimeModelSelectors.js';
import { ActorAvatar, AvatarPickerPopover } from './ActorAvatar.js';
import type { AgentCreateDraft, AgentDraftPatch } from './agentCreateTypes.js';

const PERMISSION_MODE_LABELS: Readonly<Record<string, string>> = {
  'full-access': '完全访问',
  auto: '自动判断',
  'accept-edits': '自动接受编辑',
  plan: '仅规划',
  inherit: '跟随运行环境'
};

const PERMISSION_MODE_DESCRIPTIONS: Readonly<Record<string, string>> = {
  'full-access': '跳过常规确认，直接执行文件修改与终端命令',
  auto: '按运行环境规则自动判断可执行操作',
  'accept-edits': '自动接受文件编辑，其余操作仍按规则确认',
  plan: '只读分析与规划，不写入文件或执行变更',
  inherit: '沿用运行环境当前的权限策略'
};

function formatModelOptionLabel(model: RuntimeNativeModel): string {
  const raw = (model.displayName ?? model.modelId).trim();
  return raw.replace(/\s+(\d{4}|\d{8})$/, ' ($1)');
}

const QUICK_INSTRUCTION_TEMPLATES: readonly {
  readonly label: string;
  readonly text: string;
}[] = [
  {
    label: '严谨代码审查',
    text: '你是一名严谨的代码审查员，优先发现正确性、安全与回归风险，并指出具体文件与行为。'
  },
  {
    label: '全栈实现',
    text: '你是一名全栈 TypeScript 工程师，先阅读现有代码与约定，再用最小改动完成任务并运行测试。'
  },
  {
    label: '研究写作',
    text: '你是一名研究与写作助手，先读源码与一级资料，再给出带出处、区分事实与推断的结论。'
  }
];

interface QuickCreateAgentPaneProps {
  readonly draft: AgentCreateDraft;
  readonly onChange: (patch: AgentDraftPatch) => void;
  readonly runtimes: readonly RuntimeInstallation[];
  readonly runtimePreferences: Readonly<Record<string, string>>;
  readonly runtimeStatuses: Readonly<Record<string, RuntimeNativeStatus>>;
  readonly resources: readonly ResourceSummary[];
  readonly discovery: RuntimeDiscoveryResult | null;
  readonly registeringRuntimeKey: string | null;
  readonly onSelectRuntime: (option: {
    readonly key: string;
    readonly kind: string;
    readonly path: string;
    readonly runtimeId?: string;
    readonly registered: boolean;
  }) => void;
  readonly onRefreshStatus: (runtimeId: string) => void;
  readonly onOpenSkills?: () => void;
}

export function QuickCreateAgentPane({
  draft,
  onChange,
  runtimes,
  runtimePreferences,
  runtimeStatuses,
  resources,
  discovery,
  registeringRuntimeKey,
  onSelectRuntime,
  onRefreshStatus,
  onOpenSkills
}: QuickCreateAgentPaneProps) {
  const { brandGroups } = useMemo(
    () => buildRuntimeBrandGroups(runtimes, runtimePreferences, discovery),
    [discovery, runtimePreferences, runtimes]
  );
  const status = draft.runtimeId === '' ? undefined : runtimeStatuses[draft.runtimeId];
  const skills = useMemo(
    () =>
      resources.filter(
        (resource) =>
          resource.kind === 'skill' &&
          !resource.archived &&
          !resource.missing.includes('body') &&
          (resource.ownership === undefined ||
            resource.ownership.kind === 'shared' ||
            resource.ownership.roleId === '')
      ),
    [resources]
  );
  const [skillQuery, setSkillQuery] = useState('');
  const visibleSkills = useMemo(() => {
    const query = skillQuery.trim().toLocaleLowerCase();
    const matched = skills.filter(
      (skill) =>
        draft.skillIds.includes(skill.resourceId) ||
        query === '' ||
        [skill.name, skill.description].some((value) =>
          value.toLocaleLowerCase().includes(query)
        )
    );
    return [...matched].sort(
      (left, right) =>
        Number(draft.skillIds.includes(right.resourceId)) -
        Number(draft.skillIds.includes(left.resourceId))
    );
  }, [draft.skillIds, skillQuery, skills]);

  const selectedGroup = useMemo(
    () =>
      brandGroups.find((group) =>
        group.installations.some(
          (item) =>
            item.runtimeId === draft.runtimeId ||
            (item.runtimeId === undefined && item.key === draft.runtimeId)
        )
      ),
    [brandGroups, draft.runtimeId]
  );
  const selectedInstallation = selectedGroup?.installations.find(
    (item) => item.runtimeId === draft.runtimeId
  );
  const activeRuntime = useMemo(
    () => runtimes.find((item) => item.runtimeId === draft.runtimeId),
    [draft.runtimeId, runtimes]
  );
  const permissionModes = useMemo(() => {
    const capability = activeRuntime?.capabilities.permissionModes;
    if (capability?.status !== 'supported') return [];
    const modes = capability.constraints.supportedModes;
    if (!Array.isArray(modes)) return [];
    return modes.filter((mode): mode is string => typeof mode === 'string');
  }, [activeRuntime]);
  const permissionOptions = useMemo(() => {
    const options = permissionModes.map((mode) => ({
      value: mode,
      label: PERMISSION_MODE_LABELS[mode] ?? mode,
      description: PERMISSION_MODE_DESCRIPTIONS[mode]
    }));
    if (permissionModes.length > 0 && !permissionModes.includes('inherit')) {
      options.unshift({
        value: 'inherit',
        label: '默认（完全访问）',
        description: '默认直接执行文件修改与终端命令；也可在每次对话前按需调整'
      });
    }
    return options;
  }, [permissionModes]);
  const versionValue = selectedInstallation?.key ?? selectedGroup?.preferred.key ?? '';
  const models = status?.models ?? [];
  const modelValue =
    draft.providerId === '' || draft.modelId === ''
      ? ''
      : `${draft.providerId}/${draft.modelId}`;
  const selectedModel = models.find(
    (model) =>
      model.providerId === draft.providerId && model.modelId === draft.modelId
  ) ?? pickDefaultRuntimeModel(models).model;
  const hasInstructions = draft.instructions.trim() !== '';
  const hasSkills = draft.skillIds.length > 0;
  const [instructionsOpen, setInstructionsOpen] = useState(hasInstructions);
  const [skillsOpen, setSkillsOpen] = useState(hasSkills);

  useEffect(() => {
    if (hasInstructions) setInstructionsOpen(true);
  }, [hasInstructions]);
  useEffect(() => {
    if (hasSkills) setSkillsOpen(true);
  }, [hasSkills]);

  return (
    <div className="quick-create">
      <div className="quick-create__identity">
        <AvatarPickerPopover
          name={draft.name || '新智能体'}
          {...(draft.avatar === undefined ? {} : { avatar: draft.avatar })}
          onChange={(avatar) => onChange({ avatar: avatar ?? undefined })}
        />
        <div className="quick-create__identity-fields">
          <label className="field">
            <span>名称</span>
            <input
              value={draft.name}
              autoFocus
              maxLength={200}
              autoComplete="off"
              placeholder="例如：代码审查助手"
              onChange={(event) => onChange({ name: event.target.value })}
            />
          </label>
          <label className="field">
            <span>一句话简介</span>
            <input
              value={draft.description}
              maxLength={2000}
              autoComplete="off"
              placeholder="它擅长做什么？"
              onChange={(event) => onChange({ description: event.target.value })}
            />
          </label>
        </div>
      </div>

      <div className="quick-create__grid">
        <div className="field quick-create__runtime">
          <span>运行环境</span>
          {brandGroups.length === 0 ? (
            <p className="config-muted-block">还没有发现可用的本机 CLI。</p>
          ) : (
            <>
              <StudioSelect
                ariaLabel="运行环境"
                placeholder="选择本机 CLI"
                value={selectedGroup?.kind ?? ''}
                disabled={registeringRuntimeKey !== null}
                options={brandGroups.map((group) => {
                  const option = group.preferred;
                  const optionStatus =
                    option.runtimeId === undefined
                      ? undefined
                      : runtimeStatuses[option.runtimeId];
                  const ready = optionStatus?.auth?.status === 'present';
                  return {
                    value: group.kind,
                    label: group.displayName,
                    description: `${option.version === undefined ? '待检版本' : formatRuntimeVersion(option.version)} · ${
                      option.registered ? '已登记' : '未登记 · 点选自动登记'
                    }`,
                    badge: ready ? '已登录' : option.registered ? '待确认' : '未登记',
                    icon: (
                      <RuntimeBrandIcon kind={group.kind} brand={group.brand} size={14} />
                    )
                  };
                })}
                onChange={(kind) => {
                  const group = brandGroups.find((item) => item.kind === kind);
                  if (group !== undefined) onSelectRuntime(group.preferred);
                }}
              />
              {selectedGroup !== undefined && selectedGroup.installations.length > 1 ? (
                <StudioSelect
                  ariaLabel="已安装版本"
                  size="sm"
                  value={versionValue}
                  disabled={registeringRuntimeKey !== null}
                  options={selectedGroup.installations.map((item) => ({
                    value: item.key,
                    label: item.versionLabel,
                    description: item.path
                  }))}
                  onChange={(key) => {
                    const item = selectedGroup.installations.find(
                      (candidate) => candidate.key === key
                    );
                    if (item !== undefined) onSelectRuntime(item);
                  }}
                />
              ) : null}
            </>
          )}
          {registeringRuntimeKey !== null ? (
            <small role="status">正在登记所选 CLI…</small>
          ) : status !== undefined ? (
            <small
              title={status.auth?.status === 'present' ? '已登录' : '账号未确认'}
            >
              {status.auth?.status === 'present'
                ? '已登录；未开始对话前不会调用模型。'
                : '账号未确认；可以先创建，稍后再登录。'}
            </small>
          ) : null}
        </div>

        <div className="field quick-create__model">
          <div className="quick-create__field-head">
            <span className="field-label">默认模型</span>
            {status !== undefined ? (
              <button
                type="button"
                className="quick-create__recheck"
                onClick={() => onRefreshStatus(draft.runtimeId)}
              >
                <RefreshCw size={12} aria-hidden="true" />
                重新检查
              </button>
            ) : null}
          </div>
          {draft.runtimeId === '' ? (
            <p className="config-muted-block">先选择运行环境。</p>
          ) : status === undefined ? (
            <div className="quick-create__skeleton" role="status" aria-label="正在读取模型目录" />
          ) : models.length === 0 ? (
            <p className="config-muted-block">这个运行环境还没有报告可用模型。</p>
          ) : (
            <StudioSelect
              ariaLabel="默认模型"
              placeholder="选择默认模型"
              value={modelValue}
              searchable
              options={models.map((model) => ({
                value: `${model.providerId}/${model.modelId}`,
                label: formatModelOptionLabel(model),
                description: `${model.providerId} · ${model.modelId}`,
                badge: model.isDefault === true ? '默认' : undefined
              }))}
              onChange={(key) => {
                const model = models.find(
                  (item) => `${item.providerId}/${item.modelId}` === key
                );
                if (model === undefined) return;
                onChange({
                  providerId: model.providerId,
                  modelId: model.modelId,
                  effort: model.defaultEffort ?? ''
                });
              }}
            />
          )}
        </div>
      </div>

      {selectedModel !== undefined &&
      selectedModel.efforts !== undefined &&
      selectedModel.efforts.length > 0 ? (
        <div className="quick-create__thinking">
          <span className="field-label">思考强度</span>
          <div className="quick-create__thinking-row">
            <button
              type="button"
              aria-pressed={draft.effort === ''}
              className={`thinking-pill${draft.effort === '' ? ' is-selected' : ''}`}
              onClick={() => onChange({ effort: '' })}
            >
              <span className="thinking-pill__label">跟随默认</span>
            </button>
            <ThinkingEffortPills
              efforts={selectedModel.efforts}
              value={draft.effort}
              {...(selectedModel.defaultEffort === undefined
                ? {}
                : { defaultEffort: selectedModel.defaultEffort })}
              onChange={(effort) => onChange({ effort })}
            />
          </div>
        </div>
      ) : null}

      {permissionModes.length > 1 ? (
        <div className="field quick-create__permission">
          <span className="field-label">默认权限</span>
          <StudioSelect
            ariaLabel="默认权限"
            size="sm"
            value={draft.permissionMode ?? 'inherit'}
            options={permissionOptions}
            onChange={(mode) =>
              onChange({
                permissionMode:
                  mode === 'inherit' ? undefined : (mode as ExecutionPermissionMode)
              })
            }
          />
        </div>
      ) : activeRuntime !== undefined ? (
        <p className="config-subline quick-create__permission-note">
          默认权限：
          {permissionModes.length === 1
            ? permissionModes[0] === 'full-access'
              ? '全自动'
              : (PERMISSION_MODE_LABELS[permissionModes[0]!] ?? permissionModes[0])
            : '全自动'}
          （可在每次对话前按需调整）
        </p>
      ) : null}

      <section className="quick-create__fold">
        <button
          type="button"
          className="quick-create__fold-head"
          aria-expanded={instructionsOpen}
          onClick={() => setInstructionsOpen((open) => !open)}
        >
          <FileText size={14} aria-hidden="true" />
          <span>角色指令</span>
          <span className="quick-create__fold-meta">
            {hasInstructions ? `已填写 ${draft.instructions.length.toLocaleString()} 字符` : '可选 · 未填写'}
          </span>
          <ChevronDown size={14} aria-hidden="true" />
        </button>
        {instructionsOpen ? (
          <div className="quick-create__fold-body">
            <label className="field">
              <span className="sr-only">角色指令</span>
              <textarea
                value={draft.instructions}
                rows={5}
                maxLength={100000}
                spellCheck={false}
                aria-label="角色指令"
                placeholder="描述这个智能体是谁、擅长什么、如何工作。"
                onChange={(event) => onChange({ instructions: event.target.value })}
              />
            </label>
            <div className="template-pills" role="group" aria-label="指令模板">
              {QUICK_INSTRUCTION_TEMPLATES.map((template) => (
                <button
                  key={template.label}
                  type="button"
                  className="template-pill"
                  onClick={() =>
                    onChange({
                      instructions:
                        draft.instructions.trim() === ''
                          ? template.text
                          : `${draft.instructions.trimEnd()}\n\n${template.text}`
                    })
                  }
                >
                  <Sparkles size={12} aria-hidden="true" />
                  {template.label}
                </button>
              ))}
            </div>
          </div>
        ) : null}
      </section>

      <section className="quick-create__fold">
        <button
          type="button"
          className="quick-create__fold-head"
          aria-expanded={skillsOpen}
          onClick={() => setSkillsOpen((open) => !open)}
        >
          <Sparkles size={14} aria-hidden="true" />
          <span>挂载技能</span>
          <span className="quick-create__fold-meta">
            {hasSkills ? `已选 ${draft.skillIds.length} 项技能` : '可选 · 未选择'}
          </span>
          <ChevronDown size={14} aria-hidden="true" />
        </button>
        {skillsOpen ? (
          <div className="quick-create__fold-body">
            <div className="quick-create__skills-head">
              <span className="config-subline">共享技能可直接挂载。</span>
              <button
                type="button"
                className="config-link"
                onClick={onOpenSkills}
                disabled={onOpenSkills === undefined}
              >
                <Upload size={13} aria-hidden="true" />
                从本机导入
              </button>
            </div>
            {skills.length === 0 ? (
              <p className="config-muted-block">技能库还没有可用技能。</p>
            ) : (
              <>
                {skills.length > 12 ? (
                  <label className="config-search quick-create__skill-search">
                    <Search size={14} aria-hidden="true" />
                    <input
                      type="search"
                      aria-label="搜索技能"
                      placeholder="搜索技能…"
                      value={skillQuery}
                      onChange={(event) => setSkillQuery(event.target.value)}
                    />
                  </label>
                ) : null}
                {visibleSkills.length === 0 ? (
                  <p className="config-muted-block">没有匹配的技能。</p>
                ) : (
                  <div
                    className="skill-pill-selector quick-create__skill-list"
                    role="group"
                    aria-label="挂载技能"
                  >
                    {visibleSkills.map((skill) => {
                      const selected = draft.skillIds.includes(skill.resourceId);
                      return (
                        <button
                          key={skill.resourceId}
                          type="button"
                          className={`skill-pill${selected ? ' is-selected' : ''}`}
                          aria-pressed={selected}
                          onClick={() =>
                            onChange({
                              skillIds: selected
                                ? draft.skillIds.filter((id) => id !== skill.resourceId)
                                : [...draft.skillIds, skill.resourceId]
                            })
                          }
                        >
                          <ActorAvatar
                            name={skill.name}
                            avatar={undefined}
                            size={16}
                            className="skill-pill__avatar"
                          />
                          {skill.name}
                        </button>
                      );
                    })}
                  </div>
                )}
              </>
            )}
          </div>
        ) : null}
      </section>
    </div>
  );
}
