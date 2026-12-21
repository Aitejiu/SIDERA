import * as React from 'react';
import { ArrowUpCircle, Blocks, Plus, RefreshCw, ScanLine, Users } from 'lucide-react';
import type { SkillEntry, SkillUpdateItem } from '../../shared/types';
import { EmptyState, SearchBox, Spinner } from '../../shared/ui';
import { AssetInstanceBar } from '../../shared/federation/AssetInstanceBar';
import { sourceLabel } from './skillHelpers';

export interface SkillsShelfProps {
  readonly skills: readonly SkillEntry[];
  readonly loading: boolean;
  readonly query: string;
  readonly onQueryChange: (value: string) => void;
  readonly selectedSlug: string | null;
  readonly isNew: boolean;
  readonly onSelect: (skill: SkillEntry) => void;
  readonly onNew: () => void;
  readonly onOpenDiscovery: () => void;
  readonly checkingUpdates: boolean;
  readonly onCheckUpdates: () => void;
  readonly updateableCount: number;
  readonly onOpenBatchUpdate: () => void;
  readonly updateItems: Readonly<Record<string, SkillUpdateItem>>;
  readonly selectedSlugs: readonly string[];
  readonly onToggleSelect: (slug: string) => void;
  readonly onOpenBatchAssign: () => void;
}

export function SkillsShelf(props: SkillsShelfProps): React.ReactElement {
  const keyword = props.query.trim().toLowerCase();
  const filteredSkills = React.useMemo(() => {
    if (!keyword) return props.skills;
    return props.skills.filter(
      (skill) =>
        skill.slug.toLowerCase().includes(keyword) ||
        skill.name.toLowerCase().includes(keyword) ||
        skill.description.toLowerCase().includes(keyword)
    );
  }, [props.skills, keyword]);

  return (
    <aside className="panel-shelf">
      <div className="shelf-head">
        <div className="shelf-title-row">
          <h1>技能库</h1>
          <button type="button" className="btn primary sm" onClick={props.onNew}>
            <Plus size={13} aria-hidden="true" />
            新建技能
          </button>
        </div>
        <SearchBox
          value={props.query}
          onChange={props.onQueryChange}
          placeholder="搜索技能名称 / slug"
          ariaLabel="搜索技能"
        />
        <div className="shelf-actions skill-update-actions">
          <button
            type="button"
            className="btn subtle sm"
            onClick={() => void props.onOpenDiscovery()}
          >
            <ScanLine size={13} aria-hidden="true" />
            扫描导入本机技能
          </button>
          <button
            type="button"
            className="btn ghost sm"
            disabled={props.checkingUpdates}
            onClick={props.onCheckUpdates}
          >
            <RefreshCw size={13} aria-hidden="true" />
            {props.checkingUpdates ? '检查中…' : '检查更新'}
          </button>
          <button
            type="button"
            className="btn ghost sm"
            disabled={props.updateableCount === 0}
            onClick={props.onOpenBatchUpdate}
          >
            <ArrowUpCircle size={13} aria-hidden="true" />
            批量更新 ({props.updateableCount})
          </button>
        </div>
        {props.selectedSlugs.length > 0 ? (
          <div className="row wrap">
            <button
              type="button"
              className="btn primary sm"
              onClick={props.onOpenBatchAssign}
            >
              <Users size={13} aria-hidden="true" />
              批量分配 · {props.selectedSlugs.length}
            </button>
            <span className="small muted">已勾选 {props.selectedSlugs.length} 个技能</span>
          </div>
        ) : null}
      </div>
      <div className="shelf-list">
        {props.loading ? (
          <Spinner label="读取统一技能仓…" />
        ) : filteredSkills.length === 0 ? (
          <EmptyState
            title="暂无技能"
            hint="新建一个 SKILL.md，或扫描导入宿主机已有技能。"
          />
        ) : (
          filteredSkills.map((skill) => {
            const active = props.selectedSlug === skill.slug && !props.isNew;
            const update = props.updateItems[skill.slug];
            const checked = props.selectedSlugs.includes(skill.slug);
            return (
              <div className="skill-shelf-row" key={skill.slug}>
                <input
                  type="checkbox"
                  className="skill-shelf-check"
                  aria-label={`选择技能 ${skill.name}`}
                  checked={checked}
                  onChange={() => props.onToggleSelect(skill.slug)}
                />
                <button
                  type="button"
                  className={`shelf-item ${active ? 'active' : ''}`}
                  onClick={() => props.onSelect(skill)}
                >
                  <Blocks size={17} aria-hidden="true" style={{ marginTop: 2 }} />
                  <span className="shelf-item-main">
                    <span className="shelf-item-title">
                      <span>{skill.name}</span>
                      <span className="chip">{sourceLabel(skill.source)}</span>
                      {update?.updateAvailable ? <span className="chip accent">有更新</span> : null}
                    </span>
                    <AssetInstanceBar kind="skill" id={skill.slug} compact />
                    <span className="small muted mono truncate">{skill.slug}</span>
                    <span className="small muted truncate">{skill.description}</span>
                  </span>
                </button>
              </div>
            );
          })
        )}
      </div>
    </aside>
  );
}
