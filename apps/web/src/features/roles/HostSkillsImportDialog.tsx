import { useEffect, useMemo, useState } from 'react';
import { RefreshCw, Search } from 'lucide-react';

import type { DiscoveredHostSkill, ImportHostSkillsResult } from '../chat/types.js';
import { chatApi } from '../../shared/api/client.js';
import { ErrorNotice, StatusBadge } from '../config/layout.js';
import { Dialog } from '../../shared/ui/Dialog.js';

function sourceLabel(source: string): string {
  if (source.includes('/.agents/') || source.endsWith('/.agents')) return '~/.agents';
  if (source.includes('/.claude/') || source.endsWith('/.claude')) return '~/.claude';
  if (source.includes('/.codex/') || source.endsWith('/.codex')) return '~/.codex';
  if (source.includes('/.gemini/') || source.endsWith('/.gemini')) return '~/.gemini';
  return source.split('/').slice(-2, -1)[0] ?? source;
}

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
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);

  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      const rows = await chatApi.listHostDiscoveredSkills();
      setSkills(rows);
      setSelected(new Set(rows.filter((row) => row.importable && row.status === 'new').map((row) => row.key)));
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : String(loadError));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const query = search.trim().toLowerCase();
  const visible = useMemo(
    () =>
      query === ''
        ? skills
        : skills.filter((skill) =>
            [skill.name, skill.skillSlug, skill.description, ...skill.sources]
              .join(' ')
              .toLowerCase()
              .includes(query)
          ),
    [query, skills]
  );
  const selectableVisible = visible.filter((skill) => skill.importable);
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

  const submit = async () => {
    if (busy || selected.size === 0) return;
    setBusy(true);
    setImportError(null);
    try {
      const result = await chatApi.importHostSkills({
        keys: [...selected],
        ...(roleId === undefined ? {} : { roleId })
      });
      onImported(result);
    } catch (submitError) {
      setImportError(
        submitError instanceof Error ? submitError.message : String(submitError)
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      title="从本机导入技能"
      description={
        roleId === undefined
          ? '扫描本机 ~/.agents、~/.claude、~/.codex 与 ~/.gemini 中已有的技能，导入共享库。'
          : '导入后会自动挂载到当前智能体，无需再次手动绑定。'
      }
      onClose={busy ? () => undefined : onClose}
      busy={busy}
      className="host-skills-dialog"
      footer={
        <>
          <span className="config-subline" role="status">
            已选 {selected.size} 个
          </span>
          <button type="button" className="quiet-button" onClick={onClose} disabled={busy}>
            取消
          </button>
          <button
            type="button"
            className="primary-button"
            disabled={busy || selected.size === 0}
            onClick={() => void submit()}
          >
            {busy ? '正在导入…' : '导入所选技能'}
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
            placeholder="搜索技能名称或来源…"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </label>
        <button type="button" className="quiet-button" onClick={() => void load()} disabled={loading || busy}>
          <RefreshCw size={13} aria-hidden="true" />
          重新扫描
        </button>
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
          全选可导入
        </label>
      </div>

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
            : `没有技能匹配 “${search.trim()}”。`}
        </p>
      ) : (
        <ul className="host-skills-list">
          {visible.map((skill) => {
            const checked = selected.has(skill.key);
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
                      <strong>{skill.name}</strong>
                      {statusBadge(skill)}
                    </span>
                    <span className="host-skills-row__desc">
                      {skill.description || '没有提供技能说明。'}
                    </span>
                    <span className="host-skills-row__meta">
                      {[...new Set(skill.sources.map(sourceLabel))].join(' · ')}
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

      {importError ? <p className="form-error" role="alert">{importError}</p> : null}
    </Dialog>
  );
}
