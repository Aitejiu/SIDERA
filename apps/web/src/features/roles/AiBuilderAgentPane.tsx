import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent
} from 'react';
import {
  ChevronDown,
  Pencil,
  Plus,
  Search,
  Send,
  Sparkles,
  Square,
  Wand2,
  X
} from 'lucide-react';

import type {
  AgentBuilderTurnSnapshot,
  ResourceSummary,
  RuntimeInstallation,
  RuntimeNativeStatus
} from '../chat/types.js';
import { chatApi } from '../../shared/api/client.js';
import { StudioSelect } from '../../shared/ui/StudioSelect.js';
import { ActorAvatar, AvatarPickerPopover } from './ActorAvatar.js';
import { RuntimeBrandIcon } from '../runtimes/RuntimeBrandIcon.js';
import {
  formatRuntimeVersion,
  runtimeDisplayName
} from '../runtimes/runtimeCatalog.js';
import { formatEffortLabel } from './RuntimeModelSelectors.js';
import { ChatMarkdown } from '../chat/ChatMarkdown.js';
import {
  BUILDER_INSPIRATION_PROMPTS,
  buildCurrentDraftSnapshot,
  createBuilderUuid,
  mergeBuilderDraft,
  type BuilderMessage
} from './AgentBuilderProtocol.js';
import type { AgentCreateDraft, AgentDraftPatch } from './agentCreateTypes.js';

export const POLL_INTERVAL_MS = 400;

function isBuilderRuntime(runtime: RuntimeInstallation): boolean {
  return (
    runtime.capabilities.execution?.status === 'supported' &&
    runtime.capabilities.execution?.constraints?.builderReadOnly === true
  );
}

function terminal(state: string): boolean {
  return state === 'succeeded' || state === 'failed' || state === 'interrupted' || state === 'unknown';
}

function thinkingVariant(
  efforts: readonly string[] | undefined
): string | undefined {
  if (efforts === undefined || efforts.length === 0) return undefined;
  return ['low', 'minimal', 'medium'].find((effort) => efforts.includes(effort));
}

function appliedFieldsLabel(fields: readonly string[]): string {
  return fields
    .map((field) => (field === 'Skills' ? '技能' : field))
    .join('、');
}

interface AiBuilderAgentPaneProps {
  readonly draft: AgentCreateDraft;
  readonly onChange: (patch: AgentDraftPatch) => void;
  readonly runtimes: readonly RuntimeInstallation[];
  readonly runtimeStatuses: Readonly<Record<string, RuntimeNativeStatus>>;
  readonly resources: readonly ResourceSummary[];
  readonly onRefreshStatus: (runtimeId: string) => void;
  readonly onSwitchToForm: () => void;
}

export function AiBuilderAgentPane({
  draft,
  onChange,
  runtimes,
  runtimeStatuses,
  resources,
  onRefreshStatus,
  onSwitchToForm
}: AiBuilderAgentPaneProps) {
  const builders = useMemo(() => runtimes.filter(isBuilderRuntime), [runtimes]);
  const [builderRuntimeId, setBuilderRuntimeId] = useState('');
  const [messages, setMessages] = useState<readonly BuilderMessage[]>([]);
  const [input, setInput] = useState('');
  const [activeExecutionId, setActiveExecutionId] = useState<string | null>(null);
  const activeAssistantIdRef = useRef<string | null>(null);
  const [draftStreaming, setDraftStreaming] = useState(false);
  const [appliedFields, setAppliedFields] = useState<readonly string[]>([]);
  const [instructionsOpen, setInstructionsOpen] = useState(false);
  const [skillPickerOpen, setSkillPickerOpen] = useState(false);
  const [skillQuery, setSkillQuery] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [stopError, setStopError] = useState<string | null>(null);
  const sessionIdRef = useRef(createBuilderUuid());
  const nativeSessionRef = useRef<{ runtimeId: string; sessionId: string } | null>(null);
  const requestedStatusRef = useRef<Set<string>>(new Set());
  const messageCounter = useRef(0);
  const messagesContainerRef = useRef<HTMLDivElement>(null);

  const draftRef = useRef(draft);
  draftRef.current = draft;

  useEffect(() => {
    const container = messagesContainerRef.current;
    if (container !== null) container.scrollTop = container.scrollHeight;
  }, [messages]);

  const chooseDefaultBuilder = useCallback(() => {
    if (builders.length === 0) return;
    const ready = builders.find((runtime) => {
      const status = runtimeStatuses[runtime.runtimeId];
      return status?.auth?.status === 'present' && status.models.length > 0;
    });
    const preferred = ready ?? builders[0]!;
    setBuilderRuntimeId(preferred.runtimeId);
  }, [builders, runtimeStatuses]);

  useEffect(() => {
    if (
      builderRuntimeId === '' ||
      !builders.some((runtime) => runtime.runtimeId === builderRuntimeId)
    ) {
      chooseDefaultBuilder();
    }
  }, [builderRuntimeId, builders, chooseDefaultBuilder]);

  const status = runtimeStatuses[builderRuntimeId];
  useEffect(() => {
    if (builderRuntimeId === '') return;
    if (status !== undefined && status.models.length > 0) return;
    if (requestedStatusRef.current.has(builderRuntimeId)) return;
    requestedStatusRef.current.add(builderRuntimeId);
    onRefreshStatus(builderRuntimeId);
  }, [builderRuntimeId, onRefreshStatus, status]);

  const builderRuntime = builders.find((runtime) => runtime.runtimeId === builderRuntimeId);
  const validSkillIds = useMemo(
    () => new Set(resources.filter((resource) => resource.kind === 'skill').map((resource) => resource.resourceId)),
    [resources]
  );

  const [selectedModelKey, setSelectedModelKey] = useState('');
  const builderModels = status?.models ?? [];
  const defaultModel =
    builderModels.find((model) => model.isDefault === true) ?? builderModels[0];
  const selectedModel =
    builderModels.find(
      (model) => `${model.providerId}/${model.modelId}` === selectedModelKey
    ) ?? defaultModel;
  const selectedModelKeyValue =
    selectedModel === undefined
      ? ''
      : `${selectedModel.providerId}/${selectedModel.modelId}`;

  useEffect(() => {
    if (selectedModelKey === '') return;
    if (builderModels.some((model) => `${model.providerId}/${model.modelId}` === selectedModelKey)) {
      return;
    }
    setSelectedModelKey('');
  }, [builderModels, selectedModelKey]);

  const pushMessage = (message: Omit<BuilderMessage, 'id'>): string => {
    const id = `builder-${++messageCounter.current}`;
    setMessages((current) => [...current, { ...message, id }]);
    return id;
  };

  const updateMessage = (id: string, patch: Partial<BuilderMessage>) => {
    setMessages((current) =>
      current.map((message) => (message.id === id ? { ...message, ...patch } : message))
    );
  };

  const pollTurn = useCallback(async (
    executionId: string,
    assistantId: string,
    signal: AbortSignal
  ): Promise<boolean> => {
    const snapshot: AgentBuilderTurnSnapshot = await chatApi.getAgentBuilderTurn(
      executionId,
      signal
    );
    if (signal.aborted) return true;
    if (snapshot.nativeSessionRef !== undefined) {
      nativeSessionRef.current = snapshot.nativeSessionRef;
    }
    if (!terminal(snapshot.state)) {
      if (snapshot.replyText.trim() !== '') {
        updateMessage(assistantId, {
          text: snapshot.replyText,
          status: 'streaming'
        });
      }
      setDraftStreaming(snapshot.draftStreaming === true);
      return false;
    }
    setDraftStreaming(false);
    setActiveExecutionId(null);
    activeAssistantIdRef.current = null;
    if (snapshot.state === 'succeeded') {
      if (snapshot.draft !== null) {
        const merged = mergeBuilderDraft(
          {
            name: draftRef.current.name,
            description: draftRef.current.description,
            instructions: draftRef.current.instructions,
            skillIds: draftRef.current.skillIds
          },
          snapshot.draft,
          validSkillIds
        );
        onChange(merged.next);
        setAppliedFields(merged.changedFields);
        updateMessage(assistantId, {
          text: snapshot.replyText || '已更新右侧配置草稿。',
          status: 'done',
          draftApplied: merged.changedFields.length > 0,
          ...(merged.changedFields.length === 0 ? { draftParseFailed: false } : {})
        });
      } else {
        updateMessage(assistantId, {
          text: snapshot.replyText || '这次回复没有产出可应用的配置草稿。',
          status: 'done',
          draftParseFailed: snapshot.draftParseFailed
        });
      }
    } else if (snapshot.state === 'failed') {
      updateMessage(assistantId, {
        text: snapshot.replyText || snapshot.errorMessage || '生成失败，请重试。',
        status: 'error',
        ...(snapshot.errorMessage === undefined ? {} : { errorMessage: snapshot.errorMessage })
      });
    } else {
      updateMessage(assistantId, {
        text: snapshot.replyText || '本次生成已停止。',
        status: 'interrupted'
      });
    }
    return true;
  }, [onChange, validSkillIds]);

  useEffect(() => {
    if (activeExecutionId === null) return;
    const controller = new AbortController();
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const assistantId = activeAssistantIdRef.current ?? '';
    const tick = () => {
      timer = setTimeout(() => {
        void pollTurn(activeExecutionId, assistantId, controller.signal)
          .then((isTerminal) => {
            if (cancelled || controller.signal.aborted || isTerminal) return;
            tick();
          })
          .catch((pollError: unknown) => {
            if (cancelled || controller.signal.aborted) return;
            setError(pollError instanceof Error ? pollError.message : String(pollError));
            setActiveExecutionId(null);
            activeAssistantIdRef.current = null;
            setDraftStreaming(false);
            if (assistantId !== '') {
              updateMessage(assistantId, {
                text: '观察生成状态暂时中断，可以重发或切换生成助手。',
                status: 'error'
              });
            }
          });
      }, POLL_INTERVAL_MS);
    };
    tick();
    return () => {
      cancelled = true;
      controller.abort();
      if (timer !== null) clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeExecutionId]);

  const send = async (prompt?: string) => {
    const text = (prompt ?? input).trim();
    if (text === '' || sending || activeExecutionId !== null) return;
    if (builderRuntime === undefined || selectedModel === undefined) {
      setError('生成助手尚未就绪；请完成登录或切换一个可用 CLI。');
      return;
    }
    setSending(true);
    setError(null);
    setStopError(null);
    setAppliedFields([]);
    setDraftStreaming(false);
    pushMessage({ role: 'user', text, status: 'done' });
    const assistantId = pushMessage({
      role: 'assistant',
      text: '正在构思方案…',
      status: 'streaming'
    });
    const effort = thinkingVariant(selectedModel.efforts);
    const targetRuntime =
      draftRef.current.runtimeId === ''
        ? undefined
        : runtimes.find((runtime) => runtime.runtimeId === draftRef.current.runtimeId);
    const supportsSkills =
      targetRuntime === undefined ||
      (targetRuntime.capabilities.resources?.status === 'supported' &&
        targetRuntime.capabilities.resources.constraints?.appendSystemPromptRefused !== true);
    try {
      const receipt = await chatApi.startAgentBuilderTurn({
        sessionId: sessionIdRef.current,
        operationId: createBuilderUuid(),
        runtimeId: builderRuntime.runtimeId,
        model: {
          providerId: selectedModel.providerId,
          modelId: selectedModel.modelId
        },
        ...(effort === undefined ? {} : { thinking: { variant: effort } }),
        authSource: 'native_current',
        userRequest: text,
        currentDraft: buildCurrentDraftSnapshot({
          name: draftRef.current.name,
          description: draftRef.current.description,
          instructions: draftRef.current.instructions,
          skillIds: draftRef.current.skillIds
        }),
        ...(targetRuntime === undefined
          ? {}
          : {
              targetRuntime: {
                kind: targetRuntime.kind,
                displayName: runtimeDisplayName(targetRuntime.kind, targetRuntime.brand),
                ...(draftRef.current.modelId === ''
                  ? {}
                  : { modelId: draftRef.current.modelId }),
                supportsSkills
              }
            }),
        ...(nativeSessionRef.current === null
          ? {}
          : { nativeSessionRef: nativeSessionRef.current })
      });
      setInput('');
      activeAssistantIdRef.current = assistantId;
      setActiveExecutionId(receipt.executionId);
    } catch (sendError) {
      const message = sendError instanceof Error ? sendError.message : String(sendError);
      setError(message);
      updateMessage(assistantId, {
        text: '生成助手暂时没有接受这次请求。可以重试或切换到表单手动填写。',
        status: 'error',
        errorMessage: message
      });
    } finally {
      setSending(false);
    }
  };

  const stop = async () => {
    if (activeExecutionId === null) return;
    setStopError(null);
    try {
      await chatApi.interruptAgentBuilderTurn(activeExecutionId, createBuilderUuid());
    } catch (interruptError) {
      setStopError(
        interruptError instanceof Error ? interruptError.message : String(interruptError)
      );
    }
  };

  const selectedSkills = resources.filter((resource) =>
    draft.skillIds.includes(resource.resourceId)
  );
  const availableSkills = useMemo(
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
  const filteredSkills = useMemo(() => {
    const query = skillQuery.trim().toLocaleLowerCase();
    if (query === '') return availableSkills;
    return availableSkills.filter((resource) =>
      `${resource.name} ${resource.description}`.toLocaleLowerCase().includes(query)
    );
  }, [availableSkills, skillQuery]);
  const targetModels =
    draft.runtimeId === '' ? [] : runtimeStatuses[draft.runtimeId]?.models ?? [];
  const targetModel = targetModels.find(
    (model) => model.providerId === draft.providerId && model.modelId === draft.modelId
  );
  const targetEfforts = targetModel?.efforts ?? [];
  const busy = sending || activeExecutionId !== null;

  const handleComposerKeyDown = (
    event: ReactKeyboardEvent<HTMLTextAreaElement>
  ) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key !== 'Enter' || event.shiftKey) return;
    event.preventDefault();
    if (!busy) void send();
  };

  return (
    <div className="ai-builder">
      <section className="ai-builder__chat" aria-label="AI 构建对话">
        <header className="ai-builder__header">
          <span className="ai-builder__badge">
            <Wand2 size={13} aria-hidden="true" />
            构建助手
          </span>
          <div className="ai-builder__carrier">
            <span className="sr-only">生成助手 CLI</span>
            <StudioSelect
              ariaLabel="生成助手 CLI"
              size="sm"
              placeholder={builders.length === 0 ? '没有可用的构建助手' : '选择生成助手 CLI'}
              value={builderRuntimeId}
              disabled={busy || builders.length === 0}
              options={builders.map((runtime) => ({
                value: runtime.runtimeId,
                label: `${runtimeDisplayName(runtime.kind, runtime.brand)} · ${formatRuntimeVersion(runtime.version)}`,
                description: runtime.executablePath,
                icon: (
                  <RuntimeBrandIcon kind={runtime.kind} brand={runtime.brand} size={14} />
                )
              }))}
              onChange={(runtimeId) => {
                setBuilderRuntimeId(runtimeId);
                setSelectedModelKey('');
                nativeSessionRef.current = null;
                setError(null);
              }}
            />
          </div>
          {status !== undefined && status.models.length > 0 ? (
            <div className="ai-builder__model">
              <span className="sr-only">AI 构建助手模型</span>
              <StudioSelect
                ariaLabel="AI 构建助手模型"
                size="sm"
                value={selectedModelKeyValue}
                disabled={busy}
                options={status.models.map((model) => {
                  const key = `${model.providerId}/${model.modelId}`;
                  return {
                    value: key,
                    label: model.displayName ?? model.modelId,
                    description: model.providerId
                  };
                })}
                onChange={(key) => {
                  setSelectedModelKey(key);
                  nativeSessionRef.current = null;
                }}
              />
            </div>
          ) : null}
          <span className="ai-builder__login-state">
            <span
              className={`runtime-choice__dot${
                status?.auth?.status === 'present' ? ' is-ready' : ''
              }`}
              aria-hidden="true"
            />
            {status?.auth?.status === 'present' ? '已登录' : '账号未确认'}
          </span>
        </header>

        <div className="ai-builder__messages" ref={messagesContainerRef}>
          {messages.length === 0 ? (
            <div className="ai-builder__welcome">
              <Sparkles size={18} aria-hidden="true" />
              <p>描述你想要的智能体，我会边聊边填好右侧配置。</p>
              <div className="ai-builder__pills" role="group" aria-label="灵感提示">
                {BUILDER_INSPIRATION_PROMPTS.map((prompt) => (
                  <button
                    key={prompt.label}
                    type="button"
                    className="template-pill"
                    disabled={busy}
                    onClick={() => void send(prompt.prompt)}
                  >
                    {prompt.label}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <ul className="ai-builder__thread">
              {messages.map((message) => (
                <li
                  key={message.id}
                  className={`ai-builder__message ai-builder__message--${message.role}${
                    message.status === 'error' ? ' is-error' : ''
                  }`}
                >
                  <div className="ai-builder__bubble">
                    {message.role === 'assistant' ? (
                      <ChatMarkdown source={message.text} />
                    ) : (
                      message.text
                    )}
                    {message.status === 'streaming' ? (
                      <span className="ai-builder__thinking">
                        {draftStreaming
                          ? '正在同步右侧配置草稿…'
                          : '正在生成…'}
                      </span>
                    ) : null}
                  </div>
                  {message.role === 'assistant' && message.status === 'done' ? (
                    <span className="ai-builder__meta">
                      {message.draftApplied ? '已同步更新右侧配置草稿' : '回复完成'}
                    </span>
                  ) : null}
                  {message.status === 'error' && message.errorMessage ? (
                    <details className="ai-builder__error">
                      <summary>查看错误详情</summary>
                      <code>{message.errorMessage}</code>
                    </details>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </div>

        {error ? <p className="form-error" role="alert">{error}</p> : null}
        {stopError ? <p className="form-error" role="alert">{stopError}</p> : null}

        <div className="ai-builder__composer">
          <label className="ai-builder__input">
            <span className="sr-only">告诉 AI 你想构建什么智能体</span>
            <textarea
              value={input}
              rows={2}
              aria-label="告诉 AI 你想构建什么智能体"
              placeholder="例如：一个严格的中文代码审查员，优先找回归与安全问题…"
              disabled={busy}
              onChange={(event) => setInput(event.target.value)}
              onKeyDown={handleComposerKeyDown}
            />
          </label>
          {activeExecutionId !== null ? (
            <button type="button" className="ai-builder__send is-stop" onClick={() => void stop()}>
              <Square size={13} aria-hidden="true" />
              停止
            </button>
          ) : (
            <button
              type="button"
              className="ai-builder__send"
              disabled={busy || input.trim() === '' || builderRuntime === undefined}
              onClick={() => void send()}
              aria-label="发送构建需求"
            >
              <Send size={14} aria-hidden="true" />
            </button>
          )}
        </div>
      </section>

      <aside className="ai-builder__preview" aria-label="智能体预览">
        <header className="ai-builder__preview-header">
          <span className="config-subline">
            {draftStreaming ? (
              <span className="ai-builder__sync">
                <Sparkles size={12} aria-hidden="true" />
                正在同步右侧配置草稿…
              </span>
            ) : (
              '实时预览'
            )}
          </span>
          <button type="button" className="role-secondary-link" onClick={onSwitchToForm}>
            展开完整表单
          </button>
        </header>
        <div className={`ai-builder__card${draftStreaming ? ' is-syncing' : ''}`}>
          <div className="ai-builder__card-header">
            <AvatarPickerPopover
              name={draft.name || '新智能体'}
              {...(draft.avatar === undefined ? {} : { avatar: draft.avatar })}
              onChange={(avatar) => onChange({ avatar: avatar ?? undefined })}
            />
            <div className="ai-builder__card-identity">
              <input
                className="ai-builder__name-input"
                aria-label="预览名称"
                value={draft.name}
                maxLength={200}
                autoComplete="off"
                placeholder="未命名的智能体"
                onChange={(event) => onChange({ name: event.target.value })}
              />
              <input
                className="ai-builder__description-input"
                aria-label="预览简介"
                value={draft.description}
                maxLength={2000}
                autoComplete="off"
                placeholder="一句话说明它擅长什么"
                onChange={(event) => onChange({ description: event.target.value })}
              />
            </div>
          </div>
          {appliedFields.length > 0 ? (
            <span className="ai-builder__applied" role="status">
              已更新 {appliedFieldsLabel(appliedFields)}
            </span>
          ) : null}

          <div className="ai-builder__card-rows">
            <div className="ai-builder__card-row">
              <span>运行环境</span>
              <StudioSelect
                ariaLabel="预览运行环境"
                size="sm"
                placeholder="尚未选择"
                value={draft.runtimeId}
                options={runtimes.map((runtime) => ({
                  value: runtime.runtimeId,
                  label: `${runtimeDisplayName(runtime.kind, runtime.brand)} · ${formatRuntimeVersion(runtime.version)}`,
                  description: runtime.executablePath,
                  icon: (
                    <RuntimeBrandIcon kind={runtime.kind} brand={runtime.brand} size={14} />
                  )
                }))}
                onChange={(runtimeId) =>
                  onChange({
                    runtimeId,
                    providerId: '',
                    modelId: '',
                    effort: ''
                  })
                }
              />
            </div>
            <div className="ai-builder__card-row">
              <span>默认模型</span>
              <StudioSelect
                ariaLabel="预览模型"
                size="sm"
                value={
                  draft.providerId === '' || draft.modelId === ''
                    ? ''
                    : `${draft.providerId}/${draft.modelId}`
                }
                disabled={targetModels.length === 0}
                searchable={targetModels.length > 8}
                placeholder={targetModels.length === 0 ? '跟随运行环境默认' : '选择模型'}
                options={targetModels.map((model) => ({
                  value: `${model.providerId}/${model.modelId}`,
                  label: model.displayName ?? model.modelId,
                  description: model.providerId,
                  badge: model.isDefault === true ? '默认' : undefined
                }))}
                onChange={(key) => {
                  const model = targetModels.find(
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
            </div>
            {targetEfforts.length > 0 ? (
              <div className="ai-builder__card-row">
                <span>思考强度</span>
                <StudioSelect
                  ariaLabel="预览思考强度"
                  size="sm"
                  value={draft.effort}
                  options={[
                    { value: '', label: '跟随默认' },
                    ...targetEfforts.map((effort) => ({
                      value: effort,
                      label: formatEffortLabel(effort)
                    }))
                  ]}
                  onChange={(effort) => onChange({ effort })}
                />
              </div>
            ) : null}
          </div>

          <div className="ai-builder__card-section">
            <button
              type="button"
              className="ai-builder__section-toggle"
              aria-expanded={instructionsOpen}
              onClick={() => setInstructionsOpen((open) => !open)}
            >
              <Pencil size={13} aria-hidden="true" />
              <span>系统指令</span>
              <span className="ai-builder__section-meta">
                {draft.instructions.trim() === ''
                  ? '未填写'
                  : `${draft.instructions.length.toLocaleString()} 字符`}
              </span>
              <ChevronDown size={13} aria-hidden="true" />
            </button>
            {instructionsOpen ? (
              <textarea
                className="ai-builder__instructions"
                aria-label="预览系统指令"
                value={draft.instructions}
                rows={8}
                maxLength={100000}
                spellCheck={false}
                placeholder="描述这个智能体是谁、擅长什么、如何工作。"
                onChange={(event) => onChange({ instructions: event.target.value })}
              />
            ) : draft.instructions.trim() !== '' ? (
              <p className="ai-builder__instructions-summary">
                {draft.instructions.trim().split('\n').slice(0, 3).join(' ')}
              </p>
            ) : null}
          </div>

          <div className="ai-builder__card-section">
            <div className="ai-builder__skills-head">
              <span className="ai-builder__section-toggle static">
                <Sparkles size={13} aria-hidden="true" />
                <span>挂载技能</span>
                <span className="ai-builder__section-meta">
                  {selectedSkills.length === 0 ? '未选择' : `${selectedSkills.length} 项`}
                </span>
              </span>
              <button
                type="button"
                className="config-link"
                aria-expanded={skillPickerOpen}
                onClick={() => setSkillPickerOpen((open) => !open)}
              >
                <Plus size={12} aria-hidden="true" />
                添加技能
              </button>
            </div>
            {selectedSkills.length > 0 ? (
              <div className="skill-pill-selector ai-builder__skill-pills">
                {selectedSkills.map((skill) => (
                  <span key={skill.resourceId} className="skill-pill is-selected">
                    {skill.name}
                    <button
                      type="button"
                      className="ai-builder__skill-remove"
                      aria-label={`移除技能 ${skill.name}`}
                      onClick={() =>
                        onChange({
                          skillIds: draft.skillIds.filter((id) => id !== skill.resourceId)
                        })
                      }
                    >
                      <X size={11} aria-hidden="true" />
                    </button>
                  </span>
                ))}
              </div>
            ) : null}
            {skillPickerOpen ? (
              <div className="ai-builder__skill-picker" role="group" aria-label="添加技能">
                <label className="config-search">
                  <Search size={13} aria-hidden="true" />
                  <input
                    type="search"
                    aria-label="搜索可添加技能"
                    placeholder="搜索技能…"
                    value={skillQuery}
                    onChange={(event) => setSkillQuery(event.target.value)}
                  />
                </label>
                <div className="ai-builder__skill-options">
                  {filteredSkills.length === 0 ? (
                    <p className="config-muted">没有匹配的技能。</p>
                  ) : (
                    filteredSkills.map((skill) => {
                      const selected = draft.skillIds.includes(skill.resourceId);
                      return (
                        <button
                          key={skill.resourceId}
                          type="button"
                          className={`ai-builder__skill-option${selected ? ' is-selected' : ''}`}
                          aria-pressed={selected}
                          onClick={() =>
                            onChange({
                              skillIds: selected
                                ? draft.skillIds.filter((id) => id !== skill.resourceId)
                                : [...draft.skillIds, skill.resourceId]
                            })
                          }
                        >
                          <ActorAvatar name={skill.name} size={16} />
                          <span>{skill.name}</span>
                          {selected ? <span className="config-subline">已选择</span> : null}
                        </button>
                      );
                    })
                  )}
                </div>
              </div>
            ) : null}
          </div>
        </div>
        {builders.length === 0 ? (
          <p className="config-notice config-notice--attention" role="status">
            没有安装支持只读构建的 CLI（Codex / Claude Code 等）。你仍可切换到表单手动创建。
          </p>
        ) : null}
      </aside>
    </div>
  );
}
