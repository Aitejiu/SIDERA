import { Clock, Cpu, ExternalLink, Layers, ServerCog } from 'lucide-react';

import type {
  ChatSummary,
  RoleSummary,
  RuntimeConfigSummary,
  RuntimeInstallation
} from '../chat/types.js';
import { missingLabel, statusLabel } from '../config/format.js';
import { RuntimeBrandIcon } from '../runtimes/RuntimeBrandIcon.js';
import {
  classifyInstallationOrigin,
  formatInstallationFriendlyLabel,
  formatRuntimeVersion,
  runtimeDisplayName,
  summarizeRuntimeCapabilities
} from '../runtimes/runtimeCatalog.js';

interface RoleOverviewProps {
  readonly role: RoleSummary;
  readonly configs: readonly RuntimeConfigSummary[];
  readonly runtimes: readonly RuntimeInstallation[];
  readonly chats: readonly ChatSummary[];
  readonly onOpenChat: (chatId: string) => void;
}

export function RoleOverview({ role, configs, runtimes, chats, onOpenChat }: RoleOverviewProps) {
  const config = configs.find((item) => item.runtimeConfigId === role.runtimeConfigId);
  const runtime = runtimes.find((item) => item.runtimeId === config?.runtimeId);
  const current = chats.find(
    (chat) => chat.currentExecutionId !== undefined || chat.currentInputId !== undefined
  );
  const recent = chats.slice(0, 5);

  return (
    <div className="role-overview">
      <div className="role-overview__main">
        <section className="config-section" aria-labelledby="role-current-heading">
          <div className="config-section__header">
            <h2 id="role-current-heading">当前工作</h2>
            <span className="config-section__hint">只读公开聊天与执行状态</span>
          </div>
          {current ? (
            <button type="button" className="config-work-card" onClick={() => onOpenChat(current.chatId)}>
              <div className="config-work-card__identity">
                <strong>{current.title}</strong>
                <span>{current.directory ?? '未关联项目目录'}</span>
              </div>
              <div className="config-work-card__facts">
                <span>执行 {current.currentExecutionState ? statusLabel(current.currentExecutionState) : '未在运行'}</span>
                <span>队列 {current.queuePaused ? '已暂停' : '正常'}</span>
                <span>更新 {new Date(current.updatedAt).toLocaleString()}</span>
              </div>
              <ExternalLink size={14} aria-hidden="true" />
            </button>
          ) : (
            <p className="config-muted-block" role="status">
              这个角色当前没有正在运行的聊天或执行。打开已有聊天或新建未发送聊天后，真实状态会显示在这里。
            </p>
          )}
        </section>

        <section className="config-section" aria-labelledby="role-recent-heading">
          <div className="config-section__header">
            <h2 id="role-recent-heading">最近聊天</h2>
            <span className="config-section__hint">{chats.length} 个真实聊天</span>
          </div>
          {recent.length === 0 ? (
            <p className="config-muted-block" role="status">
              还没有属于这个角色的聊天。这里不会生成虚构的最近活动或使用量。
            </p>
          ) : (
            <ul className="config-activity-list">
              {recent.map((chat) => (
                <li key={chat.chatId}>
                  <button type="button" className="config-activity" onClick={() => onOpenChat(chat.chatId)}>
                    <span className="config-activity__body">
                      <strong>{chat.title}</strong>
                      <span>
                        {chat.currentExecutionState
                          ? `当前执行 · ${statusLabel(chat.currentExecutionState)}`
                          : chat.currentInputId
                            ? '等待受理的输入'
                            : '无进行中的执行'}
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

      <aside className="role-overview__aside" aria-label="角色配置摘要">
        <h2 className="config-section__title">配置摘要</h2>
        <dl className="config-facts">
          <div>
            <dt>配置状态</dt>
            <dd>{role.archived ? '已归档' : role.runnable ? '配置完整' : '待补配置'}</dd>
          </div>
          <div>
            <dt>运行配置</dt>
            <dd>{config?.name ?? '未关联'}</dd>
          </div>
          <div>
            <dt>Runtime</dt>
            <dd>
              {runtime ? (
                <span
                  title={formatInstallationFriendlyLabel(runtime)}
                  style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}
                >
                  <RuntimeBrandIcon kind={runtime.kind} brand={runtime.brand} size={14} />
                  <span>
                    {runtimeDisplayName(runtime.kind, runtime.brand)} ·{' '}
                    {formatRuntimeVersion(runtime.version)} ·{' '}
                    {classifyInstallationOrigin(runtime.executablePath).label}
                  </span>
                </span>
              ) : (
                '未确认'
              )}
            </dd>
          </div>
          {runtime ? (
            <div>
              <dt>运行时能力</dt>
              <dd>{summarizeRuntimeCapabilities(runtime)}</dd>
            </div>
          ) : null}
          <div>
            <dt>模型覆盖</dt>
            <dd>
              {role.model
                ? `${role.model.providerId} / ${role.model.modelId}${role.model.variant ? ` · ${role.model.variant}` : ''}`
                : '跟随运行配置'}
            </dd>
          </div>
          <div>
            <dt>思考覆盖</dt>
            <dd>{role.thinking?.variant ?? '跟随运行配置'}</dd>
          </div>
          <div>
            <dt>指令长度</dt>
            <dd>{role.instructions.length.toLocaleString()} 字符</dd>
          </div>
          <div>
            <dt>Skill / MCP / 资源</dt>
            <dd>{role.resources.length} 个引用</dd>
          </div>
          <div>
            <dt>更新</dt>
            <dd>{new Date(role.updatedAt).toLocaleString()}</dd>
          </div>
        </dl>
        <section className="config-usage" aria-labelledby="role-usage-heading">
          <h3 id="role-usage-heading">近 30 天</h3>
          <dl className="config-facts">
            <div><dt>执行次数</dt><dd>未提供</dd></div>
            <div><dt>使用量</dt><dd>未提供</dd></div>
            <div><dt>费用</dt><dd>未提供</dd></div>
          </dl>
          <p>没有可核验的本机聚合来源；保留缺值位置，不生成伪统计。</p>
        </section>
        {role.missing.length > 0 ? (
          <div className="config-missing" role="status">
            <strong>仍需补齐</strong>
            <span>{role.missing.map(missingLabel).join('、')}</span>
          </div>
        ) : null}
        <div className="config-aside-icons" aria-hidden="true">
          <Cpu size={14} />
          <ServerCog size={14} />
          <Layers size={14} />
        </div>
      </aside>
    </div>
  );
}
