import { useRef, useState } from 'react';
import { FolderOpen, Info, RefreshCw } from 'lucide-react';

import type { ResourceOwnership, ResourceSummary, RoleSummary } from '../chat/types.js';
import { ApiError, chatApi } from '../../shared/api/client.js';
import { Dialog } from '../../shared/ui/Dialog.js';
import { StudioSelect } from '../../shared/ui/StudioSelect.js';
import { ActorAvatar } from '../roles/ActorAvatar.js';
import {
  MountToAgentsPicker,
  mountFailureMessage,
  mountResourceToRoles
} from '../roles/MountToAgentsPicker.js';
import { clearDraft, draftKey, writeDraft } from '../../app/objectDrafts.js';
import {
  formatBytes,
  readDirectorySelection,
  type DraftPackageFile
} from './packageFiles.js';

interface SkillCreateDialogProps {
  readonly roles: readonly RoleSummary[];
  readonly defaultMountRoleIds?: readonly string[];
  readonly onRolesChanged?: () => void;
  readonly onClose: () => void;
  readonly onCreated: (
    skill: ResourceSummary,
    mountWarning?: string | null
  ) => void;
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

function slugFromName(value: string): string {
  const slug = value
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
    .replace(/-+$/g, '');
  return slug || 'custom-skill';
}

function composeSkillMd(slug: string, description: string, body: string): string {
  return `---\nname: ${slug || 'custom-skill'}\ndescription: ${JSON.stringify(
    description.trim() || '本地 Skill 包。'
  )}\n---\n\n${body.trim() || '在这里写 Skill 指令。'}\n`;
}

function unquoteSkillValue(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const value = raw.trim();
  if (value.startsWith('"') && value.endsWith('"')) {
    try { return JSON.parse(value) as string; } catch { return value.slice(1, -1); }
  }
  if (value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1);
  return value;
}

function normalizeSkillSlug(value: string): string {
  const trimmed = value.trim();
  if (/^[a-z0-9]+(?:-[a-z0-9]+)*(?:::[a-z0-9]+(?:-[a-z0-9]+)*)*$/.test(trimmed)) {
    return trimmed;
  }
  return slugFromName(trimmed);
}

function parseSkillMarkdown(raw: string): {
  readonly name?: string;
  readonly description?: string;
  readonly slug?: string;
  readonly body: string;
} {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n)?/.exec(raw);
  if (match === null) return { body: raw };
  const frontmatter = match[1] ?? '';
  const name = unquoteSkillValue(/^name:\s*(.+)$/m.exec(frontmatter)?.[1]);
  const description = unquoteSkillValue(
    /^description:\s*(.+)$/m.exec(frontmatter)?.[1]
  );
  return {
    ...(name === undefined ? {} : { name, slug: normalizeSkillSlug(name) }),
    ...(description === undefined ? {} : { description }),
    body: raw.slice(match[0].length)
  };
}

export function SkillCreateDialog({
  roles,
  defaultMountRoleIds = [],
  onRolesChanged,
  onClose,
  onCreated
}: SkillCreateDialogProps) {
  const [mode, setMode] = useState<SourceMode>('manual');
  const [displayName, setDisplayName] = useState('');
  const [slug, setSlug] = useState('custom-skill');
  const [slugEdited, setSlugEdited] = useState(false);
  const [description, setDescription] = useState('');
  const [body, setBody] = useState('');
  const [sourceOpen, setSourceOpen] = useState(false);
  const [ownershipKind, setOwnershipKind] = useState<'shared' | 'role'>('shared');
  const [roleId, setRoleId] = useState('');
  const [mountRoleIds, setMountRoleIds] = useState<ReadonlySet<string>>(
    () => new Set(defaultMountRoleIds)
  );
  const [manualContent, setManualContent] = useState(() =>
    composeSkillMd('custom-skill', '', '在这里写 Skill 指令。')
  );
  const [directoryFiles, setDirectoryFiles] = useState<readonly DraftPackageFile[]>([]);
  const [directoryBusy, setDirectoryBusy] = useState(false);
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
      const root = next.find((file) => file.path === 'SKILL.md');
      if (root !== undefined && root.encoding === 'utf8') {
        const parsed = parseSkillMarkdown(root.content);
        if (displayName.trim() === '' && parsed.name !== undefined) {
          setDisplayName(parsed.name);
        }
        if (!slugEdited && parsed.slug !== undefined) setSlug(parsed.slug);
        if (description.trim() === '' && parsed.description !== undefined) {
          setDescription(parsed.description);
        }
      }
    } catch (readError) {
      setDirectoryFiles([]);
      setImportError(`读取目录失败：${errorMessage(readError)}`);
    }
  };


  const importFromDirectory = async () => {
    if (directoryBusy) return;
    setDirectoryBusy(true);
    setImportError(null);
    try {
      const picked = await chatApi.pickSystemPath({
        mode: 'directory',
        prompt: '选择包含 SKILL.md 的本地技能文件夹',
        authorizeWorkspace: false
      });
      if (picked.cancelled || picked.path === null) return;
      const result = await chatApi.importSkillDirectory({
        directory: picked.path,
        ...(ownershipKind === 'role' && roleId !== '' ? { roleId } : {})
      });
      const imported = result.imported[0];
      if (imported !== undefined) {
        if (ownershipKind === 'role' && roleId !== '') {
          // The server already mounted the explicitly targeted role.
          onRolesChanged?.();
          onCreated(imported, null);
        } else {
          await finishWithMount(imported);
        }
      }
    } catch (importFailure) {
      setImportError(`导入技能目录失败：${errorMessage(importFailure)}`);
    } finally {
      setDirectoryBusy(false);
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
      package: { format: 'sidera-skill-v1', files: packageFiles(files) }
    });
    return updated;
  };

  const finishWithMount = async (saved: ResourceSummary) => {
    let warning: string | null = null;
    const targets =
      saved.ownership?.kind === 'role'
        ? [saved.ownership.roleId]
        : [...mountRoleIds];
    if (targets.length > 0) {
      try {
        const mounted = await mountResourceToRoles(
          { resourceId: saved.resourceId, revision: saved.revision },
          targets,
          roles
        );
        warning = mountFailureMessage(mounted);
        onRolesChanged?.();
      } catch (mountFailure) {
        warning = `技能已创建，但部分智能体未能挂载：${
          errorMessage(mountFailure)
        }。可稍后在智能体中重新勾选。`;
      }
    }
    onCreated(saved, warning);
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
        await finishWithMount(updated);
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
        await finishWithMount(updated);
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
          ? '填写名称与指令即可创建技能，也可从本地文件夹导入完整技能目录。'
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
              {busy ? '正在创建…' : '创建技能'}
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
                  const nextSlug = slugEdited ? slug : slugFromName(next);
                  setDisplayName(next);
                  if (!slugEdited) setSlug(nextSlug);
                  setManualContent(composeSkillMd(nextSlug, description, body));
                }}
                maxLength={200}
                autoFocus
                placeholder="例如：代码审查助手"
                aria-label="Skill 显示名称"
              />
            </label>
            <label className="field">
              <span>调用标识（/命令名）</span>
              <input
                value={slug}
                onChange={(event) => {
                  const next = event.target.value;
                  setSlug(next);
                  setSlugEdited(true);
                  setManualContent(composeSkillMd(next, description, body));
                }}
                maxLength={64}
                spellCheck={false}
                aria-label="技能调用标识"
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
              onChange={(event) => {
                const next = event.target.value;
                setDescription(next);
                setManualContent(composeSkillMd(slug, next, body));
              }}
              rows={2}
              maxLength={4000}
              placeholder="简要说明这个技能解决什么问题、何时使用"
              aria-label="技能说明"
            />
          </label>
          {ownershipKind === 'role' && roleId !== '' ? (
            <p className="config-muted-block">
              创建后将自动挂载到该专属智能体。
            </p>
          ) : (
            <MountToAgentsPicker
              roles={roles}
              selected={mountRoleIds}
              onChange={setMountRoleIds}
            />
          )}
          {mode === 'manual' ? (
            <>
              <label className="field">
                <span>技能指令正文（Markdown）</span>
                <textarea
                  className="skills-create-manual"
                  value={body}
                  onChange={(event) => {
                    const next = event.target.value;
                    setBody(next);
                    setManualContent(composeSkillMd(slug, description, next));
                  }}
                  rows={10}
                  spellCheck={false}
                  placeholder="在这里输入该技能的执行说明与步骤…"
                  aria-label="技能指令正文"
                />
              </label>
              <button
                type="button"
                className="quiet-button skills-create-source-toggle"
                aria-expanded={sourceOpen}
                onClick={() => setSourceOpen((current) => !current)}
              >
                查看 / 编辑完整 SKILL.md 源码
              </button>
              {sourceOpen ? (
                <label className="field">
                  <span>完整 SKILL.md 源码</span>
                  <textarea
                    className="skills-create-manual"
                    value={manualContent}
                    onChange={(event) => {
                      const next = event.target.value;
                      setManualContent(next);
                      const parsed = parseSkillMarkdown(next);
                      setBody(parsed.body);
                      if (displayName.trim() === '' && parsed.name !== undefined) {
                        setDisplayName(parsed.name);
                      }
                      if (!slugEdited && parsed.slug !== undefined) {
                        setSlug(parsed.slug);
                        setSlugEdited(true);
                      }
                      if (description.trim() === '' && parsed.description !== undefined) {
                        setDescription(parsed.description);
                      }
                    }}
                    rows={12}
                    spellCheck={false}
                    aria-label="SKILL.md 草稿"
                  />
                </label>
              ) : null}
            </>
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
              <button
                type="button"
                className="quiet-button"
                disabled={directoryBusy || busy}
                onClick={() => void importFromDirectory()}
              >
                <FolderOpen size={14} aria-hidden="true" />
                {directoryBusy ? '正在导入…' : '打开访达选择技能目录…'}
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
            {mode === 'manual'
              ? '技能保存在本机工作台目录中，不会联网上传或自动执行脚本。'
              : '仅导入你选定的本地技能文件，不会联网下载或自动执行脚本。'}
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
