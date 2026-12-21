import * as React from 'react';
import { Brain, Plus, Save, Trash2 } from 'lucide-react';
import { apiFetch, apiRequest, errorMessage } from '../../shared/api';
import { formatTime } from '../../shared/format';
import type {
  ManagedMemory,
  ManagedMemoryListResponse,
  ManagedMemoryUpsertResponse,
  MemoryScope
} from '../../shared/types';
import {
  EmptyState,
  Pick,
  SearchBox,
  Spinner,
  Tabs,
  askConfirm,
  notice,
  type PickOption
} from '../../shared/ui';
import type { ConnectionsTab } from './ConnectionsShelf';

export interface MemoryPanelProps {
  readonly tab: ConnectionsTab;
  readonly onTabChange: (tab: ConnectionsTab) => void;
  readonly machineScope?: React.ReactNode;
}

interface MemoryDraft {
  title: string;
  content: string;
  scope: MemoryScope;
  scopeTarget: string;
  tagsText: string;
}

const EMPTY_DRAFT: MemoryDraft = {
  title: '',
  content: '',
  scope: 'global',
  scopeTarget: '',
  tagsText: ''
};

const SCOPE_FILTER_OPTIONS: readonly PickOption<string>[] = [
  { value: '', label: '全部作用域' },
  { value: 'global', label: '全局 (global)' },
  { value: 'project', label: '项目 (project)' },
  { value: 'role', label: '角色 (role)' }
];

const SCOPE_OPTIONS: readonly PickOption<MemoryScope>[] = [
  { value: 'global', label: '全局 (global)' },
  { value: 'project', label: '项目 (project)' },
  { value: 'role', label: '角色 (role)' }
];

function scopeLabel(scope: MemoryScope): string {
  if (scope === 'global') return '全局';
  if (scope === 'project') return '项目';
  return '角色';
}

function draftFromMemory(memory: ManagedMemory): MemoryDraft {
  return {
    title: memory.title,
    content: memory.content,
    scope: memory.scope,
    scopeTarget: memory.scopeTarget ?? '',
    tagsText: memory.tags.join(', ')
  };
}

export function MemoryPanel(props: MemoryPanelProps): React.ReactElement {
  const [memories, setMemories] = React.useState<ManagedMemory[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [query, setQuery] = React.useState('');
  const [scopeFilter, setScopeFilter] = React.useState('');
  const [selectedId, setSelectedId] = React.useState<string | null>(null);
  const [isNew, setIsNew] = React.useState(false);
  const [draft, setDraft] = React.useState<MemoryDraft>(EMPTY_DRAFT);
  const [saving, setSaving] = React.useState(false);

  const loadMemories = React.useCallback(async (): Promise<void> => {
    setLoading(true);
    try {
      const params = new URLSearchParams();
      if (query.trim().length > 0) params.set('q', query.trim());
      if (scopeFilter) params.set('scope', scopeFilter);
      const suffix = params.toString();
      const response = await apiFetch<ManagedMemoryListResponse>(
        `/api/connections/memories${suffix ? `?${suffix}` : ''}`
      );
      setMemories(Array.isArray(response?.memories) ? response.memories : []);
    } catch (error) {
      notice(errorMessage(error), 'bad');
    } finally {
      setLoading(false);
    }
  }, [query, scopeFilter]);

  React.useEffect(() => {
    void loadMemories();
  }, [loadMemories]);

  const visibleMemories = React.useMemo(() => {
    const keyword = query.trim().toLowerCase();
    return memories.filter((memory) => {
      if (scopeFilter && memory.scope !== scopeFilter) return false;
      if (!keyword) return true;
      return (
        memory.title.toLowerCase().includes(keyword) ||
        memory.content.toLowerCase().includes(keyword) ||
        memory.tags.some((tag) => tag.toLowerCase().includes(keyword)) ||
        (memory.scopeTarget ?? '').toLowerCase().includes(keyword)
      );
    });
  }, [memories, query, scopeFilter]);

  const selectMemory = (memory: ManagedMemory): void => {
    setSelectedId(memory.id);
    setIsNew(false);
    setDraft(draftFromMemory(memory));
  };

  const startNew = (): void => {
    setSelectedId(null);
    setIsNew(true);
    setDraft(EMPTY_DRAFT);
  };

  const saveMemory = async (): Promise<void> => {
    if (draft.title.trim().length === 0) {
      notice('请填写记忆标题', 'warn');
      return;
    }
    if (draft.content.trim().length === 0) {
      notice('请填写记忆正文', 'warn');
      return;
    }
    setSaving(true);
    try {
      const payload = {
        title: draft.title.trim(),
        content: draft.content,
        scope: draft.scope,
        scopeTarget: draft.scopeTarget.trim() || null,
        tags: draft.tagsText
          .split(/[,，]/)
          .map((tag) => tag.trim())
          .filter((tag) => tag.length > 0)
      };
      const response =
        isNew || !selectedId
          ? await apiRequest<ManagedMemoryUpsertResponse>(
              'POST',
              '/api/connections/memories',
              payload
            )
          : await apiRequest<ManagedMemoryUpsertResponse>(
              'PUT',
              `/api/connections/memories/${encodeURIComponent(selectedId)}`,
              payload
            );
      const memory = response.memory;
      setMemories((previous) => {
        const exists = previous.some((entry) => entry.id === memory.id);
        return exists
          ? previous.map((entry) => (entry.id === memory.id ? memory : entry))
          : [memory, ...previous];
      });
      setSelectedId(memory.id);
      setIsNew(false);
      setDraft(draftFromMemory(memory));
      notice('受管记忆已保存', 'ok');
    } catch (error) {
      notice(errorMessage(error), 'bad');
    } finally {
      setSaving(false);
    }
  };

  const deleteMemory = async (): Promise<void> => {
    if (isNew || !selectedId) {
      setSelectedId(null);
      setIsNew(false);
      setDraft(EMPTY_DRAFT);
      return;
    }
    const confirmed = await askConfirm({
      title: '删除受管记忆',
      message: `确定删除记忆「${draft.title || selectedId}」吗？`,
      confirmLabel: '删除记忆',
      danger: true
    });
    if (!confirmed) return;
    try {
      await apiRequest('DELETE', `/api/connections/memories/${encodeURIComponent(selectedId)}`);
      setMemories((previous) => previous.filter((entry) => entry.id !== selectedId));
      setSelectedId(null);
      setIsNew(false);
      setDraft(EMPTY_DRAFT);
      notice('受管记忆已删除', 'ok');
    } catch (error) {
      notice(errorMessage(error), 'bad');
    }
  };

  return (
    <div className="panel-split memory-studio">
      <aside className="panel-shelf">
        {props.machineScope}
        <div className="shelf-head">
          <div className="shelf-title-row">
            <h1>连接与凭据</h1>
          </div>
          <Tabs
            ariaLabel="连接面板切换"
            active={props.tab}
            onChange={(next) => props.onTabChange(next as ConnectionsTab)}
            tabs={[
              { id: 'mcps', label: 'MCP 服务' },
              { id: 'secrets', label: '凭据保险箱' },
              { id: 'memories', label: '受管记忆' }
            ]}
          />
          <SearchBox
            value={query}
            onChange={setQuery}
            placeholder="搜索受管记忆标题 / 正文 / 标签"
            ariaLabel="搜索受管记忆"
          />
          <div className="row wrap">
            <div className="grow" style={{ minWidth: 150 }}>
              <Pick
                ariaLabel="记忆作用域筛选"
                value={scopeFilter}
                options={SCOPE_FILTER_OPTIONS}
                onChange={setScopeFilter}
              />
            </div>
            <button type="button" className="btn primary sm" onClick={startNew}>
              <Plus size={13} aria-hidden="true" />
              新建记忆
            </button>
          </div>
        </div>
        <div className="shelf-list">
          {loading ? (
            <Spinner label="读取受管记忆库…" />
          ) : visibleMemories.length === 0 ? (
            <EmptyState
              title="暂无受管记忆"
              hint="新建一条记忆，彻底告别记忆黑盒。"
            />
          ) : (
            visibleMemories.map((memory) => (
              <button
                key={memory.id}
                type="button"
                className={`shelf-item ${selectedId === memory.id && !isNew ? 'active' : ''}`}
                onClick={() => selectMemory(memory)}
              >
                <Brain size={17} aria-hidden="true" style={{ marginTop: 2 }} />
                <span className="shelf-item-main">
                  <span className="shelf-item-title">
                    <span>{memory.title}</span>
                    <span className="chip">{scopeLabel(memory.scope)}</span>
                  </span>
                  <span className="small muted truncate">{memory.content}</span>
                  {memory.tags.length > 0 ? (
                    <span className="row wrap">
                      {memory.tags.map((tag) => (
                        <span className="chip" key={tag}>
                          #{tag}
                        </span>
                      ))}
                    </span>
                  ) : null}
                  <span className="small muted">{formatTime(memory.updatedAt)}</span>
                </span>
              </button>
            ))
          )}
        </div>
      </aside>

      <section className="panel-detail">
        <div className="detail-head">
          <div className="detail-title-row">
            <div className="detail-title-block">
              <div className="row wrap">
                <h2>受管记忆库</h2>
                {isNew ? <span className="chip accent">新建</span> : null}
              </div>
              <div className="detail-subtitle">
                <Brain size={14} aria-hidden="true" />
                <span>原子落盘 0600 · 支持全局 / 项目 / 角色作用域与关键词检索</span>
              </div>
            </div>
            <div className="detail-actions">
              {isNew || selectedId ? (
                <button type="button" className="btn danger" onClick={() => void deleteMemory()}>
                  <Trash2 size={14} aria-hidden="true" />
                  删除记忆
                </button>
              ) : null}
              <button
                type="button"
                className="btn primary"
                onClick={() => void saveMemory()}
                disabled={saving || (!isNew && !selectedId)}
              >
                <Save size={14} aria-hidden="true" />
                {saving ? '保存中…' : '保存记忆'}
              </button>
            </div>
          </div>
        </div>
        <div className="detail-body">
          {!isNew && !selectedId ? (
            <EmptyState
              title="选择或新建记忆"
              hint="从左侧浏览受管记忆，或点击「新建记忆」写入一条结构化记忆。"
            />
          ) : (
            <div className="card">
              <div className="form-grid">
                <div className="field span-2">
                  <label htmlFor="memory-title">记忆标题</label>
                  <input
                    id="memory-title"
                    className="input"
                    value={draft.title}
                    placeholder="例如 发布红线"
                    onChange={(event) => setDraft({ ...draft, title: event.target.value })}
                  />
                </div>
                <div className="field span-2">
                  <label htmlFor="memory-content">记忆正文 / 内容 content</label>
                  <textarea
                    id="memory-content"
                    className="textarea"
                    value={draft.content}
                    placeholder="写入需要长期保留的约定、事实或操作边界…"
                    onChange={(event) => setDraft({ ...draft, content: event.target.value })}
                  />
                </div>
                <div className="field">
                  <label>作用域 scope</label>
                  <Pick
                    ariaLabel="记忆作用域"
                    value={draft.scope}
                    options={SCOPE_OPTIONS}
                    onChange={(value) => setDraft({ ...draft, scope: value })}
                  />
                </div>
                <div className="field">
                  <label htmlFor="memory-scope-target">作用域目标 scopeTarget</label>
                  <input
                    id="memory-scope-target"
                    className="input mono"
                    value={draft.scopeTarget}
                    placeholder="项目路径或角色 ID（可选）"
                    onChange={(event) => setDraft({ ...draft, scopeTarget: event.target.value })}
                  />
                </div>
                <div className="field span-2">
                  <label htmlFor="memory-tags">标签（逗号分隔）</label>
                  <input
                    id="memory-tags"
                    className="input"
                    value={draft.tagsText}
                    placeholder="release, safety"
                    onChange={(event) => setDraft({ ...draft, tagsText: event.target.value })}
                  />
                </div>
              </div>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
