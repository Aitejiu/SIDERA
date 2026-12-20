import * as React from 'react';
import {
  Blocks,
  Eye,
  Pencil,
  Plus,
  RefreshCw,
  Save,
  ScanLine,
  Trash2
} from 'lucide-react';
import { apiFetch, apiRequest, errorMessage } from '../../shared/api';
import type {
  AuthMode,
  HostSkill,
  SkillDetailResponse,
  SkillEntry,
  SkillListResponse,
  SkillsHostDiscoverResponse
} from '../../shared/types';
import {
  EmptyState,
  MarkdownView,
  Modal,
  SearchBox,
  Spinner,
  Tabs,
  askConfirm,
  notice
} from '../../shared/ui';

export interface SkillsPanelProps {
  readonly authMode: AuthMode;
}

const NEW_SKILL_TEMPLATE = `---
name: new-skill
description: 描述这个技能的用途与触发条件
---

# New Skill

在此编写技能说明与操作步骤。
`;

function sourceLabel(source: SkillEntry['source']): string {
  if (source === 'managed') return '统一技能仓';
  if (source === 'external') return '外部登记';
  if (source === 'host') return '宿主机';
  return '本地';
}

function stripFrontmatter(markdown: string): string {
  return markdown.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '');
}

export function SkillsPanel(props: SkillsPanelProps): React.ReactElement {
  const [skills, setSkills] = React.useState<SkillEntry[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [query, setQuery] = React.useState('');
  const [selectedSlug, setSelectedSlug] = React.useState<string | null>(null);
  const [skillMeta, setSkillMeta] = React.useState<SkillEntry | null>(null);
  const [isNew, setIsNew] = React.useState(false);
  const [slugInput, setSlugInput] = React.useState('');
  const [content, setContent] = React.useState('');
  const [editorTab, setEditorTab] = React.useState<'edit' | 'preview'>('edit');
  const [saving, setSaving] = React.useState(false);
  const [mobileDetailOpen, setMobileDetailOpen] = React.useState(false);
  const [discoverOpen, setDiscoverOpen] = React.useState(false);
  const [discovering, setDiscovering] = React.useState(false);
  const [discoverError, setDiscoverError] = React.useState<string | null>(null);
  const [discovered, setDiscovered] = React.useState<HostSkill[]>([]);
  const [discoverQuery, setDiscoverQuery] = React.useState('');
  const [selectedDirs, setSelectedDirs] = React.useState<string[]>([]);
  const [importing, setImporting] = React.useState(false);

  const loadSkills = React.useCallback(async (): Promise<void> => {
    setLoading(true);
    try {
      const response = await apiFetch<SkillListResponse>('/api/skills');
      setSkills(response.skills);
    } catch (error) {
      notice(errorMessage(error), 'bad');
    } finally {
      setLoading(false);
    }
  }, []);

  React.useEffect(() => {
    void loadSkills();
  }, [loadSkills]);

  const loadDetail = async (slug: string): Promise<void> => {
    try {
      const detail = await apiFetch<SkillDetailResponse>(
        `/api/skills/${encodeURIComponent(slug)}`
      );
      setSkillMeta(detail.skill);
      setContent(detail.content);
    } catch (error) {
      notice(errorMessage(error), 'bad');
    }
  };

  const selectSkill = (skill: SkillEntry): void => {
    setSelectedSlug(skill.slug);
    setSkillMeta(skill);
    setIsNew(false);
    setSlugInput(skill.slug);
    setEditorTab('edit');
    setMobileDetailOpen(true);
    void loadDetail(skill.slug);
  };

  const startNew = (): void => {
    setSelectedSlug(null);
    setSkillMeta(null);
    setIsNew(true);
    setSlugInput('');
    setContent(NEW_SKILL_TEMPLATE);
    setEditorTab('edit');
    setMobileDetailOpen(true);
  };

  const saveSkill = async (): Promise<void> => {
    if (content.trim().length === 0) {
      notice('SKILL.md 内容不能为空', 'warn');
      return;
    }
    setSaving(true);
    try {
      const response = isNew
        ? await apiRequest<{ readonly skill: SkillEntry }>('POST', '/api/skills', {
            ...(slugInput.trim().length > 0 ? { slug: slugInput.trim() } : {}),
            content
          })
        : await apiRequest<{ readonly skill: SkillEntry }>(
            'PUT',
            `/api/skills/${encodeURIComponent(selectedSlug ?? '')}`,
            { content }
          );
      const saved = response.skill;
      setSkills((previous) => {
        const exists = previous.some((skill) => skill.slug === saved.slug);
        return exists
          ? previous.map((skill) => (skill.slug === saved.slug ? saved : skill))
          : [...previous, saved].sort((a, b) => a.slug.localeCompare(b.slug));
      });
      setSelectedSlug(saved.slug);
      setSkillMeta(saved);
      setIsNew(false);
      setSlugInput(saved.slug);
      notice('技能已保存', 'ok');
    } catch (error) {
      notice(errorMessage(error), 'bad');
    } finally {
      setSaving(false);
    }
  };

  const deleteSkill = async (): Promise<void> => {
    if (isNew) {
      setSelectedSlug(null);
      setSkillMeta(null);
      setIsNew(false);
      setMobileDetailOpen(false);
      return;
    }
    if (!selectedSlug) return;
    const confirmed = await askConfirm({
      title: '删除技能',
      message: `确定从统一技能仓删除「${selectedSlug}」吗？已挂载该技能的角色将不再加载它。`,
      confirmLabel: '删除技能',
      danger: true
    });
    if (!confirmed) return;
    try {
      await apiRequest('DELETE', `/api/skills/${encodeURIComponent(selectedSlug)}`);
      setSkills((previous) => previous.filter((skill) => skill.slug !== selectedSlug));
      setSelectedSlug(null);
      setSkillMeta(null);
      setContent('');
      setMobileDetailOpen(false);
      notice('技能已删除', 'ok');
    } catch (error) {
      notice(errorMessage(error), 'bad');
    }
  };

  const openDiscovery = async (): Promise<void> => {
    setDiscoverOpen(true);
    setDiscovering(true);
    setDiscoverError(null);
    setSelectedDirs([]);
    try {
      const response = await apiFetch<SkillsHostDiscoverResponse>('/api/skills-host/discover');
      setDiscovered([...response.skills]);
    } catch (error) {
      setDiscoverError(errorMessage(error));
    } finally {
      setDiscovering(false);
    }
  };

  const toggleDir = (sourceDir: string): void => {
    setSelectedDirs((previous) =>
      previous.includes(sourceDir)
        ? previous.filter((entry) => entry !== sourceDir)
        : [...previous, sourceDir]
    );
  };

  const importSelected = async (): Promise<void> => {
    if (selectedDirs.length === 0) {
      notice('请先勾选要导入的本机技能', 'warn');
      return;
    }
    setImporting(true);
    try {
      const response = await apiRequest<{ readonly imported: SkillEntry[] }>(
        'POST',
        '/api/skills-host/import',
        { sourceDirs: selectedDirs }
      );
      await loadSkills();
      setDiscoverOpen(false);
      notice(`已导入 ${response.imported.length} 个本机技能`, 'ok');
    } catch (error) {
      notice(errorMessage(error), 'bad');
    } finally {
      setImporting(false);
    }
  };

  const filteredSkills = React.useMemo(() => {
    const keyword = query.trim().toLowerCase();
    if (!keyword) return skills;
    return skills.filter(
      (skill) =>
        skill.slug.toLowerCase().includes(keyword) ||
        skill.name.toLowerCase().includes(keyword) ||
        skill.description.toLowerCase().includes(keyword)
    );
  }, [skills, query]);

  const filteredDiscovered = React.useMemo(() => {
    const keyword = discoverQuery.trim().toLowerCase();
    if (!keyword) return discovered;
    return discovered.filter(
      (skill) =>
        skill.name.toLowerCase().includes(keyword) ||
        skill.slug.toLowerCase().includes(keyword) ||
        skill.description.toLowerCase().includes(keyword)
    );
  }, [discovered, discoverQuery]);

  const hasSelection = isNew || selectedSlug !== null;

  return (
    <>
      <div className={`panel-split ${mobileDetailOpen ? 'mobile-detail-open' : ''}`}>
        <aside className="panel-shelf">
          <div className="shelf-head">
            <div className="shelf-title-row">
              <h1>技能库</h1>
              <button type="button" className="btn primary sm" onClick={startNew}>
                <Plus size={13} aria-hidden="true" />
                新建技能
              </button>
            </div>
            <SearchBox
              value={query}
              onChange={setQuery}
              placeholder="搜索技能名称 / slug"
              ariaLabel="搜索技能"
            />
            <div className="shelf-actions">
              <button type="button" className="btn subtle sm" onClick={() => void openDiscovery()}>
                <ScanLine size={13} aria-hidden="true" />
                扫描导入本机技能
              </button>
            </div>
          </div>
          <div className="shelf-list">
            {loading ? (
              <Spinner label="读取统一技能仓…" />
            ) : filteredSkills.length === 0 ? (
              <EmptyState
                title="暂无技能"
                hint="新建一个 SKILL.md，或扫描导入宿主机已有技能。"
              />
            ) : (
              filteredSkills.map((skill) => (
                <button
                  key={skill.slug}
                  type="button"
                  className={`shelf-item ${selectedSlug === skill.slug && !isNew ? 'active' : ''}`}
                  onClick={() => selectSkill(skill)}
                >
                  <Blocks size={17} aria-hidden="true" style={{ marginTop: 2 }} />
                  <span className="shelf-item-main">
                    <span className="shelf-item-title">
                      <span>{skill.name}</span>
                      <span className="chip">{sourceLabel(skill.source)}</span>
                    </span>
                    <span className="small muted mono truncate">{skill.slug}</span>
                    <span className="small muted truncate">{skill.description}</span>
                  </span>
                </button>
              ))
            )}
          </div>
        </aside>

        <section className="panel-detail">
          <div className="detail-head">
            <div className="detail-title-row">
              <div className="detail-title-block">
                <div className="row wrap">
                  <button
                    type="button"
                    className="btn ghost sm mobile-back"
                    onClick={() => setMobileDetailOpen(false)}
                  >
                    ‹ 返回
                  </button>
                  <Blocks size={18} aria-hidden="true" />
                  <h2>{isNew ? '新建技能' : skillMeta?.name ?? selectedSlug ?? '技能工作区'}</h2>
                  {skillMeta && !isNew ? (
                    <span className="chip">{sourceLabel(skillMeta.source)}</span>
                  ) : null}
                </div>
                <div className="detail-subtitle">
                  <span>单源物理技能仓：SKILL.md / YAML frontmatter 校验，角色仅引用 slug</span>
                </div>
              </div>
              <div className="detail-actions">
                {hasSelection ? (
                  <button type="button" className="btn danger" onClick={() => void deleteSkill()}>
                    <Trash2 size={14} aria-hidden="true" />
                    删除
                  </button>
                ) : null}
                <button
                  type="button"
                  className="btn primary"
                  onClick={() => void saveSkill()}
                  disabled={!hasSelection || saving}
                >
                  <Save size={14} aria-hidden="true" />
                  {saving ? '保存中…' : '保存技能'}
                </button>
              </div>
            </div>
          </div>
          <div className="detail-body">
            {!hasSelection ? (
              <EmptyState
                title="选择或新建技能"
                hint="从左侧选择已有技能查看/编辑 SKILL.md，或点击「新建技能」。"
              />
            ) : (
              <>
                <div className="card">
                  <div className="form-grid">
                    <div className="field">
                      <label htmlFor="skill-slug">技能 slug</label>
                      <input
                        id="skill-slug"
                        className="input mono"
                        value={slugInput}
                        disabled={!isNew}
                        placeholder="留空则由 frontmatter name 推导"
                        onChange={(event) => setSlugInput(event.target.value)}
                      />
                    </div>
                    <div className="field">
                      <label>物理来源目录</label>
                      <input
                        className="input mono"
                        value={skillMeta?.sourceDir ?? '—'}
                        readOnly
                      />
                    </div>
                  </div>
                </div>
                <Tabs
                  ariaLabel="技能编辑模式"
                  active={editorTab}
                  onChange={(next) => setEditorTab(next as 'edit' | 'preview')}
                  tabs={[
                    { id: 'edit', label: '编辑 SKILL.md', icon: <Pencil size={13} aria-hidden="true" /> },
                    { id: 'preview', label: 'Markdown 预览', icon: <Eye size={13} aria-hidden="true" /> }
                  ]}
                />
                {editorTab === 'edit' ? (
                  <div className="field">
                    <label htmlFor="skill-content">SKILL.md 内容</label>
                    <textarea
                      id="skill-content"
                      className="textarea skill-textarea"
                      aria-label="SKILL.md 内容"
                      value={content}
                      onChange={(event) => setContent(event.target.value)}
                    />
                  </div>
                ) : (
                  <div className="card">
                    <MarkdownView content={stripFrontmatter(content)} />
                  </div>
                )}
              </>
            )}
          </div>
        </section>
      </div>

      <Modal
        open={discoverOpen}
        title="扫描导入本机技能"
        onClose={() => setDiscoverOpen(false)}
        width={620}
        footer={
          <>
            <button type="button" className="btn ghost" onClick={() => setDiscoverOpen(false)}>
              取消
            </button>
            <button
              type="button"
              className="btn primary"
              disabled={selectedDirs.length === 0 || importing}
              onClick={() => void importSelected()}
            >
              {importing ? '导入中…' : `导入所选 (${selectedDirs.length})`}
            </button>
          </>
        }
      >
        <SearchBox
          value={discoverQuery}
          onChange={setDiscoverQuery}
          placeholder="搜索本机技能名称 / 描述"
          ariaLabel="搜索发现的本机技能"
        />
        {props.authMode !== 'local_loopback' ? (
          <div className="compat-banner bad">
            仅本机回环业主可导入宿主机野生技能；远端设备可浏览但导入会被服务端拒绝。
          </div>
        ) : null}
        {discovering ? <Spinner label="扫描宿主机技能目录…" /> : null}
        {discoverError ? <div className="compat-banner bad">{discoverError}</div> : null}
        {!discovering && !discoverError && filteredDiscovered.length === 0 ? (
          <EmptyState title="未发现本机技能" hint="会扫描常见 CLI 的 skills 目录。" />
        ) : (
          <div className="discovery-list">
            {filteredDiscovered.map((skill) => (
              <label className="card soft" key={skill.sourceDir}>
                <div className="row top">
                  <input
                    type="checkbox"
                    checked={selectedDirs.includes(skill.sourceDir)}
                    onChange={() => toggleDir(skill.sourceDir)}
                    aria-label={`选择导入 ${skill.name}`}
                  />
                  <div className="col" style={{ gap: 2 }}>
                    <strong>
                      {skill.name} <span className="mono small muted">({skill.slug})</span>
                    </strong>
                    <span className="small muted">{skill.description}</span>
                    <span className="small muted mono truncate">{skill.sourceDir}</span>
                  </div>
                </div>
              </label>
            ))}
          </div>
        )}
        <div className="row">
          <RefreshCw size={13} aria-hidden="true" />
          <span className="small muted">导入会复制为统一技能仓中的单份物理目录。</span>
        </div>
      </Modal>
    </>
  );
}

export default SkillsPanel;
