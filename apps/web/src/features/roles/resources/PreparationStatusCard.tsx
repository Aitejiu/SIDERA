import { useEffect, useRef, useState } from 'react';
import { RefreshCw, ShieldCheck } from 'lucide-react';

import type { PreparationResources, RoleSummary } from '../../chat/types.js';
import { chatApi } from '../../../shared/api/client.js';
import { ErrorNotice, StatusBadge, type StatusTone } from '../../config/layout.js';
import { formatTimestampSafe } from '../../runtimes/runtimeCatalog.js';

function preparationTone(status: PreparationResources['status']): StatusTone {
  if (status === 'ready') return 'complete';
  if (status === 'unverified') return 'attention';
  return 'blocked';
}

function resourceTone(resource: { readonly status: string; readonly verified: boolean }): StatusTone {
  if (resource.verified) return 'complete';
  if (resource.status === 'failed' || resource.status === 'missing' || resource.status === 'path_mismatch') {
    return 'blocked';
  }
  return 'attention';
}

function sourceLabel(resource: {
  readonly transport?: 'stdio' | 'http';
  readonly enabled?: boolean;
}): string {
  const transport = resource.transport === undefined ? '传输未报告' : resource.transport;
  if (resource.enabled === undefined) return transport;
  return `${transport} · ${resource.enabled ? 'enabled' : 'disabled'}`;
}

export function PreparationStatusCard({ role }: { readonly role: RoleSummary }) {
  const [preparationId, setPreparationId] = useState(
    () => new URLSearchParams(window.location.search).get('preparation') ?? ''
  );
  const [result, setResult] = useState<PreparationResources | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [observed, setObserved] = useState(false);
  const request = useRef(0);
  const roleId = useRef(role.roleId);
  roleId.current = role.roleId;
  const firstRole = useRef(true);

  useEffect(() => {
    request.current += 1;
    setResult(null);
    setError(null);
    setObserved(false);
    if (firstRole.current) {
      firstRole.current = false;
      return;
    }
    setPreparationId('');
  }, [role.roleId]);

  const read = async () => {
    const id = preparationId.trim();
    if (id === '') {
      setResult(null);
      setError('请提供明确已有的 preparation 引用；不会从 executionId 猜测。');
      return;
    }
    const requestId = ++request.current;
    const expectedRole = role.roleId;
    setBusy(true);
    setError(null);
    setObserved(true);
    try {
      const next = await chatApi.getPreparationResources(id);
      if (requestId !== request.current || roleId.current !== expectedRole) return;
      if (next.scopeId !== expectedRole) {
        setResult(null);
        setError('这个 preparation 的 scope 不属于当前角色；未采用该快照。');
        return;
      }
      setResult(next);
    } catch (readError) {
      if (requestId !== request.current || roleId.current !== expectedRole) return;
      setResult(null);
      setError(readError instanceof Error ? readError.message : String(readError));
    } finally {
      if (requestId === request.current) setBusy(false);
    }
  };

  const bound = (resourceId: string) =>
    role.resources.find((ref) => ref.resourceId === resourceId);

  return (
    <section className="preparation-status" aria-labelledby="preparation-status-heading">
      <header className="config-section__header">
        <div>
          <h2 id="preparation-status-heading">已有 preparation 快照</h2>
          <p>
            只有明确提供已有引用时才读取只读状态；不会生成 preparation、启动/连接 Native 或从 executionId 猜测。
            无引用时为未观测。
          </p>
        </div>
      </header>
      <div className="preparation-status__lookup">
        <label className="field">
          <span>Preparation ID</span>
          <input
            value={preparationId}
            onChange={(event) => setPreparationId(event.target.value)}
            placeholder="已有 preparation 的 UUID"
            spellCheck={false}
          />
        </label>
        <button type="button" className="quiet-button" onClick={() => void read()} disabled={busy}>
          <RefreshCw size={14} aria-hidden="true" />
          {busy ? '正在读取…' : '读取已有快照'}
        </button>
      </div>
      {error ? <ErrorNotice message={error} /> : null}
      {result === null ? (
        <p className="config-muted-block" role="status">
          {observed ? '未获得可用快照。' : '未观测：尚未提供已有的 preparation 引用。'}
        </p>
      ) : (
        <>
          <div className="preparation-status__summary">
            <StatusBadge tone={preparationTone(result.status)}>{result.status}</StatusBadge>
            <span>{result.verified ? '已核验' : '未核验'}</span>
            <span className="tabular-nums">
              {result.observedAt !== undefined
                ? `观测 ${formatTimestampSafe(result.observedAt) ?? result.observedAt}`
                : result.inspectedAt !== undefined
                  ? `未观察（检查于 ${formatTimestampSafe(result.inspectedAt) ?? result.inspectedAt}）`
                  : '未观察'}
            </span>
            <span className="config-mono">{result.snapshotHash}</span>
          </div>
          {result.resources.length === 0 ? (
            <p className="config-muted-block">这个快照没有资源记录。</p>
          ) : (
            <div className="config-table-wrap">
              <table className="config-table">
                <thead>
                  <tr>
                    <th scope="col">资源</th>
                    <th scope="col">快照引用</th>
                    <th scope="col">与当前绑定</th>
                    <th scope="col">状态</th>
                    <th scope="col">观测 / 核验</th>
                  </tr>
                </thead>
                <tbody>
                  {result.resources.map((resource) => {
                    const current = bound(resource.resourceId);
                    const binding =
                      current === undefined
                        ? '未绑定'
                        : current.revision === resource.revision
                          ? '当前绑定'
                          : `历史修订（当前 R${current.revision}）`;
                    return (
                      <tr key={`${resource.resourceId}:${resource.revision}:${resource.kind}`}>
                        <td>
                          <strong className="config-strong">{resource.name}</strong>
                          <span className="config-subline">
                            {resource.kind} · {resource.nativeName}
                          </span>
                        </td>
                        <td>R{resource.revision}</td>
                        <td>{binding}</td>
                        <td>
                          <StatusBadge tone={resourceTone(resource)}>{resource.status}</StatusBadge>
                          <span className="config-subline">
                            {resource.kind === 'mcp' ? sourceLabel(resource) : 'Skill 交付'}
                            {resource.reasonCode ? ` · ${resource.reasonCode}` : ''}
                          </span>
                        </td>
                        <td>
                          {resource.observed ? '已观察' : '未观察'} / {resource.verified ? '已核验' : '未核验'}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
      <p className="config-footnote">
        <ShieldCheck size={13} aria-hidden="true" />
        disabled 未报告不等于已连接；这里不推断 tool inventory，也不提供 OAuth 入口。
      </p>
    </section>
  );
}
