import { useMemo, useState } from 'react';
import { Plus, Search, Sparkles } from 'lucide-react';

import type {
  ResourceSummary,
  RuntimeDiscoveryResult,
  RuntimeInstallation,
  RuntimeNativeStatus
} from '../chat/types.js';
import { chatApi } from '../../shared/api/client.js';
import { RuntimeBrandIcon } from '../runtimes/RuntimeBrandIcon.js';
import {
  formatRuntimeVersion,
  runtimeDisplayName
} from '../runtimes/runtimeCatalog.js';
import {
  SearchableModelPicker,
  ThinkingEffortPills,
  buildRuntimeBrandGroups,
  pickDefaultRuntimeModel
} from './RuntimeModelSelectors.js';
import {
  ActorAvatar,
  AvatarPickerPopover
} from './ActorAvatar.js';
import type { AgentCreateDraft, AgentDraftPatch } from './agentCreateTypes.js';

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

  const selectedRuntime = runtimes.find((runtime) => runtime.runtimeId === draft.runtimeId);
  const authStatus = status?.auth?.status;
  const models = status?.models ?? [];
  const defaultPick = pickDefaultRuntimeModel(models);
  const effectiveProviderId =
    draft.providerId !== ''
      ? draft.providerId
      : draft.modelId === ''
        ? defaultPick.providerId
        : '';
  const effectiveModelId =
    draft.modelId !== ''
      ? draft.modelId
      : draft.providerId === ''
        ? defaultPick.model?.modelId ?? ''
        : '';
  const selectedModel = models.find(
    (model) =>
      model.providerId === effectiveProviderId && model.modelId === effectiveModelId
  );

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

      <section className="quick-create__section" aria-labelledby="quick-runtime-heading">
        <header className="quick-create__section-header">
          <h3 id="quick-runtime-heading">运行环境</h3>
          <span className="config-subline">选择本机 CLI；未登录也可以先创建。</span>
        </header>
        {brandGroups.length === 0 ? (
          <p className="config-muted-block">还没有发现可用的本机 CLI。请先安装并完成登记。</p>
        ) : (
          <div className="quick-runtime-list" role="radiogroup" aria-label="运行环境">
            {brandGroups.map((group) => {
              const option =
                group.installations.find(
                  (item) => item.runtimeId === draft.runtimeId
                ) ?? group.preferred;
              const selected =
                option.runtimeId !== undefined && option.runtimeId === draft.runtimeId;
              const optionStatus =
                option.runtimeId === undefined
                  ? undefined
                  : runtimeStatuses[option.runtimeId];
              const ready = optionStatus?.auth?.status === 'present';
              return (
                <button
                  key={group.kind}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  className={`quick-runtime${selected ? ' is-selected' : ''}`}
                  disabled={registeringRuntimeKey !== null}
                  onClick={() => onSelectRuntime(option)}
                >
                  <RuntimeBrandIcon kind={group.kind} brand={group.brand} size={20} />
                  <span className="quick-runtime__name">{group.displayName}</span>
                  <span className="quick-runtime__version tabular-nums">
                    {option.version === undefined
                      ? '待检版本'
                      : formatRuntimeVersion(option.version)}
                  </span>
                  <span
                    className={`runtime-choice__dot${ready ? ' is-ready' : ''}`}
                    title={ready ? '已登录' : '账号未确认'}
                    aria-hidden="true"
                  />
                  {registeringRuntimeKey === option.key ? (
                    <span className="quick-runtime__busy">登记中…</span>
                  ) : !option.registered ? (
                    <span className="quick-runtime__tag">未登记</span>
                  ) : null}
                </button>
              );
            })}
          </div>
        )}
      </section>

      {selectedRuntime !== undefined ? (
        <section className="quick-create__section" aria-labelledby="quick-model-heading">
          <header className="quick-create__section-header">
            <h3 id="quick-model-heading">模型</h3>
          </header>
          {status === undefined ? (
            <p className="config-loading" role="status">
              正在读取 {selectedRuntime.kind} 的模型目录…
            </p>
          ) : models.length === 0 ? (
            <p className="config-muted-block">
              这个运行环境还没有报告可用模型；完成登录后会自动刷新。
            </p>
          ) : (
            <>
              <div className="quick-create__model-search">
                <SearchableModelPicker
                  models={models}
                  providerId={effectiveProviderId}
                  modelId={effectiveModelId}
                  onSelectProvider={(providerId) => {
                    const picked = pickDefaultRuntimeModel(models, providerId);
                    onChange({
                      providerId: picked.providerId,
                      modelId: picked.model?.modelId ?? '',
                      effort: picked.effort
                    });
                  }}
                  onSelectModel={(model) =>
                    onChange({
                      providerId: model.providerId,
                      modelId: model.modelId,
                      effort: model.defaultEffort ?? ''
                    })
                  }
                  emptyMessage="这个运行环境还没有报告可用模型。"
                />
              </div>
              {selectedModel?.efforts !== undefined && selectedModel.efforts.length > 0 ? (
                <div className="quick-create__thinking">
                  <span className="field-label">思考强度</span>
                  <ThinkingEffortPills
                    efforts={selectedModel.efforts}
                    value={draft.effort || selectedModel.defaultEffort || ''}
                    {...(selectedModel.defaultEffort === undefined
                      ? {}
                      : { defaultEffort: selectedModel.defaultEffort })}
                    onChange={(effort) => onChange({ effort })}
                  />
                </div>
              ) : null}
            </>
          )}

          {authStatus !== undefined && authStatus !== 'present' ? (
            <div className="runtime-login-hint" role="status">
              <span>这个 CLI 还没有确认登录；不影响先保存智能体。</span>
              <button
                type="button"
                className="quiet-button"
                onClick={() => {
                  void chatApi.openRuntimeLogin(draft.runtimeId).catch(() => undefined);
                }}
              >
                去登录
              </button>
            </div>
          ) : null}
          {status !== undefined ? (
            <button
              type="button"
              className="quiet-button"
              onClick={() => onRefreshStatus(draft.runtimeId)}
            >
              重新检查
            </button>
          ) : null}
        </section>
      ) : null}

      <section className="quick-create__section" aria-labelledby="quick-instructions-heading">
        <header className="quick-create__section-header">
          <h3 id="quick-instructions-heading">角色指令</h3>
          <span className="config-subline">可选；留空也能正常对话。</span>
        </header>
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
      </section>

      <section className="quick-create__section" aria-labelledby="quick-skills-heading">
        <header className="quick-create__section-header">
          <h3 id="quick-skills-heading">挂载技能（可选）</h3>
          <button
            type="button"
            className="config-link"
            onClick={onOpenSkills}
            disabled={onOpenSkills === undefined}
          >
            <Plus size={13} aria-hidden="true" />
            从本机导入
          </button>
        </header>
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
      </section>
    </div>
  );
}
