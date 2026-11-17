import { useRef, useState } from 'react';

import { chatApi } from '../../shared/api/client.js';
import type { CredentialSummary, ModelSelection, RuntimeModelInspection } from '../chat/types.js';

interface ModelInspectionCardProps {
  readonly runtimeId: string | undefined;
  readonly scopeId: string;
  readonly credentials: readonly CredentialSummary[];
  readonly initialModel?: ModelSelection;
  readonly initialThinking?: string;
}

export function ModelInspectionCard({
  runtimeId,
  scopeId,
  credentials,
  initialModel,
  initialThinking
}: ModelInspectionCardProps) {
  const [directory, setDirectory] = useState('');
  const [credentialId, setCredentialId] = useState('');
  const [providerId, setProviderId] = useState(initialModel?.providerId ?? '');
  const [modelId, setModelId] = useState(initialModel?.modelId ?? '');
  const [variant, setVariant] = useState(initialThinking ?? initialModel?.variant ?? '');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<RuntimeModelInspection | null>(null);
  const [error, setError] = useState<string | null>(null);
  const editVersion = useRef(0);

  const update = (apply: () => void) => {
    editVersion.current += 1;
    setResult(null);
    setError(null);
    apply();
  };

  const check = async () => {
    if (!runtimeId || directory.trim() === '' || busy) return;
    const version = editVersion.current;
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      const next = await chatApi.inspectModel(runtimeId, {
        workspaceDirectory: directory.trim(),
        scopeId,
        ...(providerId.trim() ? { providerId: providerId.trim() } : {}),
        ...(credentialId ? { credentialId } : {}),
        ...(modelId.trim() && providerId.trim() ? { modelId: modelId.trim() } : {}),
        ...(variant.trim() && modelId.trim() && providerId.trim() ? { variant: variant.trim() } : {})
      });
      if (editVersion.current === version) setResult(next);
    } catch (inspectionError) {
      setError(inspectionError instanceof Error ? inspectionError.message : String(inspectionError));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="config-card config-inspection" aria-labelledby="model-inspection-heading">
      <div className="config-card__heading">
        <div>
          <p className="overline">显式操作</p>
          <h3 id="model-inspection-heading">检查模型元数据</h3>
        </div>
        <span className={`config-status config-status--${result?.status ?? 'idle'}`}>
          {result ? statusText(result.status) : '未检查'}
        </span>
      </div>
      <p className="config-card__note">
        只有点击检查才会启动一次隔离 metadata 读取；不会创建 Session、不会验证真实认证或运行模型。
      </p>
      <div className="config-form config-form--compact">
        <label className="field field--wide">
          <span>检查上下文目录</span>
          <input value={directory} onChange={(event) => {
            const next = event.target.value;
            update(() => setDirectory(next));
          }} placeholder="/absolute/project/path" spellCheck={false} />
        </label>
        <label className="field">
          <span>Provider</span>
          <input value={providerId} onChange={(event) => {
            const next = event.target.value;
            update(() => setProviderId(next));
          }} placeholder="例如 opencode-go" spellCheck={false} />
        </label>
        <label className="field">
          <span>Model</span>
          <input value={modelId} onChange={(event) => {
            const next = event.target.value;
            update(() => setModelId(next));
          }} placeholder="例如 deepseek-v4.1-flash" spellCheck={false} />
        </label>
        <label className="field">
          <span>Variant / Thinking</span>
          <input value={variant} onChange={(event) => {
            const next = event.target.value;
            update(() => setVariant(next));
          }} placeholder="例如 max" spellCheck={false} />
        </label>
        <label className="field">
          <span>凭据（可选）</span>
          <select value={credentialId} onChange={(event) => {
            const next = event.target.value;
            update(() => setCredentialId(next));
          }}>
            <option value="">不读取凭据</option>
            {credentials.filter((item) => item.status === 'active').map((item) => (
              <option key={item.credentialId} value={item.credentialId}>{item.alias} · V{item.version}</option>
            ))}
          </select>
        </label>
      </div>
      <div className="config-actions">
        <button type="button" className="quiet-button" disabled={!runtimeId || directory.trim() === '' || busy} onClick={() => void check()}>
          {busy ? '检查中…' : '检查元数据'}
        </button>
      </div>
      {error ? <p className="form-error" role="alert">{error}</p> : null}
      {result ? (
        <div className="config-inspection__result" role="status">
          <p>观察状态：{statusText(result.status)} · Provider {result.providers.length} · Model {result.models.length}</p>
          {result.providers.length > 0 ? <p>Provider：{result.providers.map((item) => item.providerId).join('、')}</p> : null}
          {result.models.length > 0 ? <p>Model：{result.models.slice(0, 6).map((item) => `${item.modelId}${item.variants.length ? ` (${item.variants.join('/')})` : ''}`).join('、')}{result.models.length > 6 ? '…' : ''}</p> : null}
          {result.selection ? <p>选定模型：{selectionText(result.selection.status, result.selection.reasonCode)}</p> : null}
          <p className="config-card__note">目录是实际观察快照，不代表完整模型市场或真实 Provider 推理通过。</p>
        </div>
      ) : null}
    </section>
  );
}

function statusText(status: string): string {
  return status === 'observed' ? '已观察' : status === 'unconfirmed' ? '未确认' : status === 'unsupported' ? '不支持' : status;
}
function selectionText(status: string, reason: string | undefined): string {
  if (status === 'matched') return '元数据匹配（未验证认证/推理）';
  if (status === 'mismatch') return `不匹配${reason ? ` · ${reason}` : ''}`;
  return `未核验${reason ? ` · ${reason}` : ''}`;
}
