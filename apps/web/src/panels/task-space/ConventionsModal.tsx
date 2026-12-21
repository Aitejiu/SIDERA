import * as React from 'react';
import { Save } from 'lucide-react';
import { apiRequest, errorMessage } from '../../shared/api';
import type {
  BranchPolicy,
  ProjectConventions
} from '../../shared/types';
import { Modal, Pick, notice, type PickOption } from '../../shared/ui';

const BRANCH_POLICY_OPTIONS: readonly PickOption<BranchPolicy>[] = [
  { value: 'verify_then_merge', label: '验证通过后合入基础分支 (verify_then_merge)' },
  { value: 'isolated_no_merge', label: '仅隔离分支不自动合入 (isolated_no_merge)' },
  { value: 'direct_branch', label: '直接分支策略 (direct_branch)' }
];

export interface ConventionsModalProps {
  readonly open: boolean;
  readonly spaceId: string;
  readonly conventions: ProjectConventions | undefined;
  readonly onClose: () => void;
  readonly onSaved: () => Promise<void> | void;
}

export function ConventionsModal(props: ConventionsModalProps): React.ReactElement {
  const [branchPolicy, setBranchPolicy] = React.useState<BranchPolicy>('verify_then_merge');
  const [baseBranch, setBaseBranch] = React.useState('main');
  const [branchPrefix, setBranchPrefix] = React.useState('feat/');
  const [protectedPaths, setProtectedPaths] = React.useState('');
  const [verificationCommands, setVerificationCommands] = React.useState('');
  const [reviewPolicy, setReviewPolicy] = React.useState('readonly_review');
  const [saving, setSaving] = React.useState(false);

  React.useEffect(() => {
    if (!props.open) return;
    const current = props.conventions;
    setBranchPolicy(current?.branchPolicy ?? 'verify_then_merge');
    setBaseBranch(current?.baseBranch ?? 'main');
    setBranchPrefix(current?.branchPrefix ?? 'feat/');
    setProtectedPaths((current?.protectedPaths ?? []).join('\n'));
    setVerificationCommands((current?.verificationCommands ?? []).join('\n'));
    setReviewPolicy(current?.reviewPolicy ?? 'readonly_review');
  }, [props.open, props.conventions]);

  const submit = async (): Promise<void> => {
    setSaving(true);
    try {
      await apiRequest(
        'PATCH',
        `/api/task-spaces/${encodeURIComponent(props.spaceId)}/conventions`,
        {
          branchPolicy,
          baseBranch: baseBranch.trim() || 'main',
          branchPrefix: branchPrefix.trim() || 'feat/',
          protectedPaths: protectedPaths
            .split(/\r?\n/)
            .map((entry) => entry.trim())
            .filter((entry) => entry.length > 0),
          verificationCommands: verificationCommands
            .split(/\r?\n/)
            .map((entry) => entry.trim())
            .filter((entry) => entry.length > 0),
          reviewPolicy: reviewPolicy.trim() || 'readonly_review'
        }
      );
      await props.onSaved();
      props.onClose();
      notice('项目资料与红线已更新', 'ok');
    } catch (error) {
      notice(errorMessage(error), 'bad');
    } finally {
      setSaving(false);
    }
  };

  const documents =
    props.conventions?.documents ?? props.conventions?.detectedDocuments ?? [];

  return (
    <Modal
      open={props.open}
      title="项目资料与红线"
      onClose={props.onClose}
      width={700}
      footer={
        <>
          <button type="button" className="btn ghost" onClick={props.onClose}>
            取消
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={saving}
            onClick={() => void submit()}
          >
            <Save size={14} aria-hidden="true" />
            {saving ? '保存中…' : '保存项目规约'}
          </button>
        </>
      }
    >
      <div className="col">
        <div className="tsv2-doc-anchors">
          {documents.length === 0 ? (
            <span className="small muted">
              未在项目根目录识别到 ARCHITECTURE.md / AGENTS.md / REVIEW.md / README.md /
              CLAUDE.md。
            </span>
          ) : (
            documents.map((doc) => (
              <span className="tsv2-chip doc" key={doc}>
                已识别 · {doc}
              </span>
            ))
          )}
        </div>
        <div className="form-grid">
          <div className="field">
            <label>分支策略 branchPolicy</label>
            <Pick<BranchPolicy>
              ariaLabel="分支策略"
              value={branchPolicy}
              options={BRANCH_POLICY_OPTIONS}
              onChange={setBranchPolicy}
            />
          </div>
          <div className="field">
            <label htmlFor="tsv2-conv-base">基础分支 baseBranch</label>
            <input
              id="tsv2-conv-base"
              className="input mono"
              value={baseBranch}
              onChange={(event) => setBaseBranch(event.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="tsv2-conv-prefix">分支前缀 branchPrefix</label>
            <input
              id="tsv2-conv-prefix"
              className="input mono"
              value={branchPrefix}
              onChange={(event) => setBranchPrefix(event.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="tsv2-conv-review">审查策略 reviewPolicy</label>
            <input
              id="tsv2-conv-review"
              className="input mono"
              value={reviewPolicy}
              onChange={(event) => setReviewPolicy(event.target.value)}
            />
          </div>
          <div className="field span-2">
            <label htmlFor="tsv2-conv-protected">保护路径 protectedPaths（每行一条）</label>
            <textarea
              id="tsv2-conv-protected"
              className="textarea mono"
              rows={3}
              value={protectedPaths}
              placeholder="例如 package-lock.json"
              onChange={(event) => setProtectedPaths(event.target.value)}
            />
          </div>
          <div className="field span-2">
            <label htmlFor="tsv2-conv-verification">
              验证命令 verificationCommands（每行一条）
            </label>
            <textarea
              id="tsv2-conv-verification"
              className="textarea mono"
              rows={3}
              value={verificationCommands}
              placeholder="例如 npm test"
              onChange={(event) => setVerificationCommands(event.target.value)}
            />
          </div>
        </div>
        <span className="field-hint">
          所有子话题均按 1 子话题 = 1 分支 feat/&lt;slug&gt; 隔离；合入仅操作本地基础分支，绝不执行
          git push。
        </span>
      </div>
    </Modal>
  );
}

export default ConventionsModal;
