import * as React from 'react';
import { Sparkles } from 'lucide-react';
import { apiRequest, errorMessage } from '../../shared/api';
import type { RoleAiDraft, RoleAiDraftResponse } from '../../shared/types';
import { Spinner, notice } from '../../shared/ui';
import type { ProfileDraft } from './roleTemplates';

export interface RoleAiDraftCardProps {
  readonly draft: ProfileDraft;
  readonly onDraftApplied: (draft: RoleAiDraft) => void;
}

const EXAMPLE_REQUESTS = [
  '帮我创建一个只读审查支付模块的安全审查角色',
  '创建一个擅长前端多视口排版与双主题打磨的 UI 角色',
  '创建一个负责整理需求、拆解任务并协调团队的发布总管'
] as const;

export function RoleAiDraftCard(props: RoleAiDraftCardProps): React.ReactElement {
  const [request, setRequest] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const generate = async (): Promise<void> => {
    const trimmed = request.trim();
    if (trimmed.length === 0) {
      notice('请先用自然语言描述你想要的智能体', 'warn');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const response = await apiRequest<RoleAiDraftResponse>('POST', '/api/roles/ai-draft', {
        request: trimmed,
        ...(props.draft.preferredRuntimeId
          ? { runtimeId: props.draft.preferredRuntimeId }
          : {}),
        ...(props.draft.preferredModel.trim().length > 0
          ? { model: props.draft.preferredModel.trim() }
          : {})
      });
      if (!response?.draft || typeof response.draft.name !== 'string') {
        throw new Error('AI 草稿响应格式无效');
      }
      props.onDraftApplied(response.draft);
      notice(`已生成角色草稿「${response.draft.name}」，可继续微调`, 'ok');
    } catch (err) {
      const message = errorMessage(err);
      setError(message);
      notice(message, 'bad');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="card role-ai-draft-card" data-testid="role-ai-draft-card">
      <div className="card-title">
        <Sparkles size={15} aria-hidden="true" />
        AI 帮我创建角色
      </div>
      <div className="field">
        <label htmlFor="role-ai-request">用一句话描述角色职责与边界</label>
        <textarea
          id="role-ai-request"
          className="textarea"
          value={request}
          placeholder="例如：帮我创建一个只读审查支付模块的角色，输出合同覆盖与回归风险清单…"
          onChange={(event) => setRequest(event.target.value)}
        />
        <span className="field-hint">
          服务端会以 ephemeral + read-only 的临时无痕会话生成草稿并在结束后立即销毁，不污染任何原生 CLI 历史。
        </span>
      </div>
      <div className="row wrap" aria-label="AI 创建示例">
        {EXAMPLE_REQUESTS.map((example) => (
          <button
            key={example}
            type="button"
            className="btn ghost sm"
            onClick={() => setRequest(example)}
          >
            {example}
          </button>
        ))}
      </div>
      {error ? (
        <div className="compat-banner bad" role="alert">
          {error}
        </div>
      ) : null}
      {busy ? <Spinner label="正在生成角色草稿…" /> : null}
      <div className="row wrap">
        <button
          type="button"
          className="btn primary"
          disabled={busy}
          onClick={() => void generate()}
        >
          <Sparkles size={14} aria-hidden="true" />
          {busy ? '生成中…' : 'AI 生成角色草稿'}
        </button>
        <span className="small muted">生成后可切回「快速创建」继续调整头像、权限与技能挂载。</span>
      </div>
    </div>
  );
}
