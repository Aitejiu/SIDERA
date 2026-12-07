import { useEffect, useMemo, useRef, useState } from 'react';

import { chatApi } from '../../shared/api/client.js';
import { StudioSelect } from '../../shared/ui/StudioSelect.js';
import type { CredentialSummary, ModelSelection, RuntimeModelInspection } from '../chat/types.js';
import { filterCredentialsForProvider } from '../runtimes/runtimeCatalog.js';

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

  const normalizedProvider = providerId.trim() || undefined;
  const filteredCredentials = useMemo(
    () =>
      filterCredentialsForProvider(
        credentials.filter((item) => item.source !== 'native_account'),
        normalizedProvider
      ),
    [credentials, normalizedProvider]
  );

  useEffect(() => {
    if (
      credentialId !== '' &&
      !filteredCredentials.visible.some((item) => item.credentialId === credentialId)
    ) {
      setCredentialId('');
    }
  }, [credentialId, filteredCredentials.visible]);

  const update = (apply: () => void) => {
    editVersion.current += 1;
    setResult(null);
    setError(null);
    apply();
  };

  const check = async () => {
    if (!runtimeId || directory.trim() === '' || busy) return;
    const allowedCredentialId =
      credentialId !== '' &&
      filteredCredentials.visible.some((item) => item.credentialId === credentialId)
        ? credentialId
        : '';
    const version = editVersion.current;
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      const next = await chatApi.inspectModel(runtimeId, {
        workspaceDirectory: directory.trim(),
        scopeId,
        ...(providerId.trim() ? { providerId: providerId.trim() } : {}),
        ...(allowedCredentialId ? { credentialId: allowedCredentialId } : {}),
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
          <h3 id="model-inspection-heading">检查模型元数据</h3>
        </div>
        <span className={`config-status config-status--${result?.status ?? 'idle'}`}>
          {result ? statusText(result.status) : '尚未检查'}
        </span>
      </div>
      <p className="config-card__note">
        只有点击检查才会启动一次隔离的模型元数据读取；不会创建会话、验证真实认证或运行模型。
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
        <div className="field">
          <span>凭据（可选）</span>
          <StudioSelect
            ariaLabel="凭据（可选）"
            placeholder="不读取凭据"
            value={
              filteredCredentials.visible.some((item) => item.credentialId === credentialId)
                ? credentialId
                : ''
            }
            searchable
            options={[
              { value: '', label: '不读取凭据' },
              ...filteredCredentials.visible.map((item) => ({
                value: item.credentialId,
                label: `${item.alias} · V${item.version}`,
                description: item.providerId ?? '未限定供应商'
              }))
            ]}
            onChange={(next) => update(() => setCredentialId(next))}
          />
          {filteredCredentials.hiddenCount > 0 && normalizedProvider !== undefined ? (
            <small role="status">
              已按 {normalizedProvider} 过滤，共隐藏 {filteredCredentials.hiddenCount} 个其它供应商密钥。
            </small>
          ) : null}
        </div>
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
          <section className="inspection-section" aria-labelledby="inspection-providers">
            <h4 id="inspection-providers">Providers</h4>
            {result.providers.length === 0 ? (
              <p className="config-muted">未观察到 Provider。</p>
            ) : (
              <ul className="inspection-list">
                {result.providers.map((provider) => (
                  <li key={provider.providerId}>
                    <strong>{provider.name}</strong>
                    <span>{provider.providerId}</span>
                    <span className={provider.canonicalProviderId === undefined ? 'config-warning' : 'config-muted'}>
                      {provider.canonicalProviderId === undefined
                        ? 'canonical 未核验'
                        : `canonical ${provider.canonicalProviderId}`}
                    </span>
                    <span>{activationText(provider.activation)}</span>
                  </li>
                ))}
              </ul>
            )}
          </section>
          <section className="inspection-section" aria-labelledby="inspection-models">
            <h4 id="inspection-models">Models</h4>
            {result.models.length === 0 ? (
              <p className="config-muted">未观察到 Model。</p>
            ) : (
              <ul className="inspection-list">
                {result.models.map((model) => (
                  <li key={`${model.providerId}:${model.modelId}`}>
                    <strong>{model.modelId}</strong>
                    <span>{model.providerId} · {model.name}</span>
                    <span>
                      variants {model.variants.length === 0 ? '未提供' : model.variants.join(' / ')}
                    </span>
                    <span>{model.enabled ? '可用' : '已禁用'}</span>
                  </li>
                ))}
              </ul>
            )}
          </section>
          {result.selection ? (
            <p>
              选定模型：{result.selection.requestedModel.providerId} / {result.selection.requestedModel.modelId}
              {result.selection.requestedModel.variant ? ` · ${result.selection.requestedModel.variant}` : ''} ·{' '}
              {selectionText(result.selection.status, result.selection.reasonCode)}
            </p>
          ) : null}
          <p className="config-card__note">目录是实际观察快照，不代表完整模型市场或真实 Provider 推理通过。</p>
        </div>
      ) : null}
    </section>
  );
}

function statusText(status: string): string {
  return status === 'observed' ? '已观察' : status === 'unconfirmed' ? '未确认' : status === 'unsupported' ? '不支持' : '状态未确认';
}
function activationText(activation: string): string {
  return activation === 'enabled' ? '已启用' : '启用状态未核验';
}
function selectionText(status: string, reason: string | undefined): string {
  if (status === 'matched') return '元数据匹配（未验证认证/推理）';
  const reasonText = selectionReason(reason);
  if (status === 'mismatch') return `不匹配：${reasonText}`;
  return `未核验：${reasonText}`;
}
function selectionReason(reason: string | undefined): string {
  const labels: Record<string, string> = {
    canonical_mismatch: 'Provider canonical 与请求不一致',
    canonical_unverified: 'Provider canonical 未核验',
    provider_not_observed: '未观察到所选 Provider',
    model_not_observed: '未观察到所选模型',
    model_disabled: '所选模型已禁用',
    variant_unverified: 'variant 未核验',
    variant_not_observed: '未观察到所选 variant',
    metadata_unconfirmed: 'metadata 未确认'
  };
  return reason === undefined ? '原因未确认' : labels[reason] ?? '原因未确认';
}
