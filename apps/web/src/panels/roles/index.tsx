import * as React from 'react';
import { apiFetch, apiRequest, errorMessage } from '../../shared/api';
import type {
  AgentProfile,
  McpListResponse,
  ProfileValidation,
  RoleAiDraft,
  RolePresetTemplate,
  RolePromoteResponse,
  RoleUpsertResponse,
  RoleValidateResponse,
  RolesResponse,
  RuntimeOverviewEntry,
  RuntimesListResponse,
  SkillListResponse
} from '../../shared/types';
import { askConfirm, notice, type PickOption } from '../../shared/ui';
import { AssetInstanceBar } from '../../shared/federation/AssetInstanceBar';
import { AssetDistributePopover } from '../../shared/federation/AssetDistributePopover';
import { RoleDetailHeader } from './RoleDetailHeader';
import { RoleEditorPane } from './RoleEditorPane';
import { RolesShelf } from './RolesShelf';
import { emitOpenRoleChat, emitStartChatWithRole } from './roleEvents';
import { useRoleRecentChats } from './useRoleRecentChats';
import {
  PIXEL_AVATAR_OPTIONS,
  draftToProfile,
  normalizePresets,
  presetToDraft,
  profileToDraft,
  type ProfileDraft
} from './roleTemplates';

export interface RolesPanelProps {
  readonly prefill?: {
    readonly runtimeId?: string;
    readonly model?: string;
    readonly nonce: number;
  } | null;
}

let lastAppliedRolePrefillNonce = 0;

export function RolesPanel(props: RolesPanelProps = {}): React.ReactElement {
  const [roles, setRoles] = React.useState<AgentProfile[]>([]);
  const [avatars, setAvatars] = React.useState<readonly string[]>(
    PIXEL_AVATAR_OPTIONS.map((option) => option.key)
  );
  const [presets, setPresets] = React.useState<readonly RolePresetTemplate[]>(() =>
    normalizePresets(undefined)
  );
  const [skills, setSkills] = React.useState<
    readonly { readonly slug: string; readonly name: string; readonly description?: string }[]
  >([]);
  const [mcps, setMcps] = React.useState<
    readonly { readonly name: string; readonly transport: string }[]
  >([]);
  const [runtimes, setRuntimes] = React.useState<readonly RuntimeOverviewEntry[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [query, setQuery] = React.useState('');
  const [selectedId, setSelectedId] = React.useState<string | null>(null);
  const [mobileDetailOpen, setMobileDetailOpen] = React.useState(false);
  const [isNew, setIsNew] = React.useState(false);
  const [draft, setDraft] = React.useState<ProfileDraft>(() => profileToDraft());
  const [compatibility, setCompatibility] = React.useState<ProfileValidation | null>(null);
  const [validateResult, setValidateResult] = React.useState<RoleValidateResponse | null>(null);
  const [compatFallbackNote, setCompatFallbackNote] = React.useState<string | null>(null);
  const [saving, setSaving] = React.useState(false);
  const [creationMode, setCreationMode] = React.useState<'quick' | 'ai'>('quick');
  const [showEphemeral, setShowEphemeral] = React.useState(false);
  const [promotingId, setPromotingId] = React.useState<string | null>(null);
  const pendingPrefillAtMountRef = React.useRef(
    props.prefill != null && props.prefill.nonce > lastAppliedRolePrefillNonce
  );

  const loadSkills = React.useCallback(async (): Promise<void> => {
    try {
      const response = await apiFetch<SkillListResponse>('/api/skills');
      if (Array.isArray(response?.skills)) {
        setSkills(
          response.skills.map((skill) => ({
            slug: skill.slug,
            name: skill.name,
            description: skill.description
          }))
        );
      }
    } catch {
      // Skill catalog is best-effort; inline import still works.
    }
  }, []);

  const selectRole = React.useCallback((profile: AgentProfile, openDetail = true): void => {
    setSelectedId(profile.id);
    setIsNew(false);
    setDraft(profileToDraft(profile));
    setCompatibility(null);
    setValidateResult(null);
    setCompatFallbackNote(null);
    if (openDetail) setMobileDetailOpen(true);
  }, []);

  const loadRoles = React.useCallback(
    async (preferredId?: string | null): Promise<void> => {
      setLoading(true);
      try {
        const response = await apiFetch<RolesResponse>('/api/roles');
        const loadedRoles = Array.isArray(response?.roles) ? response.roles : [];
        setRoles(loadedRoles);
        if (Array.isArray(response?.avatars) && response.avatars.length > 0) {
          setAvatars(response.avatars);
        }
        setPresets(normalizePresets(response?.presets));
        if (pendingPrefillAtMountRef.current) {
          pendingPrefillAtMountRef.current = false;
          return;
        }
        const targetId =
          preferredId ??
          (loadedRoles.find((role) => role.id === 'assistant')?.id ??
            loadedRoles.find((role) => !role.ephemeral)?.id ??
            loadedRoles[0]?.id ??
            null);
        if (targetId) {
          const target =
            loadedRoles.find((role) => role.id === targetId) ?? loadedRoles[0];
          if (target) selectRole(target, false);
        }
      } catch (error) {
        notice(errorMessage(error), 'bad');
      } finally {
        setLoading(false);
      }
    },
    [selectRole]
  );

  React.useEffect(() => {
    void loadRoles();
    void loadSkills();
    void (async () => {
      const [mcpsResult, runtimesResult] = await Promise.allSettled([
        apiFetch<McpListResponse>('/api/connections/mcps'),
        apiFetch<RuntimesListResponse>('/api/runtimes')
      ]);
      if (mcpsResult.status === 'fulfilled' && Array.isArray(mcpsResult.value?.mcps)) {
        setMcps(
          mcpsResult.value.mcps.map((server) => ({
            name: server.name,
            transport: server.transport
          }))
        );
      }
      if (
        runtimesResult.status === 'fulfilled' &&
        Array.isArray(runtimesResult.value?.runtimes)
      ) {
        setRuntimes(runtimesResult.value.runtimes);
      }
    })();
  }, [loadRoles, loadSkills]);

  const startNew = React.useCallback((runtimeId?: string, model?: string): void => {
    setIsNew(true);
    setSelectedId(null);
    setCreationMode('quick');
    setDraft({
      ...profileToDraft(),
      ...(runtimeId ? { preferredRuntimeId: runtimeId } : {}),
      ...(model ? { preferredModel: model } : {}),
      studioAuthority: false
    });
    setCompatibility(null);
    setValidateResult(null);
    setCompatFallbackNote(null);
    setMobileDetailOpen(true);
  }, []);

  React.useEffect(() => {
    if (!props.prefill || props.prefill.nonce <= lastAppliedRolePrefillNonce) return;
    lastAppliedRolePrefillNonce = props.prefill.nonce;
    startNew(props.prefill.runtimeId, props.prefill.model);
  }, [props.prefill, startNew]);

  useRoleRecentChats(roles, selectedId, setRoles);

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
    draft.nativeAutoMemory,
    draft.studioAuthority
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
          if (cancelled) return;
          if (!response || typeof response.valid !== 'boolean') {
            setValidateResult(null);
            return;
          }
          setValidateResult(response);
          const issues = Array.isArray(response.issues) ? response.issues : [];
          const permissionIssue = issues.find(
            (issue) => issue.code === 'unsupported_read_only' || issue.field === 'permissions.mode'
          );
          if (permissionIssue && draft.permissionMode !== '') {
            setDraft((previous) =>
              previous.permissionMode === '' ? previous : { ...previous, permissionMode: '' }
            );
            setCompatFallbackNote(
              `当前运行时 ${draft.preferredRuntimeId} 暂不支持所选权限模式，已自动温和回退为继承默认权限。`
            );
          }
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

  const runtimeOptions: readonly PickOption<string>[] = React.useMemo(() => {
    const ids = new Map<string, string>();
    for (const runtime of runtimes) {
      ids.set(runtime.id, runtime.descriptor.brand?.name ?? runtime.id);
    }
    for (const fallback of ['claude', 'codex', 'antigravity', 'opencode', 'pi', 'dsh', 'muse']) {
      if (!ids.has(fallback)) ids.set(fallback, fallback);
    }
    return [
      { value: '', label: '不指定（跟随当前会话默认）' },
      ...[...ids.entries()].map(([id, name]) => ({ value: id, label: `${name} (${id})` }))
    ];
  }, [runtimes]);

  const activeValidation: ProfileValidation | null = validateResult
    ? { valid: validateResult.valid, issues: validateResult.issues ?? [] }
    : compatibility;
  const selectedRole = selectedId ? roles.find((role) => role.id === selectedId) ?? null : null;

  const applyPreset = (preset: RolePresetTemplate): void => {
    setDraft(presetToDraft(preset));
    setCompatibility(null);
    setValidateResult(null);
    setCompatFallbackNote(null);
    notice(`已套用「${preset.name}」协作模板，可继续微调`, 'info');
  };

  const applyAiDraft = (aiDraft: RoleAiDraft): void => {
    setDraft((previous) => ({
      ...previous,
      id: aiDraft.id || previous.id,
      name: aiDraft.name || previous.name,
      description: aiDraft.description || previous.description,
      avatar: aiDraft.avatar ?? previous.avatar,
      appendSystemPrompt: aiDraft.appendSystemPrompt ?? previous.appendSystemPrompt,
      permissionMode: aiDraft.permissions?.mode ?? previous.permissionMode,
      studioAuthority: false
    }));
    setIsNew(true);
    setCreationMode('quick');
    setCompatibility(null);
    setValidateResult(null);
    setCompatFallbackNote(null);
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
      const existing = roles.find((role) => role.id === response.role.id);
      const savedRole: AgentProfile = {
        ...response.role,
        studioAuthority: response.role.studioAuthority ?? profile.studioAuthority,
        recentChats: response.role.recentChats ?? existing?.recentChats ?? []
      };
      setRoles((previous) => {
        const exists = previous.some((role) => role.id === savedRole.id);
        return exists
          ? previous.map((role) => (role.id === savedRole.id ? savedRole : role))
          : [...previous, savedRole].sort((a, b) => a.id.localeCompare(b.id));
      });
      setSelectedId(savedRole.id);
      setIsNew(false);
      setDraft(profileToDraft(savedRole));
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
      const first = roles.find((role) => !role.ephemeral) ?? roles[0];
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

  const promoteRole = async (role: AgentProfile): Promise<void> => {
    setPromotingId(role.id);
    try {
      const response = await apiRequest<RolePromoteResponse>(
        'POST',
        `/api/roles/${encodeURIComponent(role.id)}/promote`,
        {}
      );
      const promoted: AgentProfile = {
        ...role,
        ...(response.role ?? {}),
        ephemeral: null
      };
      setRoles((previous) =>
        previous.map((entry) => (entry.id === role.id ? promoted : entry))
      );
      if (selectedId === role.id) setDraft(profileToDraft(promoted));
      notice(`「${role.name}」已转为常驻智能体`, 'ok');
    } catch (error) {
      notice(errorMessage(error), 'bad');
    } finally {
      setPromotingId(null);
    }
  };

  return (
    <div className={`panel-split role-studio ${mobileDetailOpen ? 'mobile-detail-open' : ''}`}>
      <RolesShelf
        roles={roles}
        loading={loading}
        query={query}
        onQueryChange={setQuery}
        selectedId={selectedId}
        isNew={isNew}
        showEphemeral={showEphemeral}
        onToggleEphemeral={() => setShowEphemeral((previous) => !previous)}
        onSelect={(role) => selectRole(role)}
        onNew={() => startNew()}
        onPromote={(role) => void promoteRole(role)}
        promotingId={promotingId}
      />

      <section className="panel-detail">
        <RoleDetailHeader
          avatar={draft.avatar}
          title={isNew ? '新建智能体角色' : draft.name || draft.id || '未选择角色'}
          saving={saving}
          onMobileBack={() => setMobileDetailOpen(false)}
          onSave={() => void saveRole()}
          onDelete={() => void deleteRole()}
          federationBar={
            !isNew && selectedId ? (
              <span className="row wrap">
                <AssetInstanceBar kind="role" id={selectedId} />
                <AssetDistributePopover
                  kind="role"
                  id={selectedId}
                  label={draft.name || selectedId}
                />
              </span>
            ) : null
          }
        />

        <RoleEditorPane
          draft={draft}
          isNew={isNew}
          creationMode={creationMode}
          presets={presets}
          avatars={avatars}
          runtimeOptions={runtimeOptions}
          activeValidation={activeValidation}
          compatFallbackNote={compatFallbackNote}
          skills={skills}
          mcps={mcps}
          selectedRole={selectedRole}
          loading={loading}
          onCreationModeChange={setCreationMode}
          onDraftChange={(patch) => setDraft((previous) => ({ ...previous, ...patch }))}
          onApplyPreset={applyPreset}
          onApplyAiDraft={applyAiDraft}
          onSkillsRefresh={loadSkills}
          onOpenChat={emitOpenRoleChat}
          onStartChat={emitStartChatWithRole}
        />
      </section>
    </div>
  );
}

export default RolesPanel;
