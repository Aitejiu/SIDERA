import * as React from 'react';
import { AlertTriangle, Bot, Check, Plus, Save, ShieldCheck, Trash2 } from 'lucide-react';
import { apiFetch, apiRequest, errorMessage } from '../../shared/api';
import type {
  AgentProfile,
  McpListResponse,
  ProfileValidation,
  RoleUpsertResponse,
  RoleValidateResponse,
  RolesResponse,
  RuntimeOverviewEntry,
  RuntimesListResponse,
  SkillListResponse
} from '../../shared/types';
import {
  Avatar,
  EmptyState,
  Pick,
  SearchBox,
  Spinner,
  askConfirm,
  notice,
  type PickOption
} from '../../shared/ui';

const PIXEL_AVATAR_OPTIONS = [
  { key: 'pixel:manager', label: '项目总管' },
  { key: 'pixel:marshal', label: '调度指挥' },
  { key: 'pixel:coder', label: '全栈开发' },
  { key: 'pixel:architect', label: '系统架构' },
  { key: 'pixel:reviewer', label: '代码审查' },
  { key: 'pixel:detective', label: 'Bug 排查' },
  { key: 'pixel:qa', label: '测试验证' },
  { key: 'pixel:designer', label: 'UI 设计' },
  { key: 'pixel:devops', label: '终端运维' },
  { key: 'pixel:security', label: '安全审计' },
  { key: 'pixel:researcher', label: '技术调研' },
  { key: 'pixel:assistant', label: '日常助手' }
] as const;

type PermissionModeDraft = '' | 'inherit' | 'read-only' | 'full-access';

const PERMISSION_OPTIONS: readonly PickOption<PermissionModeDraft>[] = [
  { value: '', label: '默认（不显式覆盖）' },
  { value: 'full-access', label: '完全访问 (full-access)' },
  { value: 'read-only', label: '只读 (read-only)' },
  { value: 'inherit', label: '继承 (inherit)' }
];

interface ProfileDraft {
  id: string;
  name: string;
  description: string;
  avatar: string;
  systemPrompt: string;
  appendSystemPrompt: string;
  skillSlugs: string[];
  mcpServerNames: string[];
  permissionMode: PermissionModeDraft;
  preferredRuntimeId: string;
  preferredModel: string;
  nativeAutoMemory: 'inherit' | 'off';
}

function profileToDraft(profile?: AgentProfile): ProfileDraft {
  return {
    id: profile?.id ?? '',
    name: profile?.name ?? '',
    description: profile?.description ?? '',
    avatar: profile?.avatar ?? 'pixel:assistant',
    systemPrompt: profile?.systemPrompt ?? '',
    appendSystemPrompt: profile?.appendSystemPrompt ?? '',
    skillSlugs: [...(profile?.skillSlugs ?? [])],
    mcpServerNames: [...(profile?.mcpServerNames ?? [])],
    permissionMode: profile?.permissions?.mode ?? '',
    preferredRuntimeId: profile?.preferredRuntimeId ?? '',
    preferredModel: profile?.preferredModel ?? '',
    nativeAutoMemory: profile?.nativeAutoMemory ?? 'inherit'
  };
}

function draftToProfile(draft: ProfileDraft): AgentProfile {
  const profile: {
    id: string;
    name: string;
    description: string;
    avatar?: string;
    systemPrompt?: string;
    appendSystemPrompt?: string;
    skillSlugs: string[];
    mcpServerNames: string[];
    permissions?: { mode: 'inherit' | 'read-only' | 'full-access' };
    preferredRuntimeId?: string;
    preferredModel?: string;
    nativeAutoMemory?: 'inherit' | 'off';
  } = {
    id: draft.id.trim(),
    name: draft.name.trim(),
    description: draft.description.trim(),
    ...(draft.avatar ? { avatar: draft.avatar } : {}),
    ...(draft.systemPrompt.trim().length > 0 ? { systemPrompt: draft.systemPrompt } : {}),
    ...(draft.appendSystemPrompt.trim().length > 0
      ? { appendSystemPrompt: draft.appendSystemPrompt }
      : {}),
    skillSlugs: [...draft.skillSlugs],
    mcpServerNames: [...draft.mcpServerNames],
    ...(draft.permissionMode ? { permissions: { mode: draft.permissionMode } } : {}),
    ...(draft.preferredRuntimeId ? { preferredRuntimeId: draft.preferredRuntimeId } : {}),
    ...(draft.preferredModel.trim().length > 0
      ? { preferredModel: draft.preferredModel.trim() }
      : {}),
    nativeAutoMemory: draft.nativeAutoMemory
  };
  return profile;
}

export function RolesPanel(): React.ReactElement {
  const [roles, setRoles] = React.useState<AgentProfile[]>([]);
  const [avatars, setAvatars] = React.useState<readonly string[]>(
    PIXEL_AVATAR_OPTIONS.map((option) => option.key)
  );
  const [skills, setSkills] = React.useState<readonly { slug: string; name: string }[]>([]);
  const [mcps, setMcps] = React.useState<readonly { name: string; transport: string }[]>([]);
  const [runtimes, setRuntimes] = React.useState<readonly RuntimeOverviewEntry[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [query, setQuery] = React.useState('');
  const [selectedId, setSelectedId] = React.useState<string | null>(null);
  const [mobileDetailOpen, setMobileDetailOpen] = React.useState(false);
  const [isNew, setIsNew] = React.useState(false);
  const [draft, setDraft] = React.useState<ProfileDraft>(() => profileToDraft());
  const [compatibility, setCompatibility] = React.useState<ProfileValidation | null>(null);
  const [validateResult, setValidateResult] = React.useState<RoleValidateResponse | null>(null);
  const [saving, setSaving] = React.useState(false);

  const selectRole = (profile: AgentProfile, openDetail = true): void => {
    setSelectedId(profile.id);
    setIsNew(false);
    setDraft(profileToDraft(profile));
    setCompatibility(null);
    setValidateResult(null);
    if (openDetail) setMobileDetailOpen(true);
  };

  const loadRoles = React.useCallback(async (preferredId?: string | null): Promise<void> => {
    setLoading(true);
    try {
      const response = await apiFetch<RolesResponse>('/api/roles');
      setRoles(response.roles);
      if (response.avatars.length > 0) setAvatars(response.avatars);
      const targetId =
        preferredId ??
        (response.roles.find((role) => role.id === 'assistant')?.id ?? response.roles[0]?.id ?? null);
      if (targetId) {
        const target = response.roles.find((role) => role.id === targetId) ?? response.roles[0];
        if (target) selectRole(target, false);
      }
    } catch (error) {
      notice(errorMessage(error), 'bad');
    } finally {
      setLoading(false);
    }
  }, []);

  React.useEffect(() => {
    void loadRoles();
    void (async () => {
      const [skillsResult, mcpsResult, runtimesResult] = await Promise.allSettled([
        apiFetch<SkillListResponse>('/api/skills'),
        apiFetch<McpListResponse>('/api/connections/mcps'),
        apiFetch<RuntimesListResponse>('/api/runtimes')
      ]);
      if (skillsResult.status === 'fulfilled') {
        setSkills(
          skillsResult.value.skills.map((skill) => ({ slug: skill.slug, name: skill.name }))
        );
      }
      if (mcpsResult.status === 'fulfilled') {
        setMcps(
          mcpsResult.value.mcps.map((server) => ({
            name: server.name,
            transport: server.transport
          }))
        );
      }
      if (runtimesResult.status === 'fulfilled') {
        setRuntimes(runtimesResult.value.runtimes);
      }
    })();
  }, [loadRoles]);

  const draftSignature = JSON.stringify([
    draft.id,
    draft.name,
    draft.description,
    draft.avatar,
    draft.systemPrompt,
    draft.appendSystemPrompt,
    draft.skillSlugs,
    draft.mcpServerNames,
    draft.permissionMode,
    draft.preferredRuntimeId,
    draft.preferredModel,
    draft.nativeAutoMemory
  ]);

  React.useEffect(() => {
    if (!draft.preferredRuntimeId) {
      setValidateResult(null);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const response = await apiRequest<RoleValidateResponse>('POST', '/api/roles/validate', {
            profile: draftToProfile(draft),
            runtimeId: draft.preferredRuntimeId
          });
          if (!cancelled) setValidateResult(response);
        } catch {
          if (!cancelled) setValidateResult(null);
        }
      })();
    }, 280);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [draftSignature, draft.preferredRuntimeId]);

  const filteredRoles = React.useMemo(() => {
    const keyword = query.trim().toLowerCase();
    if (!keyword) return roles;
    return roles.filter(
      (role) =>
        role.id.toLowerCase().includes(keyword) ||
        role.name.toLowerCase().includes(keyword) ||
        role.description.toLowerCase().includes(keyword)
    );
  }, [roles, query]);

  const runtimeOptions: readonly PickOption<string>[] = React.useMemo(() => {
    const ids = new Map<string, string>();
    for (const runtime of runtimes) {
      ids.set(runtime.id, runtime.descriptor.brand?.name ?? runtime.id);
    }
    for (const fallback of ['claude', 'codex', 'antigravity', 'opencode', 'pi', 'dsh']) {
      if (!ids.has(fallback)) ids.set(fallback, fallback);
    }
    return [
      { value: '', label: '不指定（跟随当前会话默认）' },
      ...[...ids.entries()].map(([id, name]) => ({
        value: id,
        label: `${name} (${id})`
      }))
    ];
  }, [runtimes]);

  const activeValidation: ProfileValidation | null = validateResult
    ? { valid: validateResult.valid, issues: validateResult.issues }
    : compatibility;
  const compatibilityRuntime = draft.preferredRuntimeId;

  const startNew = (): void => {
    setIsNew(true);
    setSelectedId(null);
    setDraft(profileToDraft());
    setCompatibility(null);
    setValidateResult(null);
    setMobileDetailOpen(true);
  };

  const saveRole = async (): Promise<void> => {
    if (draft.id.trim().length === 0) {
      notice('请填写角色 ID', 'warn');
      return;
    }
    if (draft.name.trim().length === 0) {
      notice('请填写角色名称', 'warn');
      return;
    }
    if (draft.description.trim().length === 0) {
      notice('请填写角色简介', 'warn');
      return;
    }
    setSaving(true);
    try {
      const profile = draftToProfile(draft);
      const response = isNew
        ? await apiRequest<RoleUpsertResponse>('POST', '/api/roles', profile)
        : await apiRequest<RoleUpsertResponse>(
            'PUT',
            `/api/roles/${encodeURIComponent(profile.id)}`,
            profile
          );
      setRoles((previous) => {
        const exists = previous.some((role) => role.id === response.role.id);
        return exists
          ? previous.map((role) => (role.id === response.role.id ? response.role : role))
          : [...previous, response.role].sort((a, b) => a.id.localeCompare(b.id));
      });
      setSelectedId(response.role.id);
      setIsNew(false);
      setDraft(profileToDraft(response.role));
      setCompatibility(response.compatibility);
      setValidateResult(null);
      setMobileDetailOpen(true);
      notice('角色配置已保存', 'ok');
    } catch (error) {
      notice(errorMessage(error), 'bad');
    } finally {
      setSaving(false);
    }
  };

  const deleteRole = async (): Promise<void> => {
    if (isNew) {
      const first = roles[0];
      if (first) selectRole(first);
      else startNew();
      return;
    }
    if (!draft.id) return;
    const confirmed = await askConfirm({
      title: '删除角色',
      message: `确定删除角色「${draft.name || draft.id}」吗？`,
      confirmLabel: '删除',
      danger: true
    });
    if (!confirmed) return;
    try {
      await apiRequest('DELETE', `/api/roles/${encodeURIComponent(draft.id)}`);
      notice('角色已删除', 'ok');
      const remaining = roles.filter((role) => role.id !== draft.id);
      setRoles(remaining);
      if (remaining[0]) selectRole(remaining[0]);
      else startNew();
    } catch (error) {
      notice(errorMessage(error), 'bad');
    }
  };

  const toggleSkill = (slug: string): void => {
    setDraft((previous) => ({
      ...previous,
      skillSlugs: previous.skillSlugs.includes(slug)
        ? previous.skillSlugs.filter((entry) => entry !== slug)
        : [...previous.skillSlugs, slug]
    }));
  };

  const toggleMcp = (name: string): void => {
    setDraft((previous) => ({
      ...previous,
      mcpServerNames: previous.mcpServerNames.includes(name)
        ? previous.mcpServerNames.filter((entry) => entry !== name)
        : [...previous.mcpServerNames, name]
    }));
  };

  const avatarKeys = avatars.length > 0 ? avatars : PIXEL_AVATAR_OPTIONS.map((option) => option.key);

  return (
    <div className={`panel-split ${mobileDetailOpen ? 'mobile-detail-open' : ''}`}>
      <aside className="panel-shelf">
        <div className="shelf-head">
          <div className="shelf-title-row">
            <h1>智能体角色</h1>
            <button type="button" className="btn primary sm" onClick={startNew}>
              <Plus size={14} aria-hidden="true" />
              新建角色
            </button>
          </div>
          <SearchBox
            value={query}
            onChange={setQuery}
            placeholder="搜索角色 ID / 名称"
            ariaLabel="搜索角色"
          />
        </div>
        <div className="shelf-list">
          {loading ? (
            <Spinner label="读取角色配置…" />
          ) : filteredRoles.length === 0 ? (
            <EmptyState title="没有匹配的角色" hint="调整搜索关键词，或新建一个智能体角色。" />
          ) : (
            filteredRoles.map((role) => (
              <button
                key={role.id}
                type="button"
                className={`shelf-item ${!isNew && selectedId === role.id ? 'active' : ''}`}
                onClick={() => selectRole(role)}
              >
                <Avatar avatar={role.avatar} name={role.name} size={34} />
                <span className="shelf-item-main">
                  <span className="shelf-item-title">
                    <span>{role.name}</span>
                    {role.permissions?.mode === 'read-only' ? (
                      <span className="chip ok">
                        <ShieldCheck size={11} aria-hidden="true" />
                        只读
                      </span>
                    ) : null}
                  </span>
                  <span className="small muted truncate">{role.id}</span>
                  <span className="small muted truncate">{role.description}</span>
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
              <div className="row">
                <button
                  type="button"
                  className="btn ghost sm mobile-back"
                  onClick={() => {
                    setMobileDetailOpen(false);
                  }}
                >
                  ‹ 返回
                </button>
                <Avatar avatar={draft.avatar} name={draft.name || '新角色'} size={36} />
                <h2>{isNew ? '新建智能体角色' : draft.name || draft.id || '未选择角色'}</h2>
              </div>
              <div className="detail-subtitle">
                <Bot size={14} aria-hidden="true" />
                <span>单份角色配置在所有 CLI 运行时通用</span>
              </div>
            </div>
            <div className="detail-actions">
              <button
                type="button"
                className="btn primary"
                onClick={() => void saveRole()}
                disabled={saving}
              >
                <Save size={14} aria-hidden="true" />
                {saving ? '保存中…' : '保存角色'}
              </button>
              <button type="button" className="btn danger" onClick={() => void deleteRole()}>
                <Trash2 size={14} aria-hidden="true" />
                删除
              </button>
            </div>
          </div>
        </div>

        <div className="detail-body">
          <div className="card">
            <div className="form-grid">
              <div className="field">
                <label htmlFor="role-id">角色 ID</label>
                <input
                  id="role-id"
                  className="input mono"
                  value={draft.id}
                  disabled={!isNew}
                  placeholder="例如 custom-reviewer"
                  onChange={(event) => setDraft({ ...draft, id: event.target.value })}
                />
              </div>
              <div className="field">
                <label htmlFor="role-name">名称</label>
                <input
                  id="role-name"
                  className="input"
                  value={draft.name}
                  placeholder="例如 全栈开发"
                  onChange={(event) => setDraft({ ...draft, name: event.target.value })}
                />
              </div>
              <div className="field span-2">
                <label htmlFor="role-description">简介</label>
                <input
                  id="role-description"
                  className="input"
                  value={draft.description}
                  placeholder="说明此角色的职责边界"
                  onChange={(event) => setDraft({ ...draft, description: event.target.value })}
                />
              </div>
            </div>
          </div>

          <div className="card">
            <div className="card-title">像素角色头像（12 枚）</div>
            <div className="avatar-grid" role="group" aria-label="选择像素角色头像">
              {avatarKeys.map((avatarKey) => {
                const known = PIXEL_AVATAR_OPTIONS.find((option) => option.key === avatarKey);
                const shortKey = avatarKey.replace(/^pixel:/, '');
                return (
                  <button
                    key={avatarKey}
                    type="button"
                    className={`avatar-choice ${draft.avatar === avatarKey ? 'active' : ''}`}
                    aria-pressed={draft.avatar === avatarKey}
                    onClick={() => setDraft({ ...draft, avatar: avatarKey })}
                  >
                    <Avatar avatar={avatarKey} name={known?.label ?? shortKey} size={44} />
                    <span>{known?.label ?? shortKey}</span>
                    {draft.avatar === avatarKey ? (
                      <Check size={13} aria-hidden="true" />
                    ) : null}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="card">
            <div className="card-title">默认运行时与权限模式</div>
            <div className="form-grid">
              <div className="field">
                <label>默认运行时 preferredRuntimeId</label>
                <Pick
                  ariaLabel="默认运行时"
                  value={draft.preferredRuntimeId}
                  options={runtimeOptions}
                  onChange={(value) =>
                    setDraft({
                      ...draft,
                      preferredRuntimeId: value,
                      preferredModel: value === 'antigravity' && !draft.preferredModel ? 'gemini-4-neon' : draft.preferredModel
                    })
                  }
                />
              </div>
              <div className="field">
                <label htmlFor="role-model">首选模型 preferredModel</label>
                <input
                  id="role-model"
                  className="input mono"
                  value={draft.preferredModel}
                  placeholder="留空使用运行时默认模型"
                  onChange={(event) =>
                    setDraft({ ...draft, preferredModel: event.target.value })
                  }
                />
              </div>
              <div className="field">
                <label>权限模式 permissions.mode</label>
                <Pick
                  ariaLabel="权限模式"
                  value={draft.permissionMode}
                  options={PERMISSION_OPTIONS}
                  onChange={(value) => setDraft({ ...draft, permissionMode: value })}
                />
              </div>
              <div className="field">
                <label>原厂自动记忆 nativeAutoMemory</label>
                <div className="checkbox-row">
                  <input
                    id="role-auto-memory"
                    type="checkbox"
                    checked={draft.nativeAutoMemory === 'off'}
                    onChange={(event) =>
                      setDraft({
                        ...draft,
                        nativeAutoMemory: event.target.checked ? 'off' : 'inherit'
                      })
                    }
                  />
                  <label htmlFor="role-auto-memory">禁用原厂自动记忆（off）</label>
                </div>
              </div>
            </div>
            {draft.preferredRuntimeId === 'antigravity' ? (
              <div className="field-hint">
                提示：antigravity 需显式模型名（默认自动填充 gemini-4-neon），且不推荐用作只读审查席位，只读审查优先绑定 codex / pi / claude。
              </div>
            ) : null}
          </div>

          {compatibilityRuntime && activeValidation ? (
            <div
              className={`compat-banner ${activeValidation.valid ? 'ok' : 'bad'}`}
              role="status"
            >
              {activeValidation.valid ? (
                <Check size={15} aria-hidden="true" />
              ) : (
                <AlertTriangle size={15} aria-hidden="true" />
              )}
              <div>
                <strong>
                  {activeValidation.valid
                    ? `运行时兼容性预检通过（${compatibilityRuntime}）`
                    : `运行时兼容性预检发现 ${activeValidation.issues.length} 项问题（${compatibilityRuntime}）`}
                </strong>
                {activeValidation.issues.length > 0 ? (
                  <ul className="issue-list">
                    {activeValidation.issues.map((issue, index) => (
                      <li key={`${issue.code}-${index}`}>{issue.message}</li>
                    ))}
                  </ul>
                ) : null}
              </div>
            </div>
          ) : null}

          <div className="card">
            <div className="card-title">系统提示词</div>
            <div className="form-grid single">
              <div className="field">
                <label htmlFor="role-append-prompt">追加系统提示词 appendSystemPrompt</label>
                <textarea
                  id="role-append-prompt"
                  className="textarea"
                  value={draft.appendSystemPrompt}
                  placeholder="在 CLI 原生系统提示词后追加角色约定…"
                  onChange={(event) =>
                    setDraft({ ...draft, appendSystemPrompt: event.target.value })
                  }
                />
              </div>
              <div className="field">
                <label htmlFor="role-system-prompt">完整替换系统提示词 systemPrompt</label>
                <textarea
                  id="role-system-prompt"
                  className="textarea"
                  value={draft.systemPrompt}
                  placeholder="可选：完全替换底层 CLI 系统提示词（若运行时不支持，预检会提示）"
                  onChange={(event) => setDraft({ ...draft, systemPrompt: event.target.value })}
                />
              </div>
            </div>
          </div>

          <div className="card">
            <div className="card-title">挂载技能与 MCP 服务</div>
            <div className="field">
              <label>技能库 skillSlugs</label>
              {skills.length === 0 ? (
                <span className="field-hint">技能库为空，可在「技能库」面板创建或导入技能。</span>
              ) : (
                <div className="checkbox-list">
                  {skills.map((skill) => (
                    <label className="checkbox-row" key={skill.slug}>
                      <input
                        type="checkbox"
                        checked={draft.skillSlugs.includes(skill.slug)}
                        onChange={() => toggleSkill(skill.slug)}
                      />
                      <span>{skill.name}（{skill.slug}）</span>
                    </label>
                  ))}
                </div>
              )}
            </div>
            <div className="field">
              <label>MCP 服务 mcpServerNames</label>
              {mcps.length === 0 ? (
                <span className="field-hint">尚未登记 MCP 服务，可在「连接」面板添加。</span>
              ) : (
                <div className="checkbox-list">
                  {mcps.map((server) => (
                    <label className="checkbox-row" key={server.name}>
                      <input
                        type="checkbox"
                        checked={draft.mcpServerNames.includes(server.name)}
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
      </section>
    </div>
  );
}

export default RolesPanel;
