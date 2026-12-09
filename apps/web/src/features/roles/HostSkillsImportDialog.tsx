import { useEffect, useMemo, useRef, useState } from 'react';
import { FolderOpen, RefreshCw, Search } from 'lucide-react';

import type {
  DiscoveredHostSkill,
  ImportHostSkillsResult
} from '../chat/types.js';
import { chatApi } from '../../shared/api/client.js';
import { ErrorNotice, StatusBadge } from '../config/layout.js';
import { Dialog } from '../../shared/ui/Dialog.js';
import { formatSkillSourceLabel } from '../skills/packageFiles.js';

const BATCH_SIZE = 40;

type StatusFilter = 'all' | 'new' | 'update_available' | 'already_up_to_date';

function skipReasonLabel(reason: string | undefined): string {
  switch (reason) {
    case 'skill_package_invalid':
      return 'SKILL.md 格式或字段不兼容';
    case 'skill_package_too_large':
      return '技能包体积超过 8 MB 或单文件超过 2 MB 上限';
    case 'skill_directory_unreadable':
      return '技能目录无法读取';
    case 'missing_skill_md':
      return '缺少 SKILL.md 入口文件';
    case 'symlink_inside_skill_not_allowed':
      return '技能目录内含软链接';
    case 'skill_too_large':
    case 'package_too_large':
      return '技能包超过大小限制';
    case 'no_files':
    case 'empty_skill':
      return '技能包没有可导入文件';
    case undefined:
      return '未知原因';
    default:
      return reason.replace(/_/g, ' ');
  }
}

function statusBadge(skill: DiscoveredHostSkill) {
  if (!skill.importable) {
    return <StatusBadge tone="neutral">不可导入</StatusBadge>;
  }
  if (skill.status === 'update_available') {
    return <StatusBadge tone="attention">可更新</StatusBadge>;
  }
  if (skill.status === 'already_up_to_date') {
    return <StatusBadge tone="complete">已导入</StatusBadge>;
  }
  return <StatusBadge tone="complete">新发现</StatusBadge>;
}

function Highlight({
  text,
  query
}: {
  readonly text: string;
  readonly query: string;
}) {
  if (query === '') return <>{text}</>;
  const lower = text.toLocaleLowerCase();
  const needle = query.toLocaleLowerCase();
  const parts: Array<{ readonly value: string; readonly match: boolean }> = [];
  let cursor = 0;
  for (;;) {
    const index = lower.indexOf(needle, cursor);
    if (index < 0) break;
    if (index > cursor) parts.push({ value: text.slice(cursor, index), match: false });
    parts.push({ value: text.slice(index, index + query.length), match: true });
    cursor = index + query.length;
  }
  if (cursor < text.length) parts.push({ value: text.slice(cursor), match: false });
  return (
    <>
      {parts.map((part, index) =>
        part.match ? <mark key={index}>{part.value}</mark> : <span key={index}>{part.value}</span>
      )}
    </>
  );
}

function emptyCounts(): { created: number; updated: number; upToDate: number } {
  return { created: 0, updated: 0, upToDate: 0 };
}

interface HostSkillsImportDialogProps {
  readonly roleId?: string;
  readonly onClose: () => void;
  readonly onImported: (result: ImportHostSkillsResult) => void;
}

export function HostSkillsImportDialog({
  roleId,
  onClose,
  onImported
}: HostSkillsImportDialogProps) {
  const [skills, setSkills] = useState<readonly DiscoveredHostSkill[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [sourceFilter, setSourceFilter] = useState('all');
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [directoryBusy, setDirectoryBusy] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const load = async () => {
    setLoading(true);
    setError(null);
    setImportError(null);
    setProgress(null);
    setStatusFilter('all');
    setSourceFilter('all');
    try {
      const rows = await chatApi.listHostDiscoveredSkills();
      if (!mounted.current) return;
      setSkills(rows);
      // Never pre-select a large scan; every entry point starts at 0.
      setSelected(new Set());
    } catch (loadError) {
      if (mounted.current) {
        setError(loadError instanceof Error ? loadError.message : String(loadError));
      }
    } finally {
      if (mounted.current) setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const query = search.trim();
  const lowerQuery = query.toLocaleLowerCase();
  const sources = useMemo(
    () =>
      [...new Set(skills.flatMap((skill) => skill.sources.map(formatSkillSourceLabel)))].sort(
        (left, right) => left.localeCompare(right)
      ),
    [skills]
  );

  const visible = useMemo(
    () =>
      skills.filter((skill) => {
        if (statusFilter !== 'all' && skill.status !== statusFilter) return false;
        if (
          sourceFilter !== 'all' &&
          !skill.sources.some((source) => formatSkillSourceLabel(source) === sourceFilter)
        ) {
          return false;
        }
        if (lowerQuery === '') return true;
        return [
          skill.name,
          skill.skillSlug,
          skill.description,
          ...skill.sources,
          ...skill.sources.map(formatSkillSourceLabel)
        ]
          .join(' ')
          .toLocaleLowerCase()
          .includes(lowerQuery);
      }),
    [lowerQuery, skills, sourceFilter, statusFilter]
  );
  const selectableVisible = visible.filter((skill) =>
    statusFilter === 'already_up_to_date'
      ? skill.importable
      : skill.importable && skill.status !== 'already_up_to_date'
  );
  const allSelected =
    selectableVisible.length > 0 &&
    selectableVisible.every((skill) => selected.has(skill.key));

  const toggle = (key: string) => {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const importDirectory = async () => {
    if (directoryBusy || busy) return;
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
        ...(roleId === undefined ? {} : { roleId })
      });
      if (!mounted.current) return;
      onImported(result);
    } catch (directoryError) {
      if (mounted.current) {
        setImportError(
          `导入技能目录失败：${
            directoryError instanceof Error ? directoryError.message : String(directoryError)
          }`
        );
      }
    } finally {
      if (mounted.current) setDirectoryBusy(false);
    }
  };

  const submit = async () => {
    if (busy || selected.size === 0) return;
    setBusy(true);
    setImportError(null);
    const keys = [...selected];
    const counts: { created: number; updated: number; upToDate: number } = emptyCounts();
    let sawCounts = false;
    const imported: ImportHostSkillsResult['imported'][number][] = [];
    let updatedRole: ImportHostSkillsResult['role'];
    let done = 0;
    try {
      while (done < keys.length) {
        const batch = keys.slice(done, done + BATCH_SIZE);
        setProgress({ done, total: keys.length });
        const result = await chatApi.importHostSkills({
          keys: batch,
          ...(roleId === undefined ? {} : { roleId })
        });
        if (!mounted.current) return;
        imported.push(...result.imported);
        if (result.counts !== undefined) {
          sawCounts = true;
          counts.created += result.counts.created;
          counts.updated += result.counts.updated;
          counts.upToDate += result.counts.upToDate;
        }
        if (result.role !== undefined) updatedRole = result.role;
        done += batch.length;
        setProgress({ done, total: keys.length });
      }
      onImported({
        imported,
        ...(sawCounts ? { counts } : {}),
        ...(updatedRole === undefined ? {} : { role: updatedRole })
      });
    } catch (submitError) {
      if (mounted.current) {
        setProgress(null);
        setImportError(
          `已处理 ${done} / ${keys.length} 个技能后中断：${
            submitError instanceof Error ? submitError.message : String(submitError)
          }`
        );
      }
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const progressPercent =
    progress === null || progress.total === 0
      ? 0
      : Math.round((progress.done / progress.total) * 100);

  return (
    <Dialog
      title="从本机导入技能"
      description={
        roleId === undefined
          ? '扫描本机已有技能目录，默认不勾选；确认后一次导入或更新选中的技能。'
          : '勾选要导入并直接挂载给当前智能体的技能。默认不勾选，避免一次挂载过多技能。'
      }
      onClose={busy || directoryBusy ? () => undefined : onClose}
      busy={busy || directoryBusy}
      className="host-skills-dialog"
      footer={
        <>
          <span className="config-subline" role="status">
            已选 {selected.size} 个
          </span>
          <button
            type="button"
            className="quiet-button"
            onClick={onClose}
            disabled={busy || directoryBusy}
          >
            取消
          </button>
          <button
            type="button"
            className="primary-button"
            disabled={busy || directoryBusy || selected.size === 0}
            onClick={() => void submit()}
          >
            {busy && progress !== null
              ? `正在导入 ${progress.done} / ${progress.total}…`
              : busy
                ? '正在导入…'
                : '导入所选技能'}
          </button>
        </>
      }
    >
      <div className="host-skills-toolbar">
        <label className="config-search">
          <Search size={14} aria-hidden="true" />
          <input
            type="search"
            aria-label="搜索本机技能"
            placeholder="搜索技能名称、说明或来源…"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </label>
        <button
          type="button"
          className="quiet-button"
          onClick={() => void importDirectory()}
          disabled={loading || busy || directoryBusy}
        >
          <FolderOpen size={13} aria-hidden="true" />
          {directoryBusy ? '正在导入…' : '从本地文件夹导入…'}
        </button>
        <button
          type="button"
          className="quiet-button"
          onClick={() => void load()}
          disabled={loading || busy}
        >
          <RefreshCw size={13} aria-hidden="true" />
          重新扫描
        </button>
        {selected.size > 0 ? (
          <button
            type="button"
            className="quiet-button"
            onClick={() => setSelected(new Set())}
            disabled={busy}
          >
            清空已选
          </button>
        ) : null}
        <label className="host-skills-selectall">
          <input
            type="checkbox"
            checked={allSelected}
            disabled={selectableVisible.length === 0 || busy}
            onChange={() => {
              setSelected((current) => {
                const next = new Set(current);
                for (const skill of selectableVisible) {
                  if (allSelected) next.delete(skill.key);
                  else next.add(skill.key);
                }
                return next;
              });
            }}
          />
          全选{statusFilter === 'already_up_to_date' ? '已导入' : '待导入'}
        </label>
      </div>

      <div className="host-skills-filters">
        <div className="host-skills-chips" role="group" aria-label="按状态筛选">
          {(
            [
              ['all', '全部'],
              ['new', '新发现'],
              ['update_available', '可更新'],
              ['already_up_to_date', '已导入']
            ] as const
          ).map(([value, label]) => (
            <button
              key={value}
              type="button"
              className="host-skills-chip"
              aria-pressed={statusFilter === value}
              onClick={() => setStatusFilter(value)}
            >
              {label}
            </button>
          ))}
        </div>
        {sources.length > 0 ? (
          <div className="host-skills-chips" role="group" aria-label="按来源筛选">
            <button
              type="button"
              className="host-skills-chip"
              aria-pressed={sourceFilter === 'all'}
              onClick={() => setSourceFilter('all')}
            >
              全部来源
            </button>
            {sources.map((source) => (
              <button
                key={source}
                type="button"
                className="host-skills-chip"
                aria-pressed={sourceFilter === source}
                onClick={() => setSourceFilter(source)}
              >
                {source}
              </button>
            ))}
          </div>
        ) : null}
      </div>

      {importError !== null ? (
        <ErrorNotice message={importError} />
      ) : null}

      {progress !== null ? (
        <div className="host-skills-progress" role="status">
          <span>
            正在导入 {progress.done} / {progress.total}…
          </span>
          <div
            className="host-skills-progress__track"
            role="progressbar"
            aria-label="导入进度"
            aria-valuemin={0}
            aria-valuemax={progress.total}
            aria-valuenow={progress.done}
          >
            <span
              className="host-skills-progress__bar"
              style={{ width: `${progressPercent}%` }}
            />
          </div>
        </div>
      ) : null}

      {loading ? (
        <p className="config-loading" role="status">
          正在扫描本机技能…
        </p>
      ) : error ? (
        <ErrorNotice message={error} onRetry={() => void load()} retryLabel="重新扫描" />
      ) : visible.length === 0 ? (
        <p className="config-muted-block" role="status">
          {skills.length === 0
            ? '没有在本机技能目录中发现可导入的技能。'
            : '没有技能匹配当前搜索与筛选条件。'}
        </p>
      ) : (
        <ul className="host-skills-list">
          {visible.map((skill) => {
            const checked = selected.has(skill.key);
            const labels = [...new Set(skill.sources.map(formatSkillSourceLabel))];
            return (
              <li key={skill.key} className={!skill.importable ? 'is-disabled' : undefined}>
                <label className="host-skills-row">
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={!skill.importable || busy}
                    onChange={() => toggle(skill.key)}
                  />
                  <span className="host-skills-row__body">
                    <span className="host-skills-row__title">
                      <strong>
                        <Highlight text={skill.name} query={query} />
                      </strong>
                      {statusBadge(skill)}
                    </span>
                    <span
                      className={`host-skills-row__desc${
                        query === '' ? ' is-clamped' : ''
                      }`}
                    >
                      {skill.description ? (
                        <Highlight text={skill.description} query={query} />
                      ) : (
                        '没有提供技能说明。'
                      )}
                    </span>
                    <span className="host-skills-row__meta">
                      <span>
                        <Highlight text={labels.join(' · ')} query={query} />
                      </span>
                      <span aria-hidden="true">·</span>
                      <span className="tabular-nums">{skill.fileCount} 个文件</span>
                      <span aria-hidden="true">·</span>
                      <span className="tabular-nums">
                        {Math.max(1, Math.round(skill.totalBytes / 1024))} KB
                      </span>
                    </span>
                    {!skill.importable ? (
                      <span className="host-skills-row__warn">
                        不可导入：{skipReasonLabel(skill.skipReason)}
                      </span>
                    ) : null}
                  </span>
                </label>
              </li>
            );
          })}
        </ul>
      )}
    </Dialog>
  );
}
