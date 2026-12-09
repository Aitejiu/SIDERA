import { useCallback, useEffect, useMemo, useState } from 'react';
import { Brain, Plus, RefreshCw, Search, Trash2 } from 'lucide-react';

import type {
  MemoryConnectionSummary,
  MemoryItemEntity,
  MemoryItemsResult
} from '../chat/types.js';
import { chatApi } from '../../shared/api/client.js';
import { Dialog } from '../../shared/ui/Dialog.js';
import { ErrorNotice, LoadingState, StatusBadge } from '../config/layout.js';
import { isComposingKey } from '../../shared/ui/imeGuard.js';

interface MemoryItemsDialogProps {
  readonly connection: MemoryConnectionSummary;
  readonly onClose: () => void;
  readonly onChanged?: () => void;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function entityMatches(entity: MemoryItemEntity, query: string): boolean {
  if (query === '') return true;
  return [entity.name, entity.entityType, ...entity.observations]
    .join(' ')
    .toLocaleLowerCase()
    .includes(query);
}

export function MemoryItemsDialog({
  connection,
  onClose,
  onChanged
}: MemoryItemsDialogProps) {
  const [items, setItems] = useState<MemoryItemsResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [entityName, setEntityName] = useState('代码与工具偏好');
  const [entityType, setEntityType] = useState('偏好与记忆');
  const [observation, setObservation] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setItems(await chatApi.getMemoryItems(connection.connectionId));
    } catch (loadError) {
      setError(errorMessage(loadError));
    } finally {
      setLoading(false);
    }
  }, [connection.connectionId]);

  useEffect(() => {
    void load();
  }, [load]);

  const readOnly = connection.archived || items?.archived === true;
  const query = search.trim().toLocaleLowerCase();
  const visibleEntities = useMemo(
    () => (items?.entities ?? []).filter((entity) => entityMatches(entity, query)),
    [items?.entities, query]
  );

  const add = async () => {
    if (busy || entityName.trim() === '' || observation.trim() === '') return;
    setBusy(true);
    setError(null);
    try {
      const next = await chatApi.addMemoryItem(connection.connectionId, {
        entityName: entityName.trim(),
        ...(entityType.trim() === '' ? {} : { entityType: entityType.trim() }),
        observation: observation.trim()
      });
      setItems(next);
      setObservation('');
      onChanged?.();
    } catch (addError) {
      setError(errorMessage(addError));
    } finally {
      setBusy(false);
    }
  };

  const removeObservation = async (entity: MemoryItemEntity, value: string) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      setItems(
        await chatApi.deleteMemoryItem(connection.connectionId, {
          entityName: entity.name,
          observation: value
        })
      );
      onChanged?.();
    } catch (deleteError) {
      setError(errorMessage(deleteError));
    } finally {
      setBusy(false);
    }
  };

  const removeEntity = async (entity: MemoryItemEntity) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      setItems(
        await chatApi.deleteMemoryItem(connection.connectionId, {
          entityName: entity.name
        })
      );
      onChanged?.();
    } catch (deleteError) {
      setError(errorMessage(deleteError));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      title={`查看与管理记忆 · ${connection.name}`}
      description="这里直接读取该连接的本机 memory.jsonl；归档连接只读。"
      onClose={onClose}
      busy={busy}
      className="memory-items-dialog"
      footer={
        <>
          <button type="button" className="quiet-button" onClick={onClose} disabled={busy}>
            关闭
          </button>
          <button type="button" className="quiet-button" onClick={() => void load()} disabled={busy || loading}>
            <RefreshCw size={13} aria-hidden="true" />
            刷新
          </button>
        </>
      }
    >
      <div className="config-form memory-items">
        {readOnly ? (
          <p className="config-muted-block">该连接已归档，只能查看，不能新增或删除记忆。</p>
        ) : (
          <form
            className="memory-items__quick-add"
            onSubmit={(event) => {
              event.preventDefault();
              void add();
            }}
          >
            <label className="field">
              <span>主题</span>
              <input
                value={entityName}
                onChange={(event) => setEntityName(event.target.value)}
                maxLength={200}
                aria-label="记忆主题"
              />
            </label>
            <label className="field">
              <span>类型</span>
              <input
                value={entityType}
                onChange={(event) => setEntityType(event.target.value)}
                maxLength={100}
                aria-label="记忆类型"
              />
            </label>
            <label className="field memory-items__wide">
              <span>记忆内容</span>
              <textarea
                value={observation}
                onChange={(event) => setObservation(event.target.value)}
                onKeyDown={(event) => {
                  if (
                    event.key === 'Enter' &&
                    !event.shiftKey &&
                    !isComposingKey(event)
                  ) {
                    event.preventDefault();
                    void add();
                  }
                }}
                rows={2}
                maxLength={4_000}
                placeholder="例如：始终使用中文回复，测试统一使用 vitest"
                aria-label="记忆内容"
              />
            </label>
            <button
              type="submit"
              className="primary-button memory-items__submit"
              disabled={busy || entityName.trim() === '' || observation.trim() === ''}
            >
              <Plus size={14} aria-hidden="true" />
              添加记忆
            </button>
          </form>
        )}

        <label className="config-search">
          <Search size={14} aria-hidden="true" />
          <input
            type="search"
            aria-label="搜索记忆"
            placeholder="搜索主题、分类或记忆内容…"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </label>

        {error ? <ErrorNotice message={error} onRetry={() => void load()} /> : null}
        {loading ? (
          <LoadingState label="正在读取记忆…" />
        ) : visibleEntities.length === 0 ? (
          <p className="config-muted-block" role="status">
            {query === ''
              ? '还没有记录任何记忆，可以在上方手动记一条常用偏好，或在对话中让智能体记住。'
              : '没有记忆匹配当前搜索。'}
          </p>
        ) : (
          <div className="memory-items__list" role="list">
            {visibleEntities.map((entity) => (
              <section key={entity.name} className="memory-items__entity" role="listitem">
                <header>
                  <span className="memory-items__icon" aria-hidden="true">
                    <Brain size={15} />
                  </span>
                  <strong>{entity.name}</strong>
                  <StatusBadge tone="neutral">{entity.entityType}</StatusBadge>
                  {readOnly ? null : (
                    <button
                      type="button"
                      className="quiet-button"
                      aria-label={`删除整组记忆 ${entity.name}`}
                      disabled={busy}
                      onClick={() => void removeEntity(entity)}
                    >
                      <Trash2 size={13} aria-hidden="true" />
                      删除整组
                    </button>
                  )}
                </header>
                <ul>
                  {entity.observations.map((value) => (
                    <li key={value}>
                      <span>{value}</span>
                      {readOnly ? null : (
                        <button
                          type="button"
                          className="icon-button"
                          aria-label={`删除记忆 ${value}`}
                          disabled={busy}
                          onClick={() => void removeObservation(entity, value)}
                        >
                          <Trash2 size={12} aria-hidden="true" />
                        </button>
                      )}
                    </li>
                  ))}
                </ul>
              </section>
            ))}
          </div>
        )}
      </div>
    </Dialog>
  );
}
