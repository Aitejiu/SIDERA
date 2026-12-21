import * as React from 'react';
import { FolderOpen, RefreshCw, Users } from 'lucide-react';
import { apiFetch, apiRequest, errorMessage } from '../../shared/api';
import type {
  AgentProfile,
  AuthMode,
  HostSkill,
  PickPathResponse,
  SkillEntry,
  SkillsHostDiscoverResponse
} from '../../shared/types';
import { EmptyState, Modal, SearchBox, Spinner, notice } from '../../shared/ui';

export interface SkillDiscoverModalProps {
  readonly open: boolean;
  readonly authMode: AuthMode;
  readonly profiles: readonly AgentProfile[];
  readonly onClose: () => void;
  readonly onImported: (imported: readonly SkillEntry[]) => Promise<void> | void;
}

export function SkillDiscoverModal(props: SkillDiscoverModalProps): React.ReactElement {
  const [discovering, setDiscovering] = React.useState(false);
  const [discoverError, setDiscoverError] = React.useState<string | null>(null);
  const [discovered, setDiscovered] = React.useState<readonly HostSkill[]>([]);
  const [discoverQuery, setDiscoverQuery] = React.useState('');
  const [selectedDirs, setSelectedDirs] = React.useState<string[]>([]);
  const [selectedProfileIds, setSelectedProfileIds] = React.useState<string[]>([]);
  const [importing, setImporting] = React.useState(false);
  const [picking, setPicking] = React.useState(false);

  const scanHost = React.useCallback(async (): Promise<void> => {
    setDiscovering(true);
    setDiscoverError(null);
    try {
      const response = await apiFetch<SkillsHostDiscoverResponse>('/api/skills-host/discover');
      setDiscovered(Array.isArray(response?.skills) ? response.skills : []);
    } catch (error) {
      setDiscoverError(errorMessage(error));
    } finally {
      setDiscovering(false);
    }
  }, []);

  React.useEffect(() => {
    if (!props.open) return;
    setDiscovered([]);
    setSelectedDirs([]);
    setDiscoverQuery('');
    setSelectedProfileIds([]);
    setDiscoverError(null);
    void scanHost();
  }, [props.open, scanHost]);

  const toggleDir = (sourceDir: string): void => {
    setSelectedDirs((previous) =>
      previous.includes(sourceDir)
        ? previous.filter((entry) => entry !== sourceDir)
        : [...previous, sourceDir]
    );
  };

  const toggleProfile = (profileId: string): void => {
    setSelectedProfileIds((previous) =>
      previous.includes(profileId)
        ? previous.filter((entry) => entry !== profileId)
        : [...previous, profileId]
    );
  };

  const importDirs = async (dirs: readonly string[]): Promise<void> => {
    if (dirs.length === 0) {
      notice('请先勾选要导入的本机技能', 'warn');
      return;
    }
    setImporting(true);
    try {
      const response = await apiRequest<{ readonly imported: readonly SkillEntry[] }>(
        'POST',
        '/api/skills-host/import',
        {
          sourceDirs: [...dirs],
          ...(selectedProfileIds.length > 0
            ? { assignToProfileIds: selectedProfileIds }
            : {})
        }
      );
      const imported = Array.isArray(response?.imported) ? response.imported : [];
      await props.onImported(imported);
      setSelectedDirs([]);
      props.onClose();
      notice(`已导入 ${imported.length} 个本机技能`, 'ok');
    } catch (error) {
      notice(errorMessage(error), 'bad');
    } finally {
      setImporting(false);
    }
  };

  const pickFromFinder = async (): Promise<void> => {
    setPicking(true);
    try {
      const picked = await apiRequest<PickPathResponse>('POST', '/api/system/pick-path', {
        mode: 'directory',
        title: '选择技能文件夹'
      });
      if (picked.cancelled || typeof picked.path !== 'string' || picked.path.length === 0) {
        return;
      }
      await importDirs([picked.path]);
    } catch (error) {
      notice(errorMessage(error), 'bad');
    } finally {
      setPicking(false);
    }
  };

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

  return (
    <Modal
      open={props.open}
      title="扫描导入本机技能"
      onClose={props.onClose}
      width={660}
      footer={
        <>
          <button type="button" className="btn ghost" onClick={props.onClose}>
            取消
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={selectedDirs.length === 0 || importing}
            onClick={() => void importDirs(selectedDirs)}
          >
            {importing ? '导入中…' : `导入所选 (${selectedDirs.length})`}
          </button>
        </>
      }
    >
      <div className="row wrap">
        <div className="grow">
          <SearchBox
            value={discoverQuery}
            onChange={setDiscoverQuery}
            placeholder="搜索本机技能名称 / 描述 / 来源目录"
            ariaLabel="搜索发现的本机技能"
          />
        </div>
        {props.authMode === 'local_loopback' ? (
          <button
            type="button"
            className="btn subtle sm"
            disabled={picking || importing}
            onClick={() => void pickFromFinder()}
          >
            <FolderOpen size={13} aria-hidden="true" />
            {picking ? '正在打开访达…' : '从访达选择技能文件夹'}
          </button>
        ) : null}
      </div>
      {props.authMode !== 'local_loopback' ? (
        <div className="compat-banner bad">
          仅本机回环业主可导入宿主机野生技能；远端设备可浏览但导入会被服务端拒绝。
        </div>
      ) : null}
      <div className="card soft">
        <div className="card-title">
          <Users size={14} aria-hidden="true" />
          一步勾选分配给智能体（导入后自动挂载）
        </div>
        {props.profiles.length === 0 ? (
          <span className="small muted">暂无角色可选，导入后仍可在角色编辑器中挂载。</span>
        ) : (
          <div className="checkbox-list">
            {props.profiles.map((profile) => (
              <label className="checkbox-row" key={profile.id}>
                <input
                  type="checkbox"
                  checked={selectedProfileIds.includes(profile.id)}
                  onChange={() => toggleProfile(profile.id)}
                />
                <span>
                  {profile.name}（{profile.id}）
                </span>
              </label>
            ))}
          </div>
        )}
      </div>
      {discovering ? <Spinner label="扫描宿主机技能目录…" /> : null}
      {discoverError ? <div className="compat-banner bad">{discoverError}</div> : null}
      {!discovering && !discoverError && filteredDiscovered.length === 0 ? (
        <EmptyState title="未发现本机技能" hint="会扫描常见 CLI 的 skills 目录，默认 0 项勾选。" />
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
      <div className="row">
        <RefreshCw size={13} aria-hidden="true" />
        <span className="small muted">
          默认 0 项勾选，绝不轰炸全选；导入会复制为统一技能仓中的单份物理目录并记录来源目录渠道。
        </span>
      </div>
    </Modal>
  );
}
