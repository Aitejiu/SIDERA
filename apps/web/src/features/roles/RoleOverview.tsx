import { Clock, ExternalLink, MessageSquare } from 'lucide-react';

import type {
  ChatSummary,
  RoleSummary,
  RuntimeConfigSummary,
  RuntimeInstallation
} from '../chat/types.js';
import { missingLabel, statusLabel } from '../config/format.js';
import { RuntimeBrandIcon } from '../runtimes/RuntimeBrandIcon.js';
import {
  formatInstallationFriendlyLabel,
  formatRuntimeVersion,
  runtimeDisplayName
} from '../runtimes/runtimeCatalog.js';
import { formatEffortLabel } from './RuntimeModelSelectors.js';

interface RoleOverviewProps {
  readonly role: RoleSummary;
  readonly configs: readonly RuntimeConfigSummary[];
  readonly runtimes: readonly RuntimeInstallation[];
  readonly chats: readonly ChatSummary[];
  readonly onOpenChat: (chatId: string) => void;
  readonly onStartChat?: () => void;
  readonly onEditSettings?: () => void;
}

export function RoleOverview({
  role,
  configs,
  runtimes,
  chats,
  onOpenChat,
  onStartChat,
  onEditSettings
}: RoleOverviewProps) {
  const config = configs.find((item) => item.runtimeConfigId === role.runtimeConfigId);
  const runtime = runtimes.find((item) => item.runtimeId === config?.runtimeId);
  const effectiveModel = role.model ?? config?.model ?? config?.nativeDefaults?.model;
  const effectiveThinking =
    role.thinking?.variant ??
    config?.thinking?.variant ??
    config?.nativeDefaults?.thinking?.variant;
  const authText =
    config?.authSource === 'native_current'
      ? '本机当前账号'
      : config?.authSource === 'workbench_credential'
        ? '工作台 API Key'
        : config === undefined
          ? '未配置'
          : '沿用配置凭据';
  const current = chats.find(
    (chat) => chat.currentExecutionId !== undefined || chat.currentInputId !== undefined
  );
  const recent = chats.slice(0, 8);
  const instructionsTrimmed = role.instructions.trim();

  return (
    <div className="role-overview">
      <div className="role-overview__main">
        {current ? (
          <section className="config-section" aria-labelledby="role-current-heading">
            <div className="config-section__header">
              <h2 id="role-current-heading">正在进行</h2>
              <span className="config-section__hint">实时执行状态</span>
            </div>
            <button
              type="button"
              className="config-work-card"
              onClick={() => onOpenChat(current.chatId)}
            >
              <div className="config-work-card__identity">
                <strong>{current.title}</strong>
                <span>{current.directory ?? '未关联项目目录'}</span>
              </div>
              <div className="config-work-card__facts">
                <span>
                  执行 {current.currentExecutionState ? statusLabel(current.currentExecutionState) : '未在运行'}
                </span>
                <span>队列 {current.queuePaused ? '已暂停' : '正常'}</span>
                <span>更新 {new Date(current.updatedAt).toLocaleString()}</span>
              </div>
              <ExternalLink size={14} aria-hidden="true" />
            </button>
          </section>
        ) : null}

        <section className="config-section" aria-labelledby="role-recent-heading">
          <div className="config-section__header">
            <h2 id="role-recent-heading">最近对话</h2>
            <span className="config-section__hint tabular-nums">{chats.length} 个对话</span>
          </div>
          {recent.length === 0 ? (
            <div className="role-overview-empty" role="status">
              <p className="role-overview-empty__title">还没有和这个智能体的对话</p>
              <p className="role-overview-empty__desc">
                {role.archived
                  ? '该智能体已归档，无法发起新对话。'
                  : role.runnable
                    ? '配置已就绪，可以直接开启第一段对话。'
                    : '补齐运行与模型配置后即可开始对话。'}
              </p>
              {!role.archived && role.runnable && onStartChat ? (
                <button type="button" className="primary-button" onClick={onStartChat}>
                  <MessageSquare size={14} aria-hidden="true" />
                  开始第一段对话
                </button>
              ) : !role.archived && !role.runnable && onEditSettings ? (
                <button type="button" className="quiet-button" onClick={onEditSettings}>
                  前往补齐配置
                </button>
              ) : null}
            </div>
          ) : (
            <ul className="config-activity-list">
              {recent.map((chat) => (
                <li key={chat.chatId}>
                  <button
                    type="button"
                    className="config-activity"
                    onClick={() => onOpenChat(chat.chatId)}
                  >
                    <span className="config-activity__body">
                      <strong>{chat.title}</strong>
                      <span>
                        {chat.currentExecutionState
                          ? `当前执行 · ${statusLabel(chat.currentExecutionState)}`
                          : chat.currentInputId
                            ? '等待受理的输入'
                            : chat.directory ?? '空闲'}
                      </span>
                    </span>
                    <span className="config-activity__meta">
                      <Clock size={13} aria-hidden="true" />
                      <time dateTime={chat.updatedAt}>
                        {new Date(chat.updatedAt).toLocaleDateString()}
                      </time>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>

      <aside className="role-overview__aside" aria-label="当前配置">
        <div className="role-overview__aside-header">
          <h2 className="config-section__title">当前配置</h2>
          {onEditSettings ? (
            <button type="button" className="config-link" onClick={onEditSettings}>
              修改
            </button>
          ) : null}
        </div>
        <dl className="config-facts">
          <div>
            <dt>Runtime</dt>
            <dd>
              {runtime ? (
                <span
                  title={formatInstallationFriendlyLabel(runtime)}
                  className="role-overview__runtime"
                >
                  <RuntimeBrandIcon kind={runtime.kind} brand={runtime.brand} size={14} />
                  <span>
                    {runtimeDisplayName(runtime.kind, runtime.brand)} ·{' '}
                    <span className="tabular-nums">{formatRuntimeVersion(runtime.version)}</span>
                  </span>
                </span>
              ) : (
                '未配置'
              )}
            </dd>
          </div>
          <div>
            <dt>模型</dt>
            <dd className="config-mono">
              {effectiveModel
                ? `${effectiveModel.providerId} / ${effectiveModel.modelId}`
                : '未配置'}
            </dd>
          </div>
          <div>
            <dt>思考强度</dt>
            <dd>{effectiveThinking ? formatEffortLabel(effectiveThinking) : '默认'}</dd>
          </div>
          <div>
            <dt>认证方式</dt>
            <dd>{authText}</dd>
          </div>
          <div>
            <dt>系统指令</dt>
            <dd>
              {instructionsTrimmed.length > 0
                ? `${instructionsTrimmed.length.toLocaleString()} 字符`
                : '未填写'}
            </dd>
          </div>
          <div>
            <dt>已挂载能力</dt>
            <dd className="tabular-nums">{role.resources.length} 项</dd>
          </div>
        </dl>
        {role.missing.length > 0 ? (
          <div className="config-missing" role="status">
            <strong>仍需补齐</strong>
            <span>{role.missing.map(missingLabel).join('、')}</span>
          </div>
        ) : null}
      </aside>
    </div>
  );
}
