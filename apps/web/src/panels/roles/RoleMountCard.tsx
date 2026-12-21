import * as React from 'react';
import { Blocks, Cable, ScanLine } from 'lucide-react';
import { apiFetch, apiRequest, errorMessage } from '../../shared/api';
import type { HostSkill, McpServerRecord, SkillEntry, SkillsHostDiscoverResponse } from '../../shared/types';
import { EmptyState, Modal, SearchBox, Spinner, notice } from '../../shared/ui';
import type { ProfileDraft } from './roleTemplates';

export interface RoleMountSkillOption {
  readonly slug: string;
  readonly name: string;
  readonly description?: string;
}

export interface RoleMountCardProps {
  readonly draft: ProfileDraft;
  readonly skills: readonly RoleMountSkillOption[];
  readonly mcps: readonly Pick<McpServerRecord, 'name' | 'transport'>[];
  readonly onSkillSlugsChange: (slugs: string[]) => void;
  readonly onMcpNamesChange: (names: string[]) => void;
  readonly onSkillsRefresh: () => Promise<void>;
}

export function RoleMountCard(props: RoleMountCardProps): React.ReactElement {
  const [skillQuery, setSkillQuery] = React.useState('');
  const [mcpQuery, setMcpQuery] = React.useState('');
  const [importOpen, setImportOpen] = React.useState(false);
  const [discovering, setDiscovering] = React.useState(false);
  const [discoverError, setDiscoverError] = React.useState<string | null>(null);
  const [discovered, setDiscovered] = React.useState<readonly HostSkill[]>([]);
  const [discoverQuery, setDiscoverQuery] = React.useState('');
  const [selectedDirs, setSelectedDirs] = React.useState<string[]>([]);
  const [importing, setImporting] = React.useState(false);

  const openImport = async (): Promise<void> => {
    setImportOpen(true);
    setDiscovering(true);
    setDiscoverError(null);
    setDiscovered([]);
    setDiscoverQuery('');
    setSelectedDirs([]);
    try {
      const response = await apiFetch<SkillsHostDiscoverResponse>('/api/skills-host/discover');
      setDiscovered(Array.isArray(response?.skills) ? response.skills : []);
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
      const response = await apiRequest<{ readonly imported: readonly SkillEntry[] }>(
        'POST',
        '/api/skills-host/import',
        { sourceDirs: selectedDirs }
      );
      const imported = Array.isArray(response?.imported) ? response.imported : [];
      await props.onSkillsRefresh();
      if (imported.length > 0) {
        props.onSkillSlugsChange([
          ...new Set([...props.draft.skillSlugs, ...imported.map((skill) => skill.slug)])
        ]);
      }
      setImportOpen(false);
      notice(`已导入 ${imported.length} 个本机技能并勾选挂载`, 'ok');
    } catch (error) {
      notice(errorMessage(error), 'bad');
    } finally {
      setImporting(false);
    }
  };

  const filteredSkills = React.useMemo(() => {
    const keyword = skillQuery.trim().toLowerCase();
    if (!keyword) return props.skills;
    return props.skills.filter(
      (skill) =>
        skill.slug.toLowerCase().includes(keyword) ||
        skill.name.toLowerCase().includes(keyword) ||
        (skill.description ?? '').toLowerCase().includes(keyword)
    );
  }, [props.skills, skillQuery]);

  const filteredMcps = React.useMemo(() => {
    const keyword = mcpQuery.trim().toLowerCase();
    if (!keyword) return props.mcps;
    return props.mcps.filter(
      (server) =>
        server.name.toLowerCase().includes(keyword) ||
        server.transport.toLowerCase().includes(keyword)
    );
  }, [props.mcps, mcpQuery]);

  const filteredDiscovered = React.useMemo(() => {
    const keyword = discoverQuery.trim().toLowerCase();
    if (!keyword) return discovered;
    return discovered.filter(
      (skill) =>
        skill.name.toLowerCase().includes(keyword) ||
        skill.slug.toLowerCase().includes(keyword) ||
        skill.description.toLowerCase().includes(keyword) ||
        skill.sourceDir.toLowerCase().includes(keyword) ||
        (skill.rootDir ?? '').toLowerCase().includes(keyword)
    );
  }, [discovered, discoverQuery]);

  const toggleSkill = (slug: string): void => {
    props.onSkillSlugsChange(
      props.draft.skillSlugs.includes(slug)
        ? props.draft.skillSlugs.filter((entry) => entry !== slug)
        : [...props.draft.skillSlugs, slug]
    );
  };

  const toggleMcp = (name: string): void => {
    props.onMcpNamesChange(
      props.draft.mcpServerNames.includes(name)
        ? props.draft.mcpServerNames.filter((entry) => entry !== name)
        : [...props.draft.mcpServerNames, name]
    );
  };

  return (
    <>
      <div className="card role-mount-card">
        <div className="card-title">挂载技能与 MCP 服务</div>
        <div className="role-mount-grid">
          <div className="role-mount-column">
            <div className="row between wrap">
              <label className="section-title">
                <Blocks size={13} aria-hidden="true" /> 技能库 skillSlugs
              </label>
              <button
                type="button"
                className="btn subtle sm"
                onClick={() => void openImport()}
              >
                <ScanLine size={12} aria-hidden="true" />
                从本机导入技能
              </button>
            </div>
            <SearchBox
              value={skillQuery}
              onChange={setSkillQuery}
              placeholder="搜索技能名称 / slug"
              ariaLabel="搜索挂载技能"
            />
            {props.skills.length === 0 ? (
              <span className="field-hint">
                技能库为空，可直接在此点击「从本机导入技能」或前往技能库新建。
              </span>
            ) : filteredSkills.length === 0 ? (
              <span className="field-hint">没有匹配的技能。</span>
            ) : (
              <div className="checkbox-list role-mount-list">
                {filteredSkills.map((skill) => (
                  <label className="checkbox-row" key={skill.slug}>
                    <input
                      type="checkbox"
                      checked={props.draft.skillSlugs.includes(skill.slug)}
                      onChange={() => toggleSkill(skill.slug)}
                    />
                    <span>
                      {skill.name}（{skill.slug}）
                    </span>
                  </label>
                ))}
              </div>
            )}
          </div>
          <div className="role-mount-column">
            <label className="section-title">
              <Cable size={13} aria-hidden="true" /> MCP 服务 mcpServerNames
            </label>
            <SearchBox
              value={mcpQuery}
              onChange={setMcpQuery}
              placeholder="搜索 MCP 名称 / transport"
              ariaLabel="搜索挂载 MCP"
            />
            {props.mcps.length === 0 ? (
              <span className="field-hint">尚未登记 MCP 服务，可在「连接」面板添加。</span>
            ) : filteredMcps.length === 0 ? (
              <span className="field-hint">没有匹配的 MCP 服务。</span>
            ) : (
              <div className="checkbox-list role-mount-list">
                {filteredMcps.map((server) => (
                  <label className="checkbox-row" key={server.name}>
                    <input
                      type="checkbox"
                      checked={props.draft.mcpServerNames.includes(server.name)}
                      onChange={() => toggleMcp(server.name)}
                    />
                    <span>
                      {server.name} <span className="chip">{server.transport}</span>
                    </span>
                  </label>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>

      <Modal
        open={importOpen}
        title="从本机导入技能"
        onClose={() => setImportOpen(false)}
        width={620}
        footer={
          <>
            <button type="button" className="btn ghost" onClick={() => setImportOpen(false)}>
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
          placeholder="搜索本机技能名称 / 来源目录"
          ariaLabel="搜索发现的本机技能"
        />
        {discovering ? <Spinner label="扫描宿主机技能目录…" /> : null}
        {discoverError ? <div className="compat-banner bad">{discoverError}</div> : null}
        {!discovering && !discoverError && filteredDiscovered.length === 0 ? (
          <EmptyState
            title="未发现本机技能"
            hint="会只读扫描常见 CLI 的 skills 目录，默认 0 项勾选。"
          />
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
                      {skill.name}{' '}
                      <span className="mono small muted">({skill.slug})</span>
                    </strong>
                    <span className="small muted">{skill.description}</span>
                    <span className="small muted mono truncate">{skill.sourceDir}</span>
                  </div>
                </div>
              </label>
            ))}
          </div>
        )}
      </Modal>
    </>
  );
}
