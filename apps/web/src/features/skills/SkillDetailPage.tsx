import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  File as FileIcon,
  FileText,
  Folder,
  FolderOpen,
  Plus,
  RefreshCw,
  Trash2,
  Upload
} from 'lucide-react';
import { parse as parseYaml } from 'yaml';

import type {
  ResourceSummary,
  RoleSummary,
  SkillPackageManifest
} from '../chat/types.js';
import { ApiError, chatApi } from '../../shared/api/client.js';
import { clearDraft, draftKey, readDraft, writeDraft } from '../../app/objectDrafts.js';
import { ChatMarkdown } from '../chat/ChatMarkdown.js';
import { ErrorNotice, LoadingState } from '../config/layout.js';
import {
  buildPackageTree,
  formatBytes,
  readDirectorySelection,
  type DraftPackageFile,
  type PackageTreeNode,
  type SkillPackageDraft
} from './packageFiles.js';
import { UsedByAgentsPill } from '../roles/UsedByAgentsPill.js';
import {
  AssignResourceToAgentsDialog,
  mountedRolesPhrase,
  rolesMountedOnResources,
  syncMountedRolesToRevision,
  unmountResourcesFromRoles
} from '../roles/AssignResourceToAgentsDialog.js';

type SkillView = 'overview' | 'files';
type FileMode = 'preview' | 'raw';
type SaveState = 'saved' | 'saving' | 'error';

interface PackageFailure {
  readonly kind: 'missing' | 'corrupt' | 'forbidden' | 'error';
  readonly message: string;
}

interface SkillDetailPageProps {
  readonly skillId: string;
  readonly roles: readonly RoleSummary[];
  readonly onBack: () => void;
  readonly onChanged: () => void;
  readonly onObjectTitle: (title: string) => void;
}

const SKILL_MD = 'SKILL.md';
const AUTOSAVE_DELAY_MS = 700;
const SKILL_NAME_PATTERN =
  /^[a-z0-9]+(?:-[a-z0-9]+)*(?:::[a-z0-9]+(?:-[a-z0-9]+)*)*$/;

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
    if (
      error.status === 403 ||
      error.reasonCode === 'forbidden' ||
      error.reasonCode === 'resource_ownership_denied'
    ) {
      return { kind: 'forbidden', message: '没有权限读取这个技能的文件包。' };
    }
    if (error.reasonCode === 'resource_package_missing') {
      return { kind: 'missing', message: '这个技能还没有已保存的文件包。' };
    }
    if (error.reasonCode === 'resource_package_damaged') {
      return { kind: 'corrupt', message: '这个技能的文件包已损坏，不能按部分内容读取。' };
    }
    return { kind: 'error', message: error.message };
  }
  return { kind: 'error', message: error instanceof Error ? error.message : String(error) };
}

function isRevisionConflict(error: unknown): boolean {
  return error instanceof ApiError && error.reasonCode === 'revision_conflict';
}

function fileFromPackage(
  file: { readonly path: string; readonly encoding: 'utf8' | 'base64'; readonly content: string },
  manifest: SkillPackageManifest | undefined
): DraftPackageFile {
  const item = manifest?.files.find((entry) => entry.path === file.path);
  const size =
    item?.size ??
    (file.encoding === 'base64'
      ? Math.floor((file.content.length * 3) / 4) -
        (file.content.endsWith('==') ? 2 : file.content.endsWith('=') ? 1 : 0)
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

function sortFiles(files: readonly DraftPackageFile[]): DraftPackageFile[] {
  return [...files].sort((left, right) =>
    left.path < right.path ? -1 : left.path > right.path ? 1 : 0
  );
}

function firstPath(files: readonly DraftPackageFile[]): string {
  return files.find((file) => file.path === SKILL_MD)?.path ?? files[0]?.path ?? '';
}

function filesDiffer(
  left: readonly DraftPackageFile[],
  right: readonly DraftPackageFile[]
): boolean {
  if (left.length !== right.length) return true;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]!;
    const b = right[index]!;
    if (a.path !== b.path || a.encoding !== b.encoding || a.content !== b.content) return true;
  }
  return false;
}

function isMarkdownPath(path: string): boolean {
  return path.toLocaleLowerCase().endsWith('.md');
}

interface FrontmatterInspection {
  readonly name?: string;
  readonly allowedTools: readonly string[];
  readonly body: string;
  readonly error: string | null;
}

/**
 * Client-side mirror of the server's SKILL.md frontmatter admission so the
 * editor can keep a plain-language hint and avoid sending a package the server
 * would reject. The server remains the final validator.
 */
function inspectSkillMd(content: string | undefined): FrontmatterInspection {
  if (content === undefined) {
    return {
      allowedTools: [],
      body: '',
      error: '缺少 SKILL.md 入口文件，保存前请先在「文件包」中创建。'
    };
  }
  const lines = content.split(/\r?\n/);
  if (lines[0] !== '---') {
    return {
      allowedTools: [],
      body: content,
      error: 'SKILL.md 需要以 --- 包围的 YAML frontmatter 开始。'
    };
  }
  const end = lines.indexOf('---', 1);
  if (end < 0) {
    return {
      allowedTools: [],
      body: lines.slice(1).join('\n'),
      error: 'YAML frontmatter 缺少结束的 ---，保存前请补全。'
    };
  }
  const raw = lines.slice(1, end).join('\n');
  const body = lines.slice(end + 1).join('\n');
  try {
    const parsed: unknown = parseYaml(raw);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { allowedTools: [], body, error: 'YAML frontmatter 必须是一个映射。' };
    }
    const record = parsed as Record<string, unknown>;
    const name = typeof record.name === 'string' ? record.name : undefined;
    if (name === undefined || !SKILL_NAME_PATTERN.test(name)) {
      return {
        allowedTools: [],
        body,
        error: 'frontmatter name 需为 kebab-case（可含 :: 命名空间）。'
      };
    }
    if (typeof record.description !== 'string' || record.description.trim() === '') {
      return {
        ...(name === undefined ? {} : { name }),
        allowedTools: [],
        body,
        error: 'frontmatter description 不能为空。'
      };
    }
    const allowedRaw = record['allowed-tools'];
    const allowedTools =
      typeof allowedRaw === 'string'
        ? [allowedRaw]
        : Array.isArray(allowedRaw)
          ? allowedRaw.filter((item): item is string => typeof item === 'string')
          : [];
    return { name, allowedTools, body, error: null };
  } catch (error) {
    return {
      allowedTools: [],
      body,
      error: `YAML frontmatter 解析失败：${
        error instanceof Error ? error.message : String(error)
      }`
    };
  }
}

export function validateNewFilePath(
  rawPath: string,
  existingPaths: readonly string[]
): string {
  const path = rawPath.trim();
  if (path === '') return '请输入文件路径。';
  if (path.startsWith('/')) return '路径不能以 / 开头。';
  if (path.endsWith('/')) return '路径不能以 / 结尾，请输入完整文件名。';
  if (path.includes('..')) return '路径不能包含 ..。';
  if (path.includes(':')) return '路径不能包含 :。';
  if (path.includes('//')) return '路径不能包含连续斜杠。';
  const segments = path.split('/');
  if (segments.some((segment) => segment === '' || segment === '.')) {
    return '路径包含无效片段。';
  }
  if (existingPaths.includes(path)) return '已存在同名文件。';
  if (existingPaths.some((other) => other.startsWith(`${path}/`))) return '已存在同名目录。';
  if (existingPaths.some((other) => path.startsWith(`${other}/`))) {
    return '上级路径已经是文件。';
  }
  return '';
}

export function SkillDetailPage({
  skillId,
  roles,
  onBack,
  onChanged,
  onObjectTitle
}: SkillDetailPageProps) {
  const [skill, setSkill] = useState<ResourceSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [packageFailure, setPackageFailure] = useState<PackageFailure | null>(null);
  const [view, setView] = useState<SkillView>(readView);
  const [files, setFiles] = useState<readonly DraftPackageFile[]>([]);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [activePath, setActivePath] = useState('');
  const [fileMode, setFileMode] = useState<FileMode>('preview');
  const [saveState, setSaveState] = useState<SaveState>('saved');
  const [saveError, setSaveError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [archiveBusy, setArchiveBusy] = useState(false);
  const [hostSyncing, setHostSyncing] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [addingFile, setAddingFile] = useState(false);
  const [newFilePath, setNewFilePath] = useState('');
  const [newFileError, setNewFileError] = useState('');
  const [assignOpen, setAssignOpen] = useState(false);

  const skillRef = useRef<ResourceSummary | null>(skill);
  skillRef.current = skill;
  const filesRef = useRef(files);
  filesRef.current = files;
  const nameRef = useRef(name);
  nameRef.current = name;
  const descriptionRef = useRef(description);
  descriptionRef.current = description;
  const loadingRef = useRef(loading);
  loadingRef.current = loading;
  const propsRef = useRef({ roles, onChanged, onObjectTitle });
  propsRef.current = { roles, onChanged, onObjectTitle };
  const savedRef = useRef<{
    name: string;
    description: string;
    files: readonly DraftPackageFile[];
  }>({ name: '', description: '', files: [] });
  const timerRef = useRef<number | null>(null);
  const savingRef = useRef(false);
  const queuedRef = useRef(false);
  const requestRef = useRef(0);
  const mountedRef = useRef(true);
  const importInput = useRef<HTMLInputElement>(null);
  const packageFailureRef = useRef<PackageFailure | null>(packageFailure);
  packageFailureRef.current = packageFailure;
  const key = draftKey('skill', skillId, 'package');

  const currentDirty = useCallback(() => {
    const saved = savedRef.current;
    return (
      nameRef.current.trim() !== saved.name ||
      descriptionRef.current.trim() !== saved.description ||
      filesDiffer(filesRef.current, saved.files)
    );
  }, []);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const writeCurrentDraft = useCallback(
    (nextFiles: readonly DraftPackageFile[], nextActive = activePath) => {
      writeDraft(key, {
        files: nextFiles,
        activePath: nextActive,
        baseRevision: skillRef.current?.revision ?? 1,
        dirty: true
      } satisfies SkillPackageDraft);
    },
    [activePath, key]
  );

  const persist = useCallback(async () => {
    if (savingRef.current) {
      queuedRef.current = true;
      return;
    }
    const summary = skillRef.current;
    if (summary === null || summary.archived || loadingRef.current) return;
    const targetFiles = filesRef.current;
    const targetName = nameRef.current.trim();
    const targetDescription = descriptionRef.current.trim();
    const saved = savedRef.current;
    const metaChanged =
      targetName !== saved.name || targetDescription !== saved.description;
    const packageChanged = filesDiffer(targetFiles, saved.files);
    if (!metaChanged && !packageChanged) {
      if (mountedRef.current) setSaveState('saved');
      return;
    }
    const readFailure = packageFailureRef.current;
    const packageReadBlocked =
      readFailure !== null && readFailure.kind !== 'missing';
    const rootFile = targetFiles.find((file) => file.path === SKILL_MD);
    const inspection = inspectSkillMd(rootFile?.content);
    const packageValid = inspection.error === null;
    const packageSaveAllowed = packageChanged && packageValid && !packageReadBlocked;
    const validationBlocked = packageChanged && !packageValid;
    if (mountedRef.current) {
      setSaveState('saving');
      setSaveError(null);
    }
    savingRef.current = true;
    let latest = summary;
    let failed = false;
    let wroteBackend = false;
    let packageSaved = false;
    try {
      if (metaChanged) {
        try {
          latest = await chatApi.updateResource(latest.resourceId, latest.revision, {
            name: targetName,
            description: targetDescription
          });
        } catch (error) {
          if (!isRevisionConflict(error)) throw error;
          const fresh = await chatApi.getResource(summary.resourceId);
          if (fresh.archived) throw error;
          latest = await chatApi.updateResource(fresh.resourceId, fresh.revision, {
            name: targetName,
            description: targetDescription
          });
        }
        wroteBackend = true;
        savedRef.current = {
          ...savedRef.current,
          name: targetName,
          description: targetDescription
        };
        skillRef.current = latest;
        if (mountedRef.current) setSkill(latest);
        propsRef.current.onObjectTitle(latest.name || '未命名技能');
      }
      if (packageSaveAllowed) {
        const payload = { format: 'workbench-skill-v1' as const, files: packageFiles(targetFiles) };
        const owner = roleIdOf(latest);
        try {
          latest = await chatApi.saveSkillPackage(latest.resourceId, latest.revision, {
            ...(owner === undefined ? {} : { roleId: owner }),
            package: payload
          });
        } catch (error) {
          if (!isRevisionConflict(error)) throw error;
          const fresh = await chatApi.getResource(latest.resourceId);
          if (fresh.archived) throw error;
          latest = await chatApi.saveSkillPackage(fresh.resourceId, fresh.revision, {
            ...(owner === undefined ? {} : { roleId: owner }),
            package: payload
          });
        }
        wroteBackend = true;
        packageSaved = true;
        savedRef.current = { ...savedRef.current, files: targetFiles };
        skillRef.current = latest;
        if (mountedRef.current) setSkill(latest);
      }
      let syncWarning: string | null = null;
      if (latest.revision > summary.revision) {
        try {
          await syncMountedRolesToRevision(
            latest.resourceId,
            latest.revision,
            propsRef.current.roles
          );
        } catch {
          syncWarning =
            '技能已保存；部分智能体的挂载版本未能自动升级，下次保存会重试同步。';
        }
      }
      if (packageSaved) packageFailureRef.current = null;
      if (mountedRef.current) {
        if (packageSaved) {
          setPackageFailure(null);
        }
        if (packageReadBlocked && packageChanged) {
          setSaveError(
            readFailure?.message ?? '文件包暂不可用，修改已保留为草稿。'
          );
          setSaveState('error');
        } else if (validationBlocked) {
          setSaveError(inspection.error);
          setSaveState('error');
        } else {
          setSaveError(null);
          setSaveState('saved');
        }
        setNotice(syncWarning);
        setImportError(null);
      }
      if (wroteBackend) propsRef.current.onChanged();
      if (!packageReadBlocked) {
        if (filesDiffer(filesRef.current, savedRef.current.files)) {
          const pendingDraft = readDraft<SkillPackageDraft>(key);
          writeDraft(key, {
            files: filesRef.current,
            activePath: pendingDraft?.activePath ?? activePath,
            baseRevision: skillRef.current?.revision ?? latest.revision,
            dirty: true
          } satisfies SkillPackageDraft);
        } else {
          clearDraft(key);
        }
      }
    } catch (error) {
      failed = true;
      if (mountedRef.current) {
        const message = error instanceof Error ? error.message : String(error);
        setSaveState('error');
        setSaveError(message);
      }
      if (!packageReadBlocked && filesDiffer(filesRef.current, savedRef.current.files)) {
        writeCurrentDraft(filesRef.current);
      }
      if (wroteBackend) propsRef.current.onChanged();
    } finally {
      savingRef.current = false;
      if (!failed && currentDirty() && !validationBlocked && !packageReadBlocked) {
        queuedRef.current = true;
      }
      if (queuedRef.current) {
        queuedRef.current = false;
        window.setTimeout(() => {
          void persist();
        }, 0);
      }
    }
  }, [currentDirty, key, writeCurrentDraft]);

  const persistRef = useRef(persist);
  persistRef.current = persist;

  const flushPendingSave = useCallback(() => {
    if (timerRef.current === null) return;
    clearTimer();
    void persistRef.current();
  }, [clearTimer]);

  const scheduleSave = useCallback(() => {
    clearTimer();
    setSaveState('saving');
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      void persistRef.current();
    }, AUTOSAVE_DELAY_MS);
  }, [clearTimer]);

  const load = useCallback(async () => {
    const requestId = ++requestRef.current;
    setLoading(true);
    setLoadError(null);
    setPackageFailure(null);
    setSaveError(null);
    setImportError(null);
    setNotice(null);
    setAddingFile(false);
    try {
      const summary = await chatApi.getResource(skillId);
      if (requestId !== requestRef.current) return;
      if (summary.kind !== 'skill') {
        setSkill(null);
        setLoadError('这个对象不是技能；不会在技能库猜测它的文件包。');
        return;
      }
      let loaded: DraftPackageFile[] = [];
      let failure: PackageFailure | null = null;
      if (summary.package !== undefined && !summary.missing.includes('body')) {
        try {
          const pkg = await chatApi.getSkillPackage(
            skillId,
            summary.revision,
            roleIdOf(summary)
          );
          if (requestId !== requestRef.current) return;
          loaded = sortFiles(
            pkg.files.map((file) => fileFromPackage(file, pkg.manifest))
          );
        } catch (error) {
          if (requestId !== requestRef.current) return;
          failure = classifyPackageFailure(error);
        }
      } else {
        failure = { kind: 'missing', message: '这个技能还没有已保存的文件包。' };
      }
      const readBlocked = failure !== null && failure.kind !== 'missing';
      const draft = readBlocked ? undefined : readDraft<SkillPackageDraft>(key);
      const usableDraft =
        draft !== undefined &&
        draft.baseRevision >= summary.revision &&
        filesDiffer(draft.files, loaded);
      if (!readBlocked && draft !== undefined && !usableDraft) clearDraft(key);
      const nextFiles = usableDraft ? sortFiles(draft.files) : loaded;
      const nextActive =
        usableDraft &&
        draft.activePath !== '' &&
        nextFiles.some((file) => file.path === draft.activePath)
          ? draft.activePath
          : firstPath(nextFiles);
      skillRef.current = summary;
      setSkill(summary);
      setName(summary.name);
      setDescription(summary.description);
      setFiles(nextFiles);
      setActivePath(nextActive);
      setPackageFailure(failure);
      savedRef.current = {
        name: summary.name.trim(),
        description: summary.description.trim(),
        files: loaded
      };
      propsRef.current.onObjectTitle(summary.name || '未命名技能');
      if (usableDraft) {
        setSaveState('saving');
        scheduleSave();
      } else {
        setSaveState('saved');
      }
    } catch (error) {
      if (requestId !== requestRef.current) return;
      if (error instanceof ApiError && error.reasonCode === 'resource_not_found') {
        setSkill(null);
        setLoadError('找不到这个技能；它可能已被删除，或链接不属于当前工作台。');
      } else {
        setLoadError(error instanceof Error ? error.message : String(error));
      }
    } finally {
      if (requestId === requestRef.current) setLoading(false);
    }
  }, [key, scheduleSave, skillId]);

  useEffect(() => {
    mountedRef.current = true;
    void load();
    return () => {
      mountedRef.current = false;
      requestRef.current += 1;
      if (timerRef.current !== null) {
        clearTimer();
        void persistRef.current();
      }
    };
  }, [clearTimer, load]);

  useEffect(() => {
    const sync = () => setView(readView());
    window.addEventListener('popstate', sync);
    window.addEventListener('workbench:navigate', sync);
    return () => {
      window.removeEventListener('popstate', sync);
      window.removeEventListener('workbench:navigate', sync);
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        event.key.toLocaleLowerCase() === 's'
      ) {
        event.preventDefault();
        clearTimer();
        void persistRef.current();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [clearTimer]);

  const selectView = (next: SkillView) => {
    setView(next);
    const url = new URL(window.location.href);
    if (next === 'overview') url.searchParams.delete('view');
    else url.searchParams.set('view', 'files');
    window.history.pushState({}, '', `${url.pathname}${url.search}${url.hash}`);
  };

  const handleBack = () => {
    flushPendingSave();
    onBack();
  };

  const updateName = (value: string) => {
    setName(value);
    scheduleSave();
  };

  const updateDescription = (value: string) => {
    setDescription(value);
    scheduleSave();
  };

  const updateFileContent = (path: string, content: string) => {
    const next = files.map((file) =>
      file.path === path
        ? { ...file, content, size: new TextEncoder().encode(content).length }
        : file
    );
    setFiles(next);
    writeCurrentDraft(next, path);
    setNotice(null);
    scheduleSave();
  };

  const updateSkillMd = (content: string) => {
    const exists = files.some((file) => file.path === SKILL_MD);
    if (exists) {
      updateFileContent(SKILL_MD, content);
      return;
    }
    const next = sortFiles([
      ...files,
      {
        path: SKILL_MD,
        encoding: 'utf8',
        content,
        size: new TextEncoder().encode(content).length,
        editable: true
      }
    ]);
    setFiles(next);
    setActivePath(SKILL_MD);
    writeCurrentDraft(next, SKILL_MD);
    scheduleSave();
  };

  const addFile = () => {
    const path = newFilePath.trim();
    const error = validateNewFilePath(
      path,
      files.map((file) => file.path)
    );
    if (error !== '') {
      setNewFileError(error);
      return;
    }
    const next = sortFiles([
      ...files,
      {
        path,
        encoding: 'utf8',
        content: '',
        size: 0,
        editable: true
      }
    ]);
    setFiles(next);
    setActivePath(path);
    setFileMode('raw');
    setAddingFile(false);
    setNewFilePath('');
    setNewFileError('');
    writeCurrentDraft(next, path);
    scheduleSave();
  };

  const deleteFile = (path: string) => {
    if (path === SKILL_MD) return;
    const next = files.filter((file) => file.path !== path);
    const nextActive = activePath === path ? firstPath(next) : activePath;
    setFiles(next);
    setActivePath(nextActive);
    writeCurrentDraft(next, nextActive);
    scheduleSave();
  };

  const importPackage = async (selected: FileList | null) => {
    if (selected === null) return;
    setImportError(null);
    try {
      const next = await readDirectorySelection(selected);
      if (next.length === 0) {
        setImportError('目录中没有可导入的文件。');
        return;
      }
      const sorted = sortFiles(next);
      setFiles(sorted);
      setActivePath(firstPath(sorted));
      setPackageFailure(null);
      writeCurrentDraft(sorted, firstPath(sorted));
      scheduleSave();
    } catch (error) {
      setImportError(error instanceof Error ? error.message : String(error));
    }
  };

  const syncFromHost = async () => {
    if (skill === null || hostSyncing) return;
    if (currentDirty() && !window.confirm('从本机同步会覆盖当前未保存的修改，继续？')) return;
    setHostSyncing(true);
    setSaveError(null);
    setImportError(null);
    setNotice(null);
    try {
      const rows = await chatApi.listHostDiscoveredSkills();
      const row =
        rows.find((item) => item.existingResourceId === skill.resourceId) ??
        rows.find(
          (item) =>
            item.skillSlug === skill.configuration.skillSlug ||
            item.name === skill.name
        );
      if (row === undefined) {
        if (mountedRef.current) setNotice('本机没有找到对应的技能目录。');
        return;
      }
      if (row.status === 'already_up_to_date') {
        if (mountedRef.current) setNotice('已是最新内容。');
        return;
      }
      const result = await chatApi.importHostSkills({ keys: [row.key] });
      const imported = result.imported.find(
        (resource) => resource.resourceId === skill.resourceId
      );
      if (imported === undefined) {
        if (mountedRef.current) setNotice('本机内容没有产生可应用的变化。');
        return;
      }
      let loaded = filesRef.current;
      if (imported.package !== undefined && !imported.missing.includes('body')) {
        const pkg = await chatApi.getSkillPackage(
          imported.resourceId,
          imported.revision,
          roleIdOf(imported)
        );
        loaded = sortFiles(
          pkg.files.map((file) => fileFromPackage(file, pkg.manifest))
        );
      }
      clearTimer();
      if (!mountedRef.current) return;
      skillRef.current = imported;
      nameRef.current = imported.name;
      descriptionRef.current = imported.description;
      setSkill(imported);
      setName(imported.name);
      setDescription(imported.description);
      propsRef.current.onObjectTitle(imported.name || '未命名技能');
      setFiles(loaded);
      setActivePath(firstPath(loaded));
      savedRef.current = {
        name: imported.name.trim(),
        description: imported.description.trim(),
        files: loaded
      };
      clearDraft(key);
      setPackageFailure(null);
      setSaveError(null);
      setSaveState('saved');
      setNotice('已从本机同步最新内容。');
      propsRef.current.onChanged();
    } catch (error) {
      if (mountedRef.current) {
        setImportError(error instanceof Error ? error.message : String(error));
      }
    } finally {
      if (mountedRef.current) setHostSyncing(false);
    }
  };

  const archive = async () => {
    if (skill === null || archiveBusy) return;
    const mounted = rolesMountedOnResources([skill.resourceId], propsRef.current.roles);
    const mountedNote =
      mounted.length > 0
        ? `该技能当前正被 ${mounted.length} 个智能体（${mountedRolesPhrase(mounted)}）挂载，归档后将自动从这些智能体解除挂载。`
        : '';
    if (
      !window.confirm(
        `归档「${skill.name || '未命名技能'}」？${mountedNote}历史修订和文件包会保留。`
      )
    ) {
      return;
    }
    setArchiveBusy(true);
    setSaveError(null);
    try {
      const next = await chatApi.archiveResource(skill.resourceId, skill.revision);
      let unmountWarning: string | null = null;
      if (mounted.length > 0) {
        try {
          await unmountResourcesFromRoles([skill.resourceId], propsRef.current.roles);
        } catch (unmountError) {
          unmountWarning =
            unmountError instanceof Error ? unmountError.message : String(unmountError);
        }
      }
      setSkill(next);
      skillRef.current = next;
      propsRef.current.onObjectTitle(next.name || '未命名技能');
      clearTimer();
      propsRef.current.onChanged();
      setNotice(
        unmountWarning === null
          ? '已归档；文件仍可查看，编辑与自动保存已停用。'
          : `已归档；但自动解除智能体挂载失败：${unmountWarning}`
      );
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : String(error));
    } finally {
      setArchiveBusy(false);
    }
  };

  const frontmatter = useMemo(
    () =>
      inspectSkillMd(files.find((file) => file.path === SKILL_MD)?.content),
    [files]
  );
  const activeFile = files.find((file) => file.path === activePath);
  const packageManifest = skill !== null && isSkillManifest(skill.package) ? skill.package : undefined;
  const isPackageBlocked = packageFailure !== null && packageFailure.kind !== 'missing';
  const importedFromHost = skill?.configuration.importedFromHost === true;
  const tabFileCount = files.length > 0 ? files.length : packageManifest?.files.length ?? 0;

  if (loading) {
    return (
      <section className="config-page">
        <LoadingState label="正在读取技能与文件包…" />
      </section>
    );
  }

  if (loadError !== null || skill === null) {
    return (
      <section className="config-page">
        <button type="button" className="config-back" onClick={onBack}>
          <ArrowLeft size={14} aria-hidden="true" />
          返回技能库
        </button>
        <ErrorNotice
          message={loadError ?? '找不到这个技能。'}
          onRetry={() => void load()}
          retryLabel="重新读取"
        />
      </section>
    );
  }

  return (
    <section className="config-page skill-detail" aria-labelledby="skill-title">
      <header className="skill-detail__topbar">
        <div className="config-breadcrumb skill-detail__breadcrumb">
          <button type="button" className="config-link" onClick={handleBack}>
            <ArrowLeft size={13} aria-hidden="true" />
            技能库
          </button>
          <span aria-hidden="true">/</span>
          <h1 id="skill-title" title={skill.name || '未命名技能'}>
            {skill.name || '未命名技能'}
          </h1>
        </div>
        <div className="skill-detail__actions">
          {saveState === 'error' ? (
            <button
              type="button"
              className="skill-save-state skill-save-state--error"
              onClick={() => void persistRef.current()}
            >
              保存失败 · 重试
            </button>
          ) : (
            <span className="skill-save-state" role="status">
              {saveState === 'saving' ? '正在保存…' : '✓ 已保存'}
            </span>
          )}
          <UsedByAgentsPill
            resource={skill}
            roles={roles}
            {...(skill.archived ? {} : { onAssign: () => setAssignOpen(true) })}
          />
          {importedFromHost && !skill.archived ? (
            <button
              type="button"
              className="quiet-button"
              onClick={() => void syncFromHost()}
              disabled={hostSyncing || saveState === 'saving'}
            >
              <RefreshCw size={14} aria-hidden="true" />
              {hostSyncing ? '正在同步…' : '从本机同步'}
            </button>
          ) : null}
          {!skill.archived ? (
            <button
              type="button"
              className="quiet-button"
              onClick={() => void archive()}
              disabled={archiveBusy || saveState === 'saving'}
            >
              <Archive size={14} aria-hidden="true" />
              {archiveBusy ? '正在归档…' : '归档'}
            </button>
          ) : null}
        </div>
      </header>

      <nav className="config-subtabs skill-detail__tabs" role="tablist" aria-label="技能视图">
        <button
          type="button"
          role="tab"
          aria-selected={view === 'overview'}
          onClick={() => selectView('overview')}
        >
          概览与指令
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={view === 'files'}
          onClick={() => selectView('files')}
        >
          文件包 <span className="config-subtab-count">{tabFileCount}</span>
        </button>
      </nav>

      {saveError !== null ? (
        <p className="skill-save-error" role="alert">
          {saveError}
        </p>
      ) : null}
      {notice !== null ? (
        <p className="config-success" role="status">
          {notice}
        </p>
      ) : null}
      {importError !== null ? <ErrorNotice message={importError} /> : null}

      {view === 'overview' ? (
        <div className="skill-overview">
        <div className="skill-overview__fields">
          <label className="field">
            <span>技能名称</span>
            <input
              value={name}
              maxLength={200}
              aria-label="技能名称"
              onChange={(event) => updateName(event.target.value)}
              onBlur={flushPendingSave}
              readOnly={skill.archived}
            />
          </label>
          <label className="field">
            <span>技能简介</span>
            <textarea
              value={description}
              rows={2}
              maxLength={4000}
              aria-label="技能简介"
              onChange={(event) => updateDescription(event.target.value)}
              onBlur={flushPendingSave}
              readOnly={skill.archived}
            />
          </label>
        </div>

        <section className="settings-card skill-instructions">
          <header className="settings-card__header">
            <div>
              <h2>SKILL.md 指令正文</h2>
              <p>预览会隐藏顶部 YAML frontmatter；源码编辑实时校验格式，问题只提示、不丢输入。</p>
            </div>
            <div className="segmented" role="group" aria-label="SKILL.md 显示模式">
              <button
                type="button"
                aria-pressed={fileMode === 'preview'}
                disabled={isPackageBlocked}
                onClick={() => setFileMode('preview')}
              >
                预览
              </button>
              <button
                type="button"
                aria-pressed={fileMode === 'raw'}
                disabled={isPackageBlocked}
                onClick={() => setFileMode('raw')}
              >
                源码编辑
              </button>
            </div>
          </header>
          <div className="settings-card__body skill-instructions__body">
            {isPackageBlocked ? (
              <ErrorNotice
                message={packageFailure?.message ?? '文件包暂时无法读取。'}
                onRetry={() => void load()}
                retryLabel="重新读取"
              />
            ) : (
              <>
                {frontmatter.error === null ? (
                  <div className="skill-frontmatter-meta">
                    <span>
                      名称 <code>{frontmatter.name}</code>
                    </span>
                    {frontmatter.allowedTools.length > 0 ? (
                      <span>
                        工具 <code>{frontmatter.allowedTools.join(' · ')}</code>
                      </span>
                    ) : null}
                  </div>
                ) : null}
                {fileMode === 'preview' ? (
                  <div className="skill-markdown-preview" aria-label="SKILL.md 预览">
                    {frontmatter.body.trim() === '' ? (
                      <p className="config-muted-block">
                        还没有指令正文。切换到「源码编辑」或到「文件包」页签添加 SKILL.md。
                      </p>
                    ) : (
                      <ChatMarkdown source={frontmatter.body} />
                    )}
                  </div>
                ) : (
                  <label className="skill-markdown-editor">
                    <span className="sr-only">SKILL.md 内容</span>
                    <textarea
                      value={files.find((file) => file.path === SKILL_MD)?.content ?? ''}
                      spellCheck={false}
                      aria-label="SKILL.md 内容"
                      readOnly={skill.archived}
                      onChange={(event) => updateSkillMd(event.target.value)}
                    />
                  </label>
                )}
                {frontmatter.error !== null ? (
                  <p className="skill-validation-hint" role="status">
                    {frontmatter.error}
                  </p>
                ) : null}
              </>
            )}
          </div>
        </section>
        </div>
      ) : (
        <div className="skill-files">
        {isPackageBlocked ? (
          <ErrorNotice
            message={packageFailure?.message ?? '文件包暂时无法读取。'}
            onRetry={() => void load()}
            retryLabel="重新读取"
          />
        ) : (
          <>
            <div className="skills-file-layout">
              <aside className="skills-file-sidebar" aria-label="文件包文件">
                <div className="skills-file-toolbar">
                  <span>文件包 ({files.length})</span>
                  <button
                    type="button"
                    className="icon-button"
                    title="上传目录"
                    aria-label="上传目录"
                    onClick={() => importInput.current?.click()}
                    disabled={skill.archived}
                  >
                    <Upload size={14} aria-hidden="true" />
                  </button>
                </div>
                <SkillFileTree files={files} activePath={activePath} onSelect={setActivePath} />
                <div className="skill-add-file">
                  {addingFile ? (
                    <div className="skill-add-file__form">
                      <input
                        autoFocus
                        value={newFilePath}
                        placeholder="references/guide.md"
                        aria-label="新文件路径"
                        disabled={skill.archived}
                        onChange={(event) => {
                          const value = event.target.value;
                          setNewFilePath(value);
                          setNewFileError(
                            value.trim() === ''
                              ? ''
                              : validateNewFilePath(
                                  value,
                                  files.map((file) => file.path)
                                )
                          );
                        }}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter') {
                            event.preventDefault();
                            addFile();
                          }
                          if (event.key === 'Escape') {
                            setAddingFile(false);
                            setNewFilePath('');
                            setNewFileError('');
                          }
                        }}
                      />
                      {newFileError !== '' ? (
                        <p className="form-error" role="alert">
                          {newFileError}
                        </p>
                      ) : null}
                      <div className="skill-add-file__actions">
                        <button type="button" className="quiet-button" onClick={addFile}>
                          添加
                        </button>
                        <button
                          type="button"
                          className="quiet-button"
                          onClick={() => {
                            setAddingFile(false);
                            setNewFilePath('');
                            setNewFileError('');
                          }}
                        >
                          取消
                        </button>
                      </div>
                    </div>
                  ) : (
                    <button
                      type="button"
                      className="quiet-button skill-add-file__trigger"
                      onClick={() => {
                        setAddingFile(true);
                        setNewFileError('');
                      }}
                      disabled={skill.archived}
                    >
                      <Plus size={13} aria-hidden="true" />
                      新建文件
                    </button>
                  )}
                </div>
              </aside>
              <div className="skills-file-main">
                <div className="skills-file-toolbar">
                  <span className="config-mono" title={activeFile?.path}>
                    {activeFile?.path ?? '未选择文件'}
                  </span>
                  <div className="skill-file-toolbar__actions">
                    {activeFile !== undefined && isMarkdownPath(activeFile.path) ? (
                      <div className="segmented" role="group" aria-label="文件显示模式">
                        <button
                          type="button"
                          aria-pressed={fileMode === 'preview'}
                          onClick={() => setFileMode('preview')}
                        >
                          预览
                        </button>
                        <button
                          type="button"
                          aria-pressed={fileMode === 'raw'}
                          onClick={() => setFileMode('raw')}
                        >
                          源码编辑
                        </button>
                      </div>
                    ) : null}
                    {activeFile !== undefined && activeFile.path !== SKILL_MD ? (
                      <button
                        type="button"
                        className="icon-button"
                        aria-label={`删除文件 ${activeFile.path}`}
                        title="删除文件"
                        onClick={() => deleteFile(activeFile.path)}
                        disabled={skill.archived}
                      >
                        <Trash2 size={14} aria-hidden="true" />
                      </button>
                    ) : null}
                    <span className="config-subline">
                      {activeFile === undefined
                        ? ''
                        : activeFile.editable
                          ? `UTF-8 · ${formatBytes(activeFile.size)}`
                          : `二进制 · ${
                              packageManifest?.files.find(
                                (file) => file.path === activeFile.path
                              )?.mediaType ?? '未知类型'
                            } · ${formatBytes(activeFile.size)}`}
                    </span>
                  </div>
                </div>
                {activeFile === undefined ? (
                  <div className="skills-package-empty">
                    <div className="config-empty" role="status">
                      <FileText size={22} strokeWidth={1.4} aria-hidden="true" />
                      <strong>这个技能还没有文件</strong>
                      <p>从本机目录上传完整文件包，或用左下角「新建文件」创建 SKILL.md。</p>
                      {!skill.archived ? (
                        <button
                          type="button"
                          className="primary-button"
                          onClick={() => importInput.current?.click()}
                        >
                          <Upload size={14} aria-hidden="true" />
                          上传目录
                        </button>
                      ) : null}
                    </div>
                  </div>
                ) : !activeFile.editable ? (
                  <div className="skills-binary-note">
                    二进制文件，保存时按原字节保留，不能在此编辑。
                  </div>
                ) : isMarkdownPath(activeFile.path) && fileMode === 'preview' ? (
                  <div className="skill-markdown-preview" aria-label={`${activeFile.path} 预览`}>
                    <ChatMarkdown source={activeFile.content} />
                  </div>
                ) : (
                  <label className="skills-file-editor-field">
                    <span className="sr-only">{activeFile.path} 内容</span>
                    <textarea
                      className="skills-file-editor"
                      value={activeFile.content}
                      onChange={(event) =>
                        updateFileContent(activeFile.path, event.target.value)
                      }
                      spellCheck={false}
                      readOnly={skill.archived}
                      aria-label={`${activeFile.path} 内容`}
                    />
                  </label>
                )}
              </div>
            </div>
            <p className="config-footnote">
              修改会在停顿约 {AUTOSAVE_DELAY_MS / 1000} 秒后自动保存；⌘S / Ctrl+S 立即保存。
              保存成功后会同步已挂载的智能体。
            </p>
          </>
        )}
      </div>
      )}

      <input
        ref={importInput}
        type="file"
        multiple
        {...({ webkitdirectory: '', directory: '' } as unknown as {
          readonly webkitdirectory: string;
          readonly directory: string;
        })}
        aria-label="导入技能目录"
        hidden
        onChange={(event) => {
          void importPackage(event.target.files);
          event.target.value = '';
        }}
      />

      {assignOpen ? (
        <AssignResourceToAgentsDialog
          resource={skill}
          roles={roles}
          onClose={() => setAssignOpen(false)}
          onAssigned={() => {
            propsRef.current.onChanged();
          }}
        />
      ) : null}
    </section>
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
              {open ? (
                <ChevronDown size={13} aria-hidden="true" />
              ) : (
                <ChevronRight size={13} aria-hidden="true" />
              )}
              {open ? (
                <FolderOpen size={14} aria-hidden="true" />
              ) : (
                <Folder size={14} aria-hidden="true" />
              )}
              <span>{node.name}</span>
            </button>
            {open ? <div role="group">{renderNodes(node.children, depth + 1)}</div> : null}
          </div>
        );
      }
      const selected = node.path === activePath;
      return (
        <div
          key={`file:${node.path}:${node.fileIndex}`}
          role="treeitem"
          aria-selected={selected}
          aria-label={node.name}
        >
          <button
            type="button"
            className={`skills-tree-row${selected ? ' is-active' : ''}`}
            style={{ paddingLeft: `${8 + depth * 14 + 16}px` }}
            onClick={() => onSelect(node.path)}
            title={node.path}
          >
            {node.file.editable ? (
              <FileText size={13} aria-hidden="true" />
            ) : (
              <FileIcon size={13} aria-hidden="true" />
            )}
            <span>{node.name}</span>
            {node.path === SKILL_MD ? <small>主文件</small> : null}
          </button>
        </div>
      );
    });

  if (files.length === 0) {
    return (
      <p className="config-muted-block skills-tree-empty">
        还没有文件。上传目录或新建 SKILL.md。
      </p>
    );
  }
  return (
    <div className="skills-tree" role="tree" aria-label="技能包文件树">
      {renderNodes(tree, 0)}
    </div>
  );
}
