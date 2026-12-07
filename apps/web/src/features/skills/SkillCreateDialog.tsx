import { useRef, useState } from 'react';
import { FolderOpen, Info, RefreshCw } from 'lucide-react';

import type { ResourceOwnership, ResourceSummary, RoleSummary } from '../chat/types.js';
import { ApiError, chatApi } from '../../shared/api/client.js';
import { Dialog } from '../../shared/ui/Dialog.js';
import { StudioSelect } from '../../shared/ui/StudioSelect.js';
import { ActorAvatar } from '../roles/ActorAvatar.js';
import { clearDraft, draftKey, writeDraft } from '../../app/objectDrafts.js';
import {
  formatBytes,
  normalizePackageFiles,
  readDirectorySelection,
  templateSkillMd,
  type DraftPackageFile
} from './packageFiles.js';

interface SkillCreateDialogProps {
  readonly roles: readonly RoleSummary[];
  readonly onClose: () => void;
  readonly onCreated: (skill: ResourceSummary) => void;
}

type SourceMode = 'manual' | 'directory';

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function conflictRevision(error: unknown): number | undefined {
  if (!(error instanceof ApiError) || error.reasonCode !== 'revision_conflict') return undefined;
  const value = error.details?.currentRevision;
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined;
}

function packageFiles(files: readonly DraftPackageFile[]) {
  return files.map(({ path, encoding, content }) => ({ path, encoding, content }));
}

export function SkillCreateDialog({ roles, onClose, onCreated }: SkillCreateDialogProps) {
  const [mode, setMode] = useState<SourceMode>('manual');
  const [displayName, setDisplayName] = useState('');
  const [description, setDescription] = useState('');
  const [ownershipKind, setOwnershipKind] = useState<'shared' | 'role'>('shared');
  const [roleId, setRoleId] = useState('');
  const [manualContent, setManualContent] = useState(() => templateSkillMd('', ''));
  const manualEdited = useRef(false);
  const [directoryFiles, setDirectoryFiles] = useState<readonly DraftPackageFile[]>([]);
  const [importError, setImportError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<ResourceSummary | null>(null);
  const [createdFiles, setCreatedFiles] = useState<readonly DraftPackageFile[]>([]);
  const [retryRevision, setRetryRevision] = useState<number | undefined>(undefined);
  const directoryInput = useRef<HTMLInputElement>(null);

  const chooseDirectory = async (files: FileList | null) => {
    if (files === null) return;
    setImportError(null);
    try {
      const next = await readDirectorySelection(files);
      setDirectoryFiles(next);
    } catch (readError) {
      setDirectoryFiles([]);
      setImportError(`读取目录失败：${errorMessage(readError)}`);
    }
  };

  const selectedFiles = (): readonly DraftPackageFile[] =>
    mode === 'manual'
      ? [
          {
            path: 'SKILL.md',
            encoding: 'utf8',
            content: manualContent,
            size: new TextEncoder().encode(manualContent).length,
            editable: true
          }
        ]
      : directoryFiles;

  const rememberDraft = (summary: ResourceSummary, files: readonly DraftPackageFile[], failure?: string) => {
    writeDraft(draftKey('skill', summary.resourceId, 'package'), {
      files,
      activePath: files.find((file) => file.path === 'SKILL.md')?.path ?? files[0]?.path ?? '',
      baseRevision: summary.revision,
      dirty: true,
      ...(failure === undefined ? {} : { lastError: failure })
    });
  };

  const savePackage = async (summary: ResourceSummary, files: readonly DraftPackageFile[]) => {
    const ownerRoleId =
      summary.ownership?.kind === 'role' ? summary.ownership.roleId : undefined;
    const updated = await chatApi.saveSkillPackage(summary.resourceId, summary.revision, {
      ...(ownerRoleId === undefined ? {} : { roleId: ownerRoleId }),
      package: { format: 'workbench-skill-v1', files: packageFiles(files) }
    });
    return updated;
  };

  const submit = async () => {
    if (busy) return;
    if (created !== null) {
      const attempted = retryRevision === undefined ? created : { ...created, revision: retryRevision };
      setBusy(true);
      setError(null);
      try {
        const updated = await savePackage(attempted, createdFiles);
        clearDraft(draftKey('skill', updated.resourceId, 'package'));
        onCreated(updated);
      } catch (saveError) {
        if (retryRevision !== undefined) {
          setCreated(attempted);
          setRetryRevision(undefined);
        }
        setError(errorMessage(saveError));
        rememberDraft(attempted, createdFiles, errorMessage(saveError));
      } finally {
        setBusy(false);
      }
      return;
    }
    if (displayName.trim() === '') {
      setError('请填写 Skill 显示名称。');
      return;
    }
    const files = selectedFiles();
    if (files.length === 0) {
      setError('请选择包含 SKILL.md 的本地目录。');
      return;
    }
    const ownership: ResourceOwnership =
      ownershipKind === 'role' && roleId !== ''
        ? { kind: 'role', roleId }
        : { kind: 'shared' };
    setBusy(true);
    setError(null);
    try {
      const summary = await chatApi.createResource({
        kind: 'skill',
        name: displayName.trim(),
        description: description.trim(),
        ownership
      });
      setCreated(summary);
      setCreatedFiles(files);
      rememberDraft(summary, files);
      try {
        const updated = await savePackage(summary, files);
        clearDraft(draftKey('skill', updated.resourceId, 'package'));
        onCreated(updated);
      } catch (saveError) {
        rememberDraft(summary, files, errorMessage(saveError));
        setError(errorMessage(saveError));
      }
    } catch (createError) {
      setError(errorMessage(createError));
    } finally {
      setBusy(false);
    }
  };

  const refreshCreated = async () => {
    if (created === null || busy) return;
    setBusy(true);
    setError(null);
    try {
      const latest = await chatApi.getResource(created.resourceId);
      setCreated(latest);
      setRetryRevision(latest.revision);
    } catch (refreshError) {
      setError(errorMessage(refreshError));
    } finally {
      setBusy(false);
    }
  };

  const retryConflict = conflictRevision(error);

  return (
    <Dialog
      title={created === null ? '新建技能' : '已创建技能，包尚未保存'}
      description={
        created === null
          ? '手工写 SKILL.md，或从本机目录导入完整文件包。保存只写完整文件快照，不执行脚本，也不调用 Native。'
          : '资源引用已确定；重试只保存到同一个 Skill ID，不会重新创建。'
      }
      onClose={busy ? () => undefined : created === null ? onClose : () => onCreated(created)}
      busy={busy}
      className="skills-create-dialog"
      footer={
        created === null ? (
          <>
            <button type="button" className="quiet-button" onClick={onClose} disabled={busy}>
              取消
            </button>
            <button
              type="button"
              className="primary-button"
              onClick={() => void submit()}
              disabled={busy || displayName.trim() === ''}
            >
              {busy ? '正在创建…' : '创建并保存包'}
            </button>
          </>
        ) : (
          <>
            <button type="button" className="quiet-button" onClick={() => onCreated(created)} disabled={busy}>
              打开草稿
            </button>
            <button
              type="button"
              className="primary-button"
              onClick={() => void submit()}
              disabled={busy || createdFiles.length === 0}
            >
              {busy ? '正在保存…' : '重试保存包'}
            </button>
          </>
        )
      }
    >
      {created === null ? (
        <div className="config-form skills-create-form">
          <div className="segmented" role="group" aria-label="创建方式">
            <button type="button" aria-pressed={mode === 'manual'} onClick={() => setMode('manual')}>
              手工 SKILL.md
            </button>
            <button type="button" aria-pressed={mode === 'directory'} onClick={() => setMode('directory')}>
              本地目录
            </button>
          </div>
          <div className="skills-create-grid">
            <label className="field">
              <span>显示名称</span>
              <input
                value={displayName}
                onChange={(event) => {
                  const next = event.target.value;
                  setDisplayName(next);
                  if (!manualEdited.current) {
                    setManualContent(templateSkillMd(next, description, 'custom-skill'));
                  }
                }}
                maxLength={200}
                autoFocus
                aria-label="Skill 显示名称"
              />
            </label>
            <div className="field">
              <span>适用范围</span>
              <StudioSelect
                ariaLabel="技能适用范围"
                value={ownershipKind === 'role' ? roleId : ''}
                searchable
                options={[
                  {
                    value: '',
                    label: '所有智能体可用',
                    description: '共享技能，任何角色都可显式挂载'
                  },
                  ...roles
                    .filter((role) => !role.archived)
                    .map((role) => ({
                      value: role.roleId,
                      label: role.name || '未命名智能体',
                      description: role.description || undefined,
                      icon: <ActorAvatar name={role.name} avatar={role.avatar} size={16} />
                    }))
                ]}
                onChange={(value) => {
                  setOwnershipKind(value === '' ? 'shared' : 'role');
                  setRoleId(value);
                }}
              />
            </div>
          </div>
          <label className="field">
            <span>说明（可选）</span>
            <textarea
              value={description}
              onChange={(event) => setDescription(event.target.value)}
              rows={2}
              maxLength={4000}
            />
          </label>
          {mode === 'manual' ? (
            <label className="field">
              <span>SKILL.md</span>
              <textarea
                className="skills-create-manual"
                value={manualContent}
                onChange={(event) => {
                  manualEdited.current = true;
                  setManualContent(event.target.value);
                }}
                rows={12}
                spellCheck={false}
                aria-label="SKILL.md 草稿"
              />
            </label>
          ) : (
            <div className="skills-directory-import">
              <input
                ref={directoryInput}
                type="file"
                multiple
                {...({ webkitdirectory: '', directory: '' } as unknown as {
                  readonly webkitdirectory: string;
                  readonly directory: string;
                })}
                aria-label="选择 Skill 目录"
                onChange={(event) => {
                  void chooseDirectory(event.target.files);
                  event.target.value = '';
                }}
              />
              <button
                type="button"
                className="quiet-button"
                onClick={() => directoryInput.current?.click()}
              >
                <FolderOpen size={14} aria-hidden="true" />
                选择本机目录
              </button>
              {directoryFiles.length === 0 ? (
                <p className="config-muted-block">尚未选择目录。目录必须包含根 SKILL.md，二进制文件会按原字节保留。</p>
              ) : (
                <div className="skills-import-summary" role="status">
                  <strong>{directoryFiles.length} 个文件</strong>
                  <span>{formatBytes(directoryFiles.reduce((sum, file) => sum + file.size, 0))}</span>
                  <span>{directoryFiles.some((file) => file.path === 'SKILL.md') ? '包含 SKILL.md' : '缺少根 SKILL.md（服务端会拒绝）'}</span>
                </div>
              )}
              {importError ? <p className="form-error" role="alert">{importError}</p> : null}
            </div>
          )}
          <p className="config-footnote">
            <Info size={13} aria-hidden="true" />
            zip、URL、远程仓库和任意主机路径当前不支持；只接受当前选择的文件，不会隐式下载。
          </p>
          {error ? <p className="form-error" role="alert">{error}</p> : null}
        </div>
      ) : (
        <div className="config-form">
          <div className="skills-created-summary">
            <strong>{created.name || '未命名 Skill'}</strong>
            <span>ID {created.resourceId}</span>
            <span>修订 {created.revision}</span>
            <span>{createdFiles.length} 个文件</span>
          </div>
          <p className="config-muted-block">
            资源已创建。包保存失败时草稿已保留；重试只写同一个 ID，不会重新创建。
          </p>
          {error ? <p className="form-error" role="alert">{error}</p> : null}
          {retryConflict !== undefined ? (
            <button type="button" className="quiet-button" onClick={() => void refreshCreated()} disabled={busy}>
              <RefreshCw size={14} aria-hidden="true" />
              读取最新修订 {retryConflict}
            </button>
          ) : null}
        </div>
      )}
    </Dialog>
  );
}
