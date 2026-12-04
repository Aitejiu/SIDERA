import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  ArrowLeft,
  Boxes,
  ChevronDown,
  ChevronRight,
  File as FileIcon,
  FileText,
  Folder,
  FolderOpen,
  RefreshCw,
  Save,
  Upload
} from 'lucide-react';

import type {
  ResourceSummary,
  RoleSummary,
  SkillPackageManifest
} from '../chat/types.js';
import { ApiError, chatApi } from '../../shared/api/client.js';
import {
  bumpObjectEditVersion,
  clearDraft,
  draftKey,
  objectEditVersion,
  readDraft,
  writeDraft
} from '../../app/objectDrafts.js';
import { beginObjectSave, completeObjectSave, useObjectSaving } from '../../app/objectSave.js';
import { ErrorNotice, LoadingState, StatusBadge } from '../config/layout.js';
import {
  buildPackageTree,
  formatBytes,
  readDirectorySelection,
  type DraftPackageFile,
  type PackageTreeNode,
  type SkillPackageDraft
} from './packageFiles.js';
import {
  clearSkillSaveAck,
  publishSkillSaveAck,
  readSkillSaveAck,
  subscribeSkillSaveAck,
  type SkillSaveAck
} from './saveAcks.js';

type SkillView = 'overview' | 'files';
type PackageState = 'loading' | 'ready' | 'missing' | 'corrupt' | 'forbidden' | 'error';

interface PackageFailure {
  readonly kind: Exclude<PackageState, 'loading' | 'ready'>;
  readonly message: string;
}

interface SkillDetailPageProps {
  readonly skillId: string;
  readonly roles: readonly RoleSummary[];
  readonly onBack: () => void;
  readonly onChanged: () => void;
  readonly onObjectTitle: (title: string) => void;
}

function readView(): SkillView {
  return new URLSearchParams(window.location.search).get('view') === 'files' ? 'files' : 'overview';
}

function isSkillManifest(value: ResourceSummary['package']): value is SkillPackageManifest {
  return value !== undefined && 'packageHash' in value;
}

function roleIdOf(skill: ResourceSummary): string | undefined {
  return skill.ownership?.kind === 'role' ? skill.ownership.roleId : undefined;
}

function classifyPackageFailure(error: unknown): PackageFailure {
  if (error instanceof ApiError) {
    if (error.status === 403 || error.reasonCode === 'forbidden' || error.reasonCode === 'resource_ownership_denied') {
      return { kind: 'forbidden', message: '没有权限读取这个 Skill 包。' };
    }
    if (error.reasonCode === 'resource_package_missing') {
      return { kind: 'missing', message: '这个修订没有已保存的完整包。' };
    }
    if (error.reasonCode === 'resource_package_damaged') {
      return { kind: 'corrupt', message: '这个 Skill 包已损坏，不能按部分内容读取。' };
    }
    return { kind: 'error', message: error.message };
  }
  return { kind: 'error', message: error instanceof Error ? error.message : String(error) };
}

function fileFromPackage(
  file: { readonly path: string; readonly encoding: 'utf8' | 'base64'; readonly content: string },
  manifest: SkillPackageManifest | undefined
): DraftPackageFile {
  const item = manifest?.files.find((entry) => entry.path === file.path);
  const size =
    item?.size ??
    (file.encoding === 'base64'
      ? Math.floor((file.content.length * 3) / 4) - (file.content.endsWith('==') ? 2 : file.content.endsWith('=') ? 1 : 0)
      : new TextEncoder().encode(file.content).length);
  return {
    path: file.path,
    encoding: file.encoding,
    content: file.content,
    size,
    editable: file.encoding === 'utf8'
  };
}

function packageFiles(files: readonly DraftPackageFile[]) {
  return files.map(({ path, encoding, content }) => ({ path, encoding, content }));
}

function firstPath(files: readonly DraftPackageFile[]): string {
  return files.find((file) => file.path === 'SKILL.md')?.path ?? files[0]?.path ?? '';
}

function changedSince(file: DraftPackageFile, base: DraftPackageFile | undefined): boolean {
  return base === undefined || file.encoding !== base.encoding || file.content !== base.content;
}

/**
 * Rebase later local edits onto the completed save. Paths the user did not
 * touch after the save take the saved bytes; paths edited afterwards keep the
 * local edit. Files changed by the save at other paths are therefore not lost.
 */
function mergeSavedFiles(
  ours: readonly DraftPackageFile[],
  base: readonly DraftPackageFile[],
  saved: readonly DraftPackageFile[]
): DraftPackageFile[] {
  const baseByPath = new Map(base.map((file) => [file.path, file]));
  const oursByPath = new Map(ours.map((file) => [file.path, file]));
  const savedPaths = new Set(saved.map((file) => file.path));
  const merged: DraftPackageFile[] = [];
  for (const savedFile of saved) {
    const local = oursByPath.get(savedFile.path);
    merged.push(
      local !== undefined && changedSince(local, baseByPath.get(savedFile.path))
        ? local
        : savedFile
    );
  }
  for (const local of ours) {
    if (savedPaths.has(local.path)) continue;
    if (changedSince(local, baseByPath.get(local.path))) merged.push(local);
  }
  merged.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  return merged;
}

function packageStatus(skill: ResourceSummary): { readonly label: string; readonly tone: 'neutral' | 'complete' | 'attention' | 'blocked' } {
  if (skill.archived) return { label: '已归档', tone: 'neutral' };
  if (skill.missing.includes('body')) return { label: '缺包', tone: 'blocked' };
  if (skill.runnable) return { label: '完整', tone: 'complete' };
  return { label: '待补', tone: 'attention' };
}

export function SkillDetailPage({
  skillId,
  roles,
  onBack,
  onChanged,
  onObjectTitle
}: SkillDetailPageProps) {
  const [skill, setSkill] = useState<ResourceSummary | null>(null);
  const skillRef = useRef<ResourceSummary | null>(skill);
  skillRef.current = skill;
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [view, setView] = useState<SkillView>(readView);
  const [packageState, setPackageState] = useState<PackageState>('loading');
  const [packageError, setPackageError] = useState<PackageFailure | null>(null);
  const [files, setFiles] = useState<readonly DraftPackageFile[]>([]);
  const [originalFiles, setOriginalFiles] = useState<readonly DraftPackageFile[]>([]);
  const [activePath, setActivePath] = useState('');
  const [baseRevision, setBaseRevision] = useState(1);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [archiveBusy, setArchiveBusy] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const request = useRef(0);

  const filesRef = useRef(files);
  filesRef.current = files;
  const originalFilesRef = useRef(originalFiles);
  originalFilesRef.current = originalFiles;
  const baseRevisionRef = useRef(baseRevision);
  baseRevisionRef.current = baseRevision;
  const activePathRef = useRef(activePath);
  activePathRef.current = activePath;
  const loadingRef = useRef(loading);
  loadingRef.current = loading;
  const pendingAckRef = useRef<SkillSaveAck | null>(null);
  const consumedAckRef = useRef<string | null>(null);
  const importInput = useRef<HTMLInputElement>(null);
  const key = draftKey('skill', skillId, 'package');
  const objectSaving = useObjectSaving(key);
  const busy = saving || objectSaving;

  const load = useCallback(async () => {
    const requestId = ++request.current;
    setLoading(true);
    setLoadError(null);
    setPackageError(null);
    setSaveError(null);
    setConflict(false);
    setImportError(null);
    const draft = readDraft<SkillPackageDraft>(key);
    try {
      const summary = await chatApi.getResource(skillId);
      if (requestId !== request.current || summary.resourceId !== skillId) return;
      const pendingAck = readSkillSaveAck(skillId);
      if (pendingAck !== undefined && pendingAck.revision > summary.revision) {
        pendingAckRef.current = pendingAck;
        skillRef.current = pendingAck.summary;
        setSkill(pendingAck.summary);
        onObjectTitle(pendingAck.summary.name || '未命名 Skill');
        setLoading(false);
        return;
      }
      if (pendingAck !== undefined && pendingAck.revision < summary.revision) {
        clearSkillSaveAck(skillId, pendingAck.tokenId);
      }
      if (summary.revision < baseRevisionRef.current) {
        setLoading(false);
        return;
      }
      skillRef.current = summary;
      setSkill(summary);
      onObjectTitle(summary.name || '未命名 Skill');
      if (summary.kind !== 'skill') {
        setLoadError('这个对象不是 Skill；不会在 Skills 页面猜测它的包。');
        setLoading(false);
        return;
      }
      if (!summary.package || summary.missing.includes('body')) {
        setPackageState('missing');
        setPackageError({ kind: 'missing', message: '这个修订没有已保存的完整包。' });
        setFiles(draft?.files ?? []);
        setOriginalFiles([]);
        setBaseRevision(draft?.baseRevision ?? summary.revision);
        setActivePath(draft?.activePath ?? firstPath(draft?.files ?? []));
        setDirty(draft !== undefined);
        setLoading(false);
        return;
      }
      setPackageState('loading');
      const pkg = await chatApi.getSkillPackage(skillId, summary.revision, roleIdOf(summary));
      if (requestId !== request.current || summary.resourceId !== skillId) return;
      const ackAfterPackage = readSkillSaveAck(skillId);
      if (ackAfterPackage !== undefined && ackAfterPackage.revision > summary.revision) {
        pendingAckRef.current = ackAfterPackage;
        skillRef.current = ackAfterPackage.summary;
        setSkill(ackAfterPackage.summary);
        onObjectTitle(ackAfterPackage.summary.name || '未命名 Skill');
        setLoading(false);
        return;
      }
      if (summary.revision < baseRevisionRef.current) return;
      const loaded = pkg.files
        .map((file) => fileFromPackage(file, pkg.manifest))
        .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
      setOriginalFiles(loaded);
      const nextFiles = draft?.files ?? loaded;
      setFiles(nextFiles);
      setBaseRevision(draft?.baseRevision ?? summary.revision);
      setActivePath(
        draft?.activePath !== undefined && nextFiles.some((file) => file.path === draft.activePath)
          ? draft.activePath
          : firstPath(nextFiles)
      );
      setDirty(draft !== undefined);
      setPackageState('ready');
    } catch (error) {
      if (requestId !== request.current) return;
      if (error instanceof ApiError && error.reasonCode === 'resource_not_found') {
        setSkill(null);
        setLoadError('找不到这个 Skill；它可能已被删除，或链接不属于当前工作台。');
      } else if (skillRef.current === null) {
        setLoadError(error instanceof Error ? error.message : String(error));
      } else {
        const failure = classifyPackageFailure(error);
        setPackageState(failure.kind);
        setPackageError(failure);
        if (draft !== undefined) {
          setFiles(draft.files);
          setOriginalFiles([]);
          setBaseRevision(draft.baseRevision);
          setActivePath(draft.activePath);
          setDirty(true);
        }
      }
    } finally {
      if (requestId === request.current) setLoading(false);
    }
  }, [key, onObjectTitle, skillId]);

  useEffect(() => {
    skillRef.current = null;
    setSkill(null);
    setView(readView());
    setFiles([]);
    setOriginalFiles([]);
    setActivePath('');
    setDirty(false);
    setBaseRevision(1);
    setPackageState('loading');
    setPackageError(null);
    void load();
    return () => {
      request.current += 1;
    };
  }, [load]);

  useEffect(() => {
    if (objectSaving) return;
    const draft = readDraft<SkillPackageDraft>(key);
    if (draft === undefined) return;
    setBaseRevision((current) => (draft.baseRevision > current ? draft.baseRevision : current));
  }, [key, objectSaving]);

  useEffect(() => {
    const sync = () => setView(readView());
    window.addEventListener('popstate', sync);
    window.addEventListener('workbench:navigate', sync);
    return () => {
      window.removeEventListener('popstate', sync);
      window.removeEventListener('workbench:navigate', sync);
    };
  }, []);

  const selectView = (next: SkillView) => {
    setView(next);
    const url = new URL(window.location.href);
    if (next === 'overview') url.searchParams.delete('view');
    else url.searchParams.set('view', 'files');
    window.history.pushState({}, '', `${url.pathname}${url.search}${url.hash}`);
  };

  const writeCurrentDraft = (
    nextFiles: readonly DraftPackageFile[],
    nextActivePath: string,
    nextBaseRevision: number,
    error?: string
  ) => {
    writeDraft(key, {
      files: nextFiles,
      activePath: nextActivePath,
      baseRevision: nextBaseRevision,
      dirty: true,
      ...(error === undefined ? {} : { lastError: error })
    } satisfies SkillPackageDraft);
  };

  const applyAck = useCallback((ack: SkillSaveAck) => {
    const ackId = `${ack.tokenId}:${ack.revision}`;
    if (consumedAckRef.current === ackId) return;
    if (loadingRef.current || skillRef.current === null) {
      pendingAckRef.current = ack;
      return;
    }
    if (ack.revision < baseRevisionRef.current) {
      consumedAckRef.current = ackId;
      clearSkillSaveAck(skillId, ack.tokenId);
      return;
    }
    consumedAckRef.current = ackId;
    pendingAckRef.current = null;
    const editedAfterSave = objectEditVersion(key) > ack.editVersion;
    const nextFiles = editedAfterSave
      ? mergeSavedFiles(filesRef.current, originalFilesRef.current, ack.files)
      : ack.files;
    const nextActive = nextFiles.some((file) => file.path === activePathRef.current)
      ? activePathRef.current
      : firstPath(nextFiles);
    skillRef.current = ack.summary;
    setSkill(ack.summary);
    onObjectTitle(ack.summary.name || '未命名 Skill');
    setBaseRevision(ack.revision);
    setOriginalFiles(ack.files);
    setPackageState('ready');
    setPackageError(null);
    setSaveError(null);
    setConflict(false);
    setFiles(nextFiles);
    setActivePath(nextActive);
    setDirty(editedAfterSave);
    if (editedAfterSave) {
      writeDraft(key, {
        files: nextFiles,
        activePath: nextActive,
        baseRevision: ack.revision,
        dirty: true
      } satisfies SkillPackageDraft);
      setNotice(`已保存提交时的完整包（修订 ${ack.revision}）；后续编辑已保留。`);
    } else {
      clearDraft(key);
      setNotice(`已保存完整包，修订 ${ack.revision}。`);
    }
    clearSkillSaveAck(skillId, ack.tokenId);
  }, [key, onObjectTitle, skillId]);

  useEffect(() => {
    const check = () => {
      const ack = readSkillSaveAck(skillId);
      if (ack === undefined) return;
      if (loadingRef.current || skillRef.current === null) {
        pendingAckRef.current = ack;
        return;
      }
      applyAck(ack);
    };
    check();
    return subscribeSkillSaveAck(skillId, check);
  }, [applyAck, skillId]);

  useEffect(() => {
    if (loading) return;
    const ack = pendingAckRef.current ?? readSkillSaveAck(skillId);
    if (ack !== undefined) applyAck(ack);
  }, [applyAck, loading, skillId]);

  const updateFile = (index: number, content: string) => {
    const nextFiles = files.map((file, fileIndex) =>
      fileIndex === index
        ? {
            ...file,
            content,
            size: new TextEncoder().encode(content).length
          }
        : file
    );
    bumpObjectEditVersion(key);
    setFiles(nextFiles);
    setDirty(true);
    setNotice(null);
    setSaveError(null);
    writeCurrentDraft(nextFiles, activePath, baseRevision);
  };

  const selectFile = (path: string) => {
    setActivePath(path);
    if (dirty) writeCurrentDraft(files, path, baseRevision);
  };

  const resetDraft = () => {
    if (originalFiles.length === 0) return;
    setFiles(originalFiles);
    setDirty(false);
    setSaveError(null);
    setNotice(null);
    setConflict(false);
    clearDraft(key);
    setActivePath(firstPath(originalFiles));
  };

  const refreshBase = async () => {
    if (skill === null) return;
    const requestId = ++request.current;
    setSaveError(null);
    setNotice(null);
    setImportError(null);
    try {
      const summary = await chatApi.getResource(skillId);
      if (requestId !== request.current || summary.resourceId !== skillId) return;
      const pendingAck = readSkillSaveAck(skillId);
      if (pendingAck !== undefined && pendingAck.revision > summary.revision) {
        pendingAckRef.current = pendingAck;
        return;
      }
      if (summary.revision < baseRevisionRef.current) return;
      skillRef.current = summary;
      setSkill(summary);
      onObjectTitle(summary.name || '未命名 Skill');
      if (!summary.package || summary.missing.includes('body')) {
        setPackageState('missing');
        setPackageError({ kind: 'missing', message: '这个修订没有已保存的完整包。' });
        setBaseRevision(summary.revision);
        setConflict(false);
        if (dirty) writeCurrentDraft(filesRef.current, activePath, summary.revision);
        return;
      }
      const pkg = await chatApi.getSkillPackage(skillId, summary.revision, roleIdOf(summary));
      if (requestId !== request.current || summary.resourceId !== skillId) return;
      if (summary.revision < baseRevisionRef.current) return;
      const loaded = pkg.files
        .map((file) => fileFromPackage(file, pkg.manifest))
        .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
      setOriginalFiles(loaded);
      setBaseRevision(summary.revision);
      setConflict(false);
      setPackageState('ready');
      setPackageError(null);
      if (dirty) {
        writeCurrentDraft(filesRef.current, activePath, summary.revision);
        setNotice(`已核对最新修订 ${summary.revision}；草稿保留，保存会写入新快照。`);
      } else {
        setFiles(loaded);
        setActivePath(firstPath(loaded));
        setNotice(`已读取修订 ${summary.revision}。`);
      }
    } catch (error) {
      if (requestId !== request.current) return;
      const failure = classifyPackageFailure(error);
      setPackageState(failure.kind);
      setPackageError(failure);
      setSaveError(failure.message);
    }
  };

  const save = async () => {
    if (busy || !dirty || skill === null || packageState === 'forbidden' || skill.archived) return;
    const token = beginObjectSave(key);
    if (token === null) {
      setSaveError('保存正在进行中，请稍候。');
      return;
    }
    const submitted = files;
    const sharedDraft = readDraft<SkillPackageDraft>(key);
    const submittedRevision = Math.max(baseRevision, sharedDraft?.baseRevision ?? 0);
    if (submittedRevision !== baseRevision) setBaseRevision(submittedRevision);
    setSaving(true);
    setSaveError(null);
    setNotice(null);
    setConflict(false);
    try {
      const next = await chatApi.saveSkillPackage(skill.resourceId, submittedRevision, {
        ...(roleIdOf(skill) === undefined ? {} : { roleId: roleIdOf(skill) }),
        package: { format: 'workbench-skill-v1', files: packageFiles(submitted) }
      });
      const settlement = completeObjectSave(token);
      if (!settlement.current) return;
      const currentDraft = settlement.editedSince ? readDraft<SkillPackageDraft>(key) : undefined;
      const advancedRevision = Math.max(next.revision, currentDraft?.baseRevision ?? 0);
      setSkill(next);
      setBaseRevision(advancedRevision);
      setOriginalFiles(submitted);
      setPackageState('ready');
      setPackageError(null);
      onObjectTitle(next.name || '未命名 Skill');
      onChanged();
      if (!settlement.editedSince) {
        setFiles(submitted);
        setDirty(false);
        clearDraft(key);
        setNotice(`已保存完整包，修订 ${next.revision}。`);
      } else {
        setDirty(true);
        if (currentDraft !== undefined) {
          // The shared draft belongs to the current mounted/remounted editor.
          // Advance only its base revision; never replace its newer files with
          // the snapshot that this ACK submitted.
          writeDraft(key, {
            files: currentDraft.files,
            activePath: currentDraft.activePath,
            baseRevision: advancedRevision,
            dirty: true
          } satisfies SkillPackageDraft);
        }
        setNotice(`已保存提交时的完整包（修订 ${next.revision}）；之后的编辑仍保留，未提交。`);
      }
      // Hand the same successful ACK and exact submitted snapshot to a
      // remounted editor for this resource. This publisher instance consumes
      // its own copy through consumedAckRef.
      consumedAckRef.current = `${token.id}:${next.revision}`;
      publishSkillSaveAck({
        resourceId: skill.resourceId,
        revision: next.revision,
        files: submitted,
        summary: next,
        editVersion: token.editVersion,
        tokenId: token.id
      });
    } catch (error) {
      const settlement = completeObjectSave(token);
      const message = error instanceof Error ? error.message : String(error);
      if (settlement.current) {
        setSaveError(message);
        if (settlement.editedSince) {
          const currentDraft = readDraft<SkillPackageDraft>(key);
          if (currentDraft !== undefined) {
            // Keep the newer shared draft; attach the failure only.
            writeDraft(key, {
              files: currentDraft.files,
              activePath: currentDraft.activePath,
              baseRevision: currentDraft.baseRevision,
              dirty: true,
              lastError: message
            } satisfies SkillPackageDraft);
          }
        } else {
          writeCurrentDraft(filesRef.current, activePath, submittedRevision, message);
        }
        if (error instanceof ApiError && error.reasonCode === 'revision_conflict') setConflict(true);
      }
    } finally {
      setSaving(false);
    }
  };

  const importPackage = async (selected: FileList | null) => {
    if (selected === null) return;
    setImportError(null);
    setSaveError(null);
    try {
      const next = await readDirectorySelection(selected);
      if (next.length === 0) {
        setImportError('目录中没有可导入的文件。');
        return;
      }
      const path = firstPath(next);
      setFiles(next);
      setActivePath(path);
      setDirty(true);
      setPackageError((current) => current?.kind === 'forbidden' ? current : null);
      setNotice('已载入目录内容为内存草稿；保存后才会写入完整包。');
      writeCurrentDraft(next, path, baseRevision);
    } catch (error) {
      setImportError(error instanceof Error ? error.message : String(error));
    }
  };

  const archive = async () => {
    if (skill === null || archiveBusy) return;
    if (!window.confirm(`归档「${skill.name || '未命名 Skill'}」？历史修订和包会保留。`)) return;
    setArchiveBusy(true);
    setSaveError(null);
    try {
      const next = await chatApi.archiveResource(skill.resourceId, skill.revision);
      setSkill(next);
      onObjectTitle(next.name || '未命名 Skill');
      onChanged();
      setNotice('已归档；文件仍可查看，保存已停用。');
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : String(error));
    } finally {
      setArchiveBusy(false);
    }
  };

  const activeFile = files.find((file) => file.path === activePath);
  const packageManifest = skill !== null && isSkillManifest(skill.package) ? skill.package : undefined;
  const showEditor =
    packageState === 'ready' ||
    (dirty && packageState !== 'forbidden' && packageState !== 'loading');
  const status = skill === null ? null : packageStatus(skill);
  const ownerLabel = (() => {
    const ownership = skill?.ownership;
    if (ownership?.kind === 'role') {
      const role = roles.find((item) => item.roleId === ownership.roleId);
      return role === undefined
        ? `角色 ${ownership.roleId.slice(0, 8)}…（记录缺失）`
        : `角色 · ${role.name || '未命名角色'}`;
    }
    return '共享库';
  })();

  if (loading) {
    return (
      <section className="config-page">
        <LoadingState label="正在读取 Skill 与完整包…" />
      </section>
    );
  }

  if (loadError !== null || skill === null) {
    return (
      <section className="config-page">
        <button type="button" className="config-back" onClick={onBack}>
          <ArrowLeft size={14} aria-hidden="true" />
          返回 Skills
        </button>
        <ErrorNotice message={loadError ?? '找不到这个 Skill。'} onRetry={() => void load()} retryLabel="重新读取" />
      </section>
    );
  }

  return (
    <section className="config-page skill-detail" aria-labelledby="skill-title">
      <div className="config-breadcrumb">
        <button type="button" className="config-link" onClick={onBack}>
          Skills
        </button>
        <span aria-hidden="true">/</span>
        <span title={skill.name}>{skill.name || '未命名 Skill'}</span>
      </div>

      <header className="config-detail-header skill-detail__header">
        <span className="config-detail-avatar config-detail-avatar--square" aria-hidden="true">
          <Boxes size={16} />
        </span>
        <div className="config-detail-identity">
          <div className="config-detail-titleline">
            <h1 id="skill-title">{skill.name || '未命名 Skill'}</h1>
            {status !== null ? <StatusBadge tone={status.tone}>{status.label}</StatusBadge> : null}
          </div>
          <p>{skill.description || '未提供说明'}</p>
          <div className="config-detail-meta">
            <span>{ownerLabel}</span>
            <span>修订 {skill.revision}</span>
            <span>更新 {new Date(skill.updatedAt).toLocaleString()}</span>
            {packageManifest !== undefined ? (
              <span>{packageManifest.files.length} 个文件 · {formatBytes(packageManifest.totalBytes)}</span>
            ) : null}
          </div>
        </div>
        <div className="config-detail-actions">
          <button type="button" className="quiet-button" onClick={() => void load()} disabled={loading}>
            <RefreshCw size={14} aria-hidden="true" />
            刷新
          </button>
          {!skill.archived ? (
            <button
              type="button"
              className="quiet-button"
              onClick={() => void archive()}
              disabled={archiveBusy}
            >
              <Archive size={14} aria-hidden="true" />
              {archiveBusy ? '正在归档…' : '归档'}
            </button>
          ) : null}
        </div>
      </header>

      <nav className="config-subtabs skill-detail__tabs" aria-label="Skill 视图">
        <button type="button" aria-current={view === 'overview' ? 'page' : undefined} onClick={() => selectView('overview')}>
          概览
        </button>
        <button type="button" aria-current={view === 'files' ? 'page' : undefined} onClick={() => selectView('files')}>
          文件 {files.length > 0 ? files.length : packageManifest?.files.length ?? ''}
        </button>
      </nav>

      {saveError !== null ? (
        <ErrorNotice
          message={saveError}
          {...(conflict ? { onRetry: () => void refreshBase(), retryLabel: '读取最新修订' } : {})}
        />
      ) : null}
      {notice !== null ? <p className="config-success" role="status">{notice}</p> : null}
      {importError !== null ? <ErrorNotice message={importError} /> : null}

      <div hidden={view !== 'overview'}>
        <div className="settings-card">
          <header className="settings-card__header">
            <div>
              <h2>概览</h2>
              <p>只显示公开资源元数据与已保存包摘要；不会执行脚本或调用 Native。</p>
            </div>
          </header>
          <div className="settings-card__body">
            <div className="settings-row"><div className="settings-row__label"><span>类型</span></div><div className="settings-row__value">Skill</div></div>
            <div className="settings-row"><div className="settings-row__label"><span>归属</span></div><div className="settings-row__value">{ownerLabel}</div></div>
            <div className="settings-row"><div className="settings-row__label"><span>状态</span></div><div className="settings-row__value">{status?.label ?? '未核验'}{skill.missing.length > 0 ? ` · ${skill.missing.join('、')}` : ''}</div></div>
            <div className="settings-row"><div className="settings-row__label"><span>修订</span></div><div className="settings-row__value">{skill.revision}{dirty ? ` · 草稿基于 ${baseRevision}` : ''}</div></div>
            {packageManifest !== undefined ? (
              <>
                <div className="settings-row"><div className="settings-row__label"><span>包</span></div><div className="settings-row__value">{packageManifest.format} · 根 {packageManifest.root}</div></div>
                <div className="settings-row"><div className="settings-row__label"><span>文件</span></div><div className="settings-row__value">{packageManifest.files.length} 个 · {formatBytes(packageManifest.totalBytes)}</div></div>
                <div className="settings-row"><div className="settings-row__label"><span>包摘要</span></div><div className="settings-row__value config-mono">{packageManifest.packageHash}</div></div>
              </>
            ) : (
              <div className="settings-row"><div className="settings-row__label"><span>包</span></div><div className="settings-row__value">{packageError?.message ?? '没有完整包'}</div></div>
            )}
            <div className="settings-row"><div className="settings-row__label"><span>创建 / 更新</span></div><div className="settings-row__value">{new Date(skill.createdAt).toLocaleString()} / {new Date(skill.updatedAt).toLocaleString()}</div></div>
          </div>
        </div>
      </div>

      <div hidden={view !== 'files'}>
        {packageState === 'forbidden' ? (
          <ErrorNotice message={packageError?.message ?? '没有权限读取这个 Skill 包。'} />
        ) : !showEditor ? (
          <div className="skills-package-empty">
            <EmptyPackageState
              state={packageState}
              message={packageError?.message}
              archived={skill.archived}
              onImport={() => importInput.current?.click()}
              onRetry={() => void load()}
            />
          </div>
        ) : (
          <div className="skills-file-layout">
            <aside className="skills-file-sidebar" aria-label="包文件">
              <div className="skills-file-toolbar">
                <span>文件</span>
                <button
                  type="button"
                  className="icon-button"
                  title="导入完整包目录"
                  aria-label="导入完整包目录"
                  onClick={() => importInput.current?.click()}
                  disabled={skill.archived}
                >
                  <Upload size={14} aria-hidden="true" />
                </button>
              </div>
              <SkillFileTree files={files} activePath={activePath} onSelect={selectFile} />
            </aside>
            <div className="skills-file-main">
              <div className="skills-file-toolbar">
                <span className="config-mono" title={activeFile?.path}>{activeFile?.path ?? '未选择文件'}</span>
                <span className="config-subline">
                  {activeFile === undefined
                    ? ''
                    : activeFile.editable
                      ? `UTF-8 · ${formatBytes(activeFile.size)}`
                      : `二进制 · ${formatBytes(activeFile.size)}`}
                </span>
              </div>
              {activeFile === undefined ? (
                <p className="config-muted-block">选择左侧文件查看内容。</p>
              ) : activeFile.editable ? (
                <label className="skills-file-editor-field">
                  <span className="sr-only">{activeFile.path} 内容</span>
                  <textarea
                    className="skills-file-editor"
                    value={activeFile.content}
                    onChange={(event) => {
                      const index = files.findIndex((file) => file.path === activeFile.path);
                      if (index >= 0) updateFile(index, event.target.value);
                    }}
                    spellCheck={false}
                    readOnly={skill.archived}
                    aria-label={`${activeFile.path} 内容`}
                  />
                </label>
              ) : (
                <div className="skills-binary-note">
                  二进制文件，保存时按原字节保留，不能在此编辑。
                </div>
              )}
            </div>
          </div>
        )}
        <div className="config-actions skills-file-actions">
          <span className="config-char-count" role="status">
            {dirty ? `未保存草稿 · 基于修订 ${baseRevision}` : '没有未保存修改'}
          </span>
          <button type="button" className="quiet-button" onClick={resetDraft} disabled={!dirty || originalFiles.length === 0 || busy}>
            还原未保存修改
          </button>
          <button type="button" className="primary-button" onClick={() => void save()} disabled={!dirty || busy || skill.archived || packageState === 'forbidden'}>
            <Save size={14} aria-hidden="true" />
            {busy ? '正在保存…' : '保存完整快照'}
          </button>
        </div>
      </div>

      <input
        ref={importInput}
        type="file"
        multiple
        {...({ webkitdirectory: '', directory: '' } as unknown as {
          readonly webkitdirectory: string;
          readonly directory: string;
        })}
        aria-label="导入 Skill 目录"
        hidden
        onChange={(event) => {
          void importPackage(event.target.files);
          event.target.value = '';
        }}
      />
    </section>
  );
}

function EmptyPackageState({
  state,
  message,
  archived,
  onImport,
  onRetry
}: {
  readonly state: PackageState;
  readonly message: string | undefined;
  readonly archived: boolean;
  readonly onImport: () => void;
  readonly onRetry: () => void;
}) {
  if (state === 'corrupt') {
    return (
      <ErrorNotice
        message={message ?? '这个 Skill 包已损坏，不能按部分内容读取。'}
        onRetry={onRetry}
        retryLabel="重新读取"
      />
    );
  }
  if (state === 'missing') {
    return (
      <div className="config-empty" role="status">
        <FileText size={22} strokeWidth={1.4} aria-hidden="true" />
        <strong>这个修订还没有完整包</strong>
        <p>可以从本机目录导入完整文件包。导入只形成草稿，显式保存后才会写入新修订。</p>
        {!archived ? (
          <button type="button" className="primary-button" onClick={onImport}>
            <Upload size={14} aria-hidden="true" />
            导入完整包
          </button>
        ) : null}
      </div>
    );
  }
  return (
    <ErrorNotice message={message ?? '完整包暂时无法读取。'} onRetry={onRetry} retryLabel="重新读取" />
  );
}

function SkillFileTree({
  files,
  activePath,
  onSelect
}: {
  readonly files: readonly DraftPackageFile[];
  readonly activePath: string;
  readonly onSelect: (path: string) => void;
}) {
  const tree = useMemo(() => buildPackageTree(files), [files]);
  const directories = useMemo(() => {
    const result: string[] = [];
    const walk = (nodes: readonly PackageTreeNode[]) => {
      for (const node of nodes) {
        if (node.type === 'directory') {
          result.push(node.path);
          walk(node.children);
        }
      }
    };
    walk(tree);
    return result;
  }, [tree]);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set(directories));

  useEffect(() => {
    setExpanded((current) => {
      const next = new Set(current);
      let changed = false;
      for (const path of directories) {
        if (!next.has(path)) {
          next.add(path);
          changed = true;
        }
      }
      return changed ? next : current;
    });
  }, [directories]);

  const toggle = (path: string) => {
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  const renderNodes = (nodes: readonly PackageTreeNode[], depth: number) =>
    nodes.map((node) => {
      if (node.type === 'directory') {
        const open = expanded.has(node.path);
        return (
          <div key={`dir:${node.path}`} role="treeitem" aria-expanded={open} aria-label={node.name}>
            <button
              type="button"
              className="skills-tree-row skills-tree-row--directory"
              style={{ paddingLeft: `${8 + depth * 14}px` }}
              onClick={() => toggle(node.path)}
              title={node.path}
            >
              {open ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
              {open ? <FolderOpen size={14} aria-hidden="true" /> : <Folder size={14} aria-hidden="true" />}
              <span>{node.name}</span>
            </button>
            {open ? <div role="group">{renderNodes(node.children, depth + 1)}</div> : null}
          </div>
        );
      }
      const selected = node.path === activePath;
      return (
        <div key={`file:${node.path}:${node.fileIndex}`} role="treeitem" aria-selected={selected} aria-label={node.name}>
          <button
            type="button"
            className={`skills-tree-row${selected ? ' is-active' : ''}`}
            style={{ paddingLeft: `${8 + depth * 14 + 16}px` }}
            onClick={() => onSelect(node.path)}
            title={node.path}
          >
            {node.file.editable ? <FileText size={13} aria-hidden="true" /> : <FileIcon size={13} aria-hidden="true" />}
            <span>{node.name}</span>
            {node.path === 'SKILL.md' ? <small>主文件</small> : null}
          </button>
        </div>
      );
    });

  if (files.length === 0) {
    return <p className="config-muted-block skills-tree-empty">还没有文件。导入完整包或从创建流程开始。</p>;
  }
  return (
    <div className="skills-tree" role="tree" aria-label="Skill 包文件树">
      {renderNodes(tree, 0)}
    </div>
  );
}
