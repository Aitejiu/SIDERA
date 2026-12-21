import * as React from 'react';
import { Folder, Plus, Send, Sparkles } from 'lucide-react';
import { shortPath } from '../../shared/format';
import { DirectoryPicker } from '../../shared/directory-picker';
import { TargetMachinePicker } from '../../shared/federation/TargetMachinePicker';
import type {
  AgentProfile,
  AuthMode,
  RuntimeOverviewEntry
} from '../../shared/types';
import { Modal, Pick, type PickOption } from '../../shared/ui';
import type { ComposerPermissionMode } from './ComposerBanners';
import { PERMISSION_OPTIONS } from './useComposerBackend';

export interface ChatDraftHeroProps {
  readonly authMode: AuthMode;
  readonly profiles: readonly AgentProfile[];
  readonly runtimes: readonly RuntimeOverviewEntry[];
  readonly text: string;
  readonly onTextChange: (value: string) => void;
  readonly profileId: string;
  readonly onProfileChange: (value: string) => void;
  readonly runtimeId: string;
  readonly onRuntimeChange: (value: string) => void;
  readonly model: string;
  readonly onModelChange: (value: string) => void;
  readonly unbound: boolean;
  readonly cwd: string;
  readonly onDirectoryChange: (next: { readonly unbound: boolean; readonly cwd: string }) => void;
  readonly busy: boolean;
  readonly onSend: () => Promise<void> | void;
  readonly permissionMode: ComposerPermissionMode;
  readonly onPermissionModeChange: (mode: ComposerPermissionMode) => void;
  readonly targetMachineId?: string | null;
  readonly onTargetMachineChange?: (machineId: string | null) => void;
}

function deriveDraftRuntimeOptions(
  runtimes: readonly RuntimeOverviewEntry[]
): readonly PickOption<string>[] {
  const map = new Map<string, string>();
  for (const runtime of runtimes) {
    map.set(runtime.id, runtime.descriptor.brand?.name ?? runtime.id);
  }
  for (const fallback of ['claude', 'codex', 'antigravity', 'opencode', 'pi', 'dsh', 'muse']) {
    if (!map.has(fallback)) map.set(fallback, fallback);
  }
  return [...map.entries()].map(([id, name]) => ({
    value: id,
    label: `${name} (${id})`
  }));
}

export function ChatDraftHero(props: ChatDraftHeroProps): React.ReactElement {
  const [directoryOpen, setDirectoryOpen] = React.useState(false);
  const textareaRef = React.useRef<HTMLTextAreaElement | null>(null);

  React.useEffect(() => {
    try {
      textareaRef.current?.focus();
    } catch {
      // Focus is best-effort in embedded browsers.
    }
  }, []);

  const profileOptions: readonly PickOption<string>[] = React.useMemo(() => {
    const options = props.profiles.map((profile) => ({
      value: profile.id,
      label: `${profile.name} (${profile.id})`
    }));
    if (!options.some((option) => option.value === 'assistant')) {
      options.unshift({ value: 'assistant', label: '日常助手 (assistant)' });
    }
    if (!options.some((option) => option.value === props.profileId)) {
      options.push({ value: props.profileId, label: props.profileId });
    }
    return options;
  }, [props.profiles, props.profileId]);

  const runtimeOptions = React.useMemo(
    () => deriveDraftRuntimeOptions(props.runtimes),
    [props.runtimes]
  );

  const capsules = props.unbound
    ? [
        '帮我把一个想法拆成清晰步骤',
        '起草一段简洁得体的回复',
        '用通俗语言解释一个概念',
        '帮我生成今天的执行计划'
      ]
    : [
        '总结当前工作区结构',
        '生成一份分步实施计划',
        '修复最近的失败测试',
        '解释这个项目的核心架构'
      ];

  const directoryLabel = props.unbound
    ? '📁 未绑定目录（日常秒聊）'
    : `📁 ${shortPath(props.cwd || '未选择目录', 26)}`;

  const send = (): void => {
    if (props.busy || props.text.trim().length === 0) return;
    void props.onSend();
  };

  return (
    <section
      className="chat-draft-hero"
      data-testid="chat-draft-hero"
      data-draft-slot="__new__"
      aria-label="新建对话草稿"
    >
      <div className="chat-draft-hero-inner">
        <div className="chat-draft-badge">
          <Sparkles size={15} aria-hidden="true" />
          新对话草稿槽 · 未写入磁盘，发送时原子创建
        </div>
        <h2 className="chat-draft-title">今天想一起完成什么？</h2>
        <p className="small muted chat-draft-hint">
          切换智能体、工作目录、模型或思考档位都不会丢失当前草稿；首句发送前不会调用创建会话接口。
        </p>

        <div className="chat-draft-controls row wrap">
          <button
            type="button"
            className="btn subtle sm draft-directory-btn"
            aria-label="选择工作目录"
            onClick={() => setDirectoryOpen(true)}
          >
            <Folder size={13} aria-hidden="true" />
            {directoryLabel}
            <span aria-hidden="true">▾</span>
          </button>
          <Pick
            ariaLabel="草稿智能体"
            value={props.profileId}
            options={profileOptions}
            onChange={props.onProfileChange}
          />
          <Pick
            ariaLabel="草稿运行时"
            value={props.runtimeId}
            options={runtimeOptions}
            onChange={props.onRuntimeChange}
          />
          <input
            className="input draft-model-input mono"
            aria-label="草稿模型"
            placeholder="模型（可选）"
            value={props.model}
            onChange={(event) => props.onModelChange(event.target.value)}
          />
          <Pick
            ariaLabel="权限模式"
            value={props.permissionMode}
            options={PERMISSION_OPTIONS}
            onChange={props.onPermissionModeChange}
          />
        </div>
        {props.onTargetMachineChange ? (
          <TargetMachinePicker
            value={props.targetMachineId ?? null}
            onChange={props.onTargetMachineChange}
          />
        ) : null}

        <div className="chat-draft-composer">
          <textarea
            ref={textareaRef}
            className="textarea chat-draft-textarea"
            aria-label="新对话消息内容"
            placeholder="直接输入第一条消息…（⌘/Ctrl+Enter 发送）"
            value={props.text}
            onChange={(event) => props.onTextChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                send();
              }
            }}
          />
          <div className="row between wrap">
            <span className="small muted">
              {props.unbound ? '日常秒聊：不绑定工作目录' : `工作目录：${props.cwd}`}
            </span>
            <button
              type="button"
              className="btn primary"
              disabled={props.busy || props.text.trim().length === 0}
              onClick={send}
            >
              <Send size={14} aria-hidden="true" />
              {props.busy ? '创建并发送中…' : '发送第一条消息'}
            </button>
          </div>
        </div>

        <div className="chat-draft-capsules" aria-label="开场快捷胶囊">
          {capsules.map((capsule) => (
            <button
              key={capsule}
              type="button"
              className="btn ghost sm draft-capsule"
              data-testid="draft-hero-capsule"
              onClick={() => {
                props.onTextChange(capsule);
                try {
                  textareaRef.current?.focus();
                } catch {
                  // Ignore focus errors.
                }
              }}
            >
              <Plus size={12} aria-hidden="true" />
              {capsule}
            </button>
          ))}
        </div>
      </div>

      <Modal
        open={directoryOpen}
        title="选择工作目录"
        width={640}
        onClose={() => setDirectoryOpen(false)}
        footer={
          <button type="button" className="btn ghost" onClick={() => setDirectoryOpen(false)}>
            完成
          </button>
        }
      >
        <div className="col">
          <div className="row between wrap">
            <span className="small muted">不绑定目录时进入日常秒聊，使用隔离空目录。</span>
            <button
              type="button"
              className="btn subtle sm"
              onClick={() => {
                props.onDirectoryChange({ unbound: true, cwd: '' });
                setDirectoryOpen(false);
              }}
            >
              使用未绑定目录（日常秒聊）
            </button>
          </div>
          <DirectoryPicker
            authMode={props.authMode}
            value={props.unbound ? '' : props.cwd}
            onChange={(path) => {
              props.onDirectoryChange({ unbound: false, cwd: path });
              setDirectoryOpen(false);
            }}
          />
        </div>
      </Modal>
    </section>
  );
}
