import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Send, Sparkles, Square, Wand2 } from 'lucide-react';

import type {
  AgentBuilderTurnSnapshot,
  ResourceSummary,
  RuntimeInstallation,
  RuntimeNativeStatus
} from '../chat/types.js';
import { chatApi } from '../../shared/api/client.js';
import { StudioSelect } from '../../shared/ui/StudioSelect.js';
import { ActorAvatar } from './ActorAvatar.js';
import { RuntimeBrandIcon } from '../runtimes/RuntimeBrandIcon.js';
import { runtimeDisplayName, formatRuntimeVersion } from '../runtimes/runtimeCatalog.js';
import { ChatMarkdown } from '../chat/ChatMarkdown.js';
import {
  BUILDER_INSPIRATION_PROMPTS,
  buildCurrentDraftSnapshot,
  createBuilderUuid,
  mergeBuilderDraft,
  type BuilderMessage
} from './AgentBuilderProtocol.js';
import type { AgentCreateDraft, AgentDraftPatch } from './agentCreateTypes.js';

const POLL_INTERVAL_MS = 350;

function isBuilderRuntime(runtime: RuntimeInstallation): boolean {
  return (
    runtime.capabilities.execution?.status === 'supported' &&
    runtime.capabilities.execution?.constraints?.builderReadOnly === true
  );
}

function terminal(state: string): boolean {
  return state === 'succeeded' || state === 'failed' || state === 'interrupted' || state === 'unknown';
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

  const pollTurn = useCallback(async (executionId: string, assistantId: string) => {
    const snapshot: AgentBuilderTurnSnapshot = await chatApi.getAgentBuilderTurn(executionId);
    if (snapshot.nativeSessionRef !== undefined) {
      nativeSessionRef.current = snapshot.nativeSessionRef;
    }
    if (!terminal(snapshot.state)) {
      return;
    }
    setActiveExecutionId(null);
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
  }, [onChange, validSkillIds]);

  useEffect(() => {
    if (activeExecutionId === null) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const assistant = messages.find((message) => message.status === 'streaming');
    const assistantId = assistant?.id ?? '';
    const tick = () => {
      timer = setTimeout(() => {
        void pollTurn(activeExecutionId, assistantId)
          .then(() => {
            if (cancelled) return;
            tick();
          })
          .catch((pollError: unknown) => {
            if (cancelled) return;
            setError(pollError instanceof Error ? pollError.message : String(pollError));
            setActiveExecutionId(null);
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
    const userMessage = pushMessage({ role: 'user', text, status: 'done' });
    void userMessage;
    const assistantId = pushMessage({
      role: 'assistant',
      text: '正在构思方案…',
      status: 'streaming'
    });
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
  const targetModels =
    draft.runtimeId === '' ? [] : runtimeStatuses[draft.runtimeId]?.models ?? [];
  const busy = sending || activeExecutionId !== null;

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
          <span className="config-subline">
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
                      <span className="ai-builder__thinking">正在生成…</span>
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
              onKeyDown={(event) => {
                if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                  event.preventDefault();
                  void send();
                }
              }}
            />
          </label>
          {activeExecutionId !== null ? (
            <button type="button" className="quiet-button" onClick={() => void stop()}>
              <Square size={13} aria-hidden="true" />
              停止
            </button>
          ) : (
            <button
              type="button"
              className="primary-button"
              disabled={busy || input.trim() === '' || builderRuntime === undefined}
              onClick={() => void send()}
            >
              <Send size={13} aria-hidden="true" />
              发送
            </button>
          )}
        </div>
      </section>

      <aside className="ai-builder__preview" aria-label="智能体预览">
        <header className="ai-builder__preview-header">
          <span className="config-subline">实时预览</span>
          <button type="button" className="role-secondary-link" onClick={onSwitchToForm}>
            切换到表单微调
          </button>
        </header>
        <div className="ai-builder__card">
          <div className="ai-builder__card-title">
            <ActorAvatar
              name={draft.name || '新智能体'}
              {...(draft.avatar === undefined ? {} : { avatar: draft.avatar })}
              size={40}
            />
            <div>
              <strong>{draft.name || '未命名的智能体'}</strong>
              <span>{draft.description || '还没有简介'}</span>
            </div>
          </div>
          <div className="ai-builder__card-row">
            <span className="config-subline">运行环境</span>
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
            <span className="config-subline">模型</span>
            <StudioSelect
              ariaLabel="预览模型"
              size="sm"
              value={draft.modelId}
              disabled={targetModels.length === 0}
              placeholder={targetModels.length === 0 ? '跟随运行环境默认' : '选择模型'}
              options={[
                {
                  value: '',
                  label:
                    targetModels.length === 0 ? '跟随运行环境默认' : '选择模型',
                  disabled: targetModels.length > 0
                },
                ...targetModels.map((model) => ({
                  value: model.modelId,
                  label: model.displayName ?? model.modelId,
                  description: model.providerId
                }))
              ]}
              onChange={(modelId) => {
                const model = targetModels.find((item) => item.modelId === modelId);
                if (model === undefined) return;
                onChange({
                  providerId: model.providerId,
                  modelId: model.modelId,
                  effort: model.defaultEffort ?? ''
                });
              }}
            />
          </div>
          <div className="ai-builder__card-row ai-builder__card-row--stack">
            <span className="config-subline">系统指令</span>
            {draft.instructions.trim() === '' ? (
              <span className="config-muted">还没有指令</span>
            ) : (
              <details>
                <summary>预览指令</summary>
                <pre>{draft.instructions}</pre>
              </details>
            )}
          </div>
          <div className="ai-builder__card-row ai-builder__card-row--stack">
            <span className="config-subline">技能</span>
            {selectedSkills.length === 0 ? (
              <span className="config-muted">未挂载技能</span>
            ) : (
              <div className="skill-pill-selector">
                {selectedSkills.map((skill) => (
                  <span key={skill.resourceId} className="skill-pill is-selected">
                    {skill.name}
                  </span>
                ))}
              </div>
            )}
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
