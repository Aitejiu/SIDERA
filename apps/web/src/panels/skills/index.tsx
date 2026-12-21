import * as React from 'react';
import { apiFetch, apiRequest, errorMessage } from '../../shared/api';
import type {
  AgentProfile,
  AuthMode,
  RolesResponse,
  SkillDetailResponse,
  SkillEntry,
  SkillListResponse,
  SkillUpdateItem,
  SkillUpdateJob,
  SkillUpdatesResponse
} from '../../shared/types';
import { askConfirm, notice } from '../../shared/ui';
import { AssetInstanceBar } from '../../shared/federation/AssetInstanceBar';
import { AssetDistributePopover } from '../../shared/federation/AssetDistributePopover';
import { SkillBatchAssignModal } from './SkillBatchAssignModal';
import { SkillBatchUpdateModal } from './SkillBatchUpdateModal';
import { SkillDetailPane } from './SkillDetailPane';
import { SkillDiscoverModal } from './SkillDiscoverModal';
import { SkillsShelf } from './SkillsShelf';
import {
  NEW_SKILL_TEMPLATE,
  parseSkillFrontmatter,
  stripFrontmatter,
  syncSkillFrontmatter,
  type SkillFormFields
} from './skillHelpers';

export interface SkillsPanelProps {
  readonly authMode: AuthMode;
}

function initialFormFields(markdown: string): SkillFormFields {
  const parsed = parseSkillFrontmatter(markdown);
  return {
    name: parsed.name,
    description: parsed.description,
    body: parsed.body
  };
}

function mergeJobs(
  previous: readonly SkillUpdateJob[],
  incoming: readonly SkillUpdateJob[]
): readonly SkillUpdateJob[] {
  const map = new Map<string, SkillUpdateJob>();
  for (const job of previous) map.set(job.id, job);
  for (const job of incoming) map.set(job.id, job);
  return [...map.values()]
    .sort((a, b) => b.queuedAt.localeCompare(a.queuedAt))
    .slice(0, 30);
}

export function SkillsPanel(props: SkillsPanelProps): React.ReactElement {
  const [skills, setSkills] = React.useState<SkillEntry[]>([]);
  const [profiles, setProfiles] = React.useState<readonly AgentProfile[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [query, setQuery] = React.useState('');
  const [selectedSlug, setSelectedSlug] = React.useState<string | null>(null);
  const [skillMeta, setSkillMeta] = React.useState<SkillEntry | null>(null);
  const [isNew, setIsNew] = React.useState(false);
  const [slugInput, setSlugInput] = React.useState('');
  const [content, setContent] = React.useState('');
  const [formFields, setFormFields] = React.useState<SkillFormFields>(() =>
    initialFormFields(NEW_SKILL_TEMPLATE)
  );
  const [editorTab, setEditorTab] = React.useState<'edit' | 'preview'>('edit');
  const [saving, setSaving] = React.useState(false);
  const [mobileDetailOpen, setMobileDetailOpen] = React.useState(false);
  const [selectedProfileIds, setSelectedProfileIds] = React.useState<string[]>([]);
  const [selectedSlugs, setSelectedSlugs] = React.useState<string[]>([]);
  const [updateItems, setUpdateItems] = React.useState<Record<string, SkillUpdateItem>>({});
  const [jobs, setJobs] = React.useState<readonly SkillUpdateJob[]>([]);
  const [checkingUpdates, setCheckingUpdates] = React.useState(false);
  const [updateBusySlug, setUpdateBusySlug] = React.useState<string | null>(null);
  const [batchBusy, setBatchBusy] = React.useState(false);
  const [discoverOpen, setDiscoverOpen] = React.useState(false);
  const [batchAssignOpen, setBatchAssignOpen] = React.useState(false);
  const [batchUpdateOpen, setBatchUpdateOpen] = React.useState(false);

  const loadSkills = React.useCallback(async (): Promise<void> => {
    setLoading(true);
    try {
      const response = await apiFetch<SkillListResponse>('/api/skills');
      setSkills(Array.isArray(response?.skills) ? response.skills : []);
    } catch (error) {
      notice(errorMessage(error), 'bad');
    } finally {
      setLoading(false);
    }
  }, []);

  const fetchUpdates = React.useCallback(
    async (refresh: boolean, silent = false): Promise<void> => {
      if (!silent) setCheckingUpdates(true);
      try {
        const response = await apiFetch<SkillUpdatesResponse>(
          `/api/skills/updates?refresh=${refresh ? 1 : 0}`
        );
        if (response && typeof response.items === 'object' && response.items !== null) {
          setUpdateItems(response.items);
        }
        if (Array.isArray(response?.jobs)) {
          setJobs((previous) => mergeJobs(previous, response.jobs));
        }
      } catch (error) {
        if (!silent) notice(errorMessage(error), 'bad');
      } finally {
        if (!silent) setCheckingUpdates(false);
      }
    },
    []
  );

  React.useEffect(() => {
    void loadSkills();
    void fetchUpdates(false, true);
    void (async () => {
      try {
        const response = await apiFetch<RolesResponse>('/api/roles');
        if (Array.isArray(response?.roles)) setProfiles(response.roles);
      } catch {
        // Role list is best-effort for assignment selectors.
      }
    })();
  }, [loadSkills, fetchUpdates]);

  const activeJobSignature = jobs
    .filter((job) => job.status === 'queued' || job.status === 'running')
    .map((job) => `${job.id}:${job.status}`)
    .join('|');
  React.useEffect(() => {
    if (activeJobSignature.length === 0) return;
    const timer = setTimeout(() => {
      void fetchUpdates(false, true);
    }, 450);
    return () => clearTimeout(timer);
  }, [activeJobSignature, fetchUpdates]);

  const loadDetail = async (slug: string): Promise<void> => {
    try {
      const detail = await apiFetch<SkillDetailResponse>(
        `/api/skills/${encodeURIComponent(slug)}`
      );
      if (detail?.skill) setSkillMeta(detail.skill);
      const markdown = typeof detail?.content === 'string' ? detail.content : '';
      setContent(markdown);
      setFormFields(initialFormFields(markdown));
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
    setSelectedProfileIds([]);
    setMobileDetailOpen(true);
    void loadDetail(skill.slug);
  };

  const startNew = (): void => {
    setSelectedSlug(null);
    setSkillMeta(null);
    setIsNew(true);
    setSlugInput('');
    setContent(NEW_SKILL_TEMPLATE);
    setFormFields(initialFormFields(NEW_SKILL_TEMPLATE));
    setSelectedProfileIds([]);
    setEditorTab('edit');
    setMobileDetailOpen(true);
  };

  const applyFormFields = (patch: Partial<SkillFormFields>): void => {
    setFormFields((previous) => {
      const next = { ...previous, ...patch };
      setContent((current) => syncSkillFrontmatter(current, next));
      return next;
    });
  };

  const handleContentChange = (value: string): void => {
    setContent(value);
    const parsed = parseSkillFrontmatter(value);
    setFormFields((previous) => ({
      name: parsed.name || previous.name,
      description: parsed.description || previous.description,
      body: parsed.body
    }));
  };

  const saveSkill = async (): Promise<void> => {
    if (content.trim().length === 0) {
      notice('SKILL.md 内容不能为空', 'warn');
      return;
    }
    setSaving(true);
    try {
      const payload: Record<string, unknown> = {
        content,
        name: formFields.name || parseSkillFrontmatter(content).name,
        description: formFields.description || parseSkillFrontmatter(content).description,
        body: formFields.body || stripFrontmatter(content),
        ...(selectedProfileIds.length > 0
          ? { assignToProfileIds: selectedProfileIds }
          : {})
      };
      if (isNew && slugInput.trim().length > 0) payload.slug = slugInput.trim();
      const response = isNew
        ? await apiRequest<{ readonly skill: SkillEntry }>('POST', '/api/skills', payload)
        : await apiRequest<{ readonly skill: SkillEntry }>(
            'PUT',
            `/api/skills/${encodeURIComponent(selectedSlug ?? '')}`,
            payload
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

  const toggleProfile = (profileId: string): void => {
    setSelectedProfileIds((previous) =>
      previous.includes(profileId)
        ? previous.filter((entry) => entry !== profileId)
        : [...previous, profileId]
    );
  };

  const toggleSelectSlug = (slug: string): void => {
    setSelectedSlugs((previous) =>
      previous.includes(slug) ? previous.filter((entry) => entry !== slug) : [...previous, slug]
    );
  };

  const updateableSlugs = React.useMemo(
    () =>
      Object.keys(updateItems)
        .filter((slug) => {
          const item = updateItems[slug];
          return item
            ? item.updateAvailable &&
                item.canOneClickUpdate !== false &&
                item.channel !== 'local_created'
            : false;
        })
        .sort(),
    [updateItems]
  );

  const runSingleUpdate = async (slug: string): Promise<void> => {
    setUpdateBusySlug(slug);
    try {
      const response = await apiRequest<{
        readonly job?: SkillUpdateJob;
        readonly jobs?: readonly SkillUpdateJob[];
      }>('POST', `/api/skills/${encodeURIComponent(slug)}/update`, {});
      const incoming = [
        ...(Array.isArray(response?.jobs) ? response.jobs : []),
        ...(response?.job ? [response.job] : [])
      ];
      if (incoming.length > 0) setJobs((previous) => mergeJobs(previous, incoming));
      notice(`已提交技能「${slug}」更新任务`, 'info');
      void fetchUpdates(false, true);
    } catch (error) {
      notice(errorMessage(error), 'bad');
    } finally {
      setUpdateBusySlug(null);
    }
  };

  const confirmBatchUpdate = async (): Promise<void> => {
    if (updateableSlugs.length === 0) return;
    setBatchBusy(true);
    try {
      const response = await apiRequest<{ readonly jobs?: readonly SkillUpdateJob[] }>(
        'POST',
        '/api/skills/updates/batch',
        { slugs: updateableSlugs }
      );
      if (Array.isArray(response?.jobs)) {
        setJobs((previous) => mergeJobs(previous, response.jobs!));
      }
      setBatchUpdateOpen(false);
      notice(`已提交 ${updateableSlugs.length} 个技能的批量更新任务`, 'ok');
      void fetchUpdates(false, true);
    } catch (error) {
      notice(errorMessage(error), 'bad');
    } finally {
      setBatchBusy(false);
    }
  };

  const handleCheckUpdates = (): void => {
    void fetchUpdates(true).then(() => {
      notice('已完成 4 渠道技能来源与版本检查', 'ok');
    });
  };

  const handleImported = async (imported: readonly SkillEntry[]): Promise<void> => {
    await loadSkills();
    if (imported.length > 0) {
      void fetchUpdates(false, true);
    }
  };

  const hasSelection = isNew || selectedSlug !== null;
  const selectedUpdateItem = selectedSlug ? (updateItems[selectedSlug] ?? null) : null;

  return (
    <>
      <div className={`panel-split ${mobileDetailOpen ? 'mobile-detail-open' : ''}`}>
        <SkillsShelf
          skills={skills}
          loading={loading}
          query={query}
          onQueryChange={setQuery}
          selectedSlug={selectedSlug}
          isNew={isNew}
          onSelect={selectSkill}
          onNew={startNew}
          onOpenDiscovery={() => setDiscoverOpen(true)}
          checkingUpdates={checkingUpdates}
          onCheckUpdates={handleCheckUpdates}
          updateableCount={updateableSlugs.length}
          onOpenBatchUpdate={() => {
            if (updateableSlugs.length > 0) setBatchUpdateOpen(true);
          }}
          updateItems={updateItems}
          selectedSlugs={selectedSlugs}
          onToggleSelect={toggleSelectSlug}
          onOpenBatchAssign={() => setBatchAssignOpen(true)}
        />

        <SkillDetailPane
          skillMeta={skillMeta}
          isNew={isNew}
          selectedSlug={selectedSlug}
          hasSelection={hasSelection}
          saving={saving}
          checkingUpdates={checkingUpdates}
          jobs={jobs}
          selectedUpdateItem={selectedUpdateItem}
          updateBusySlug={updateBusySlug}
          slugInput={slugInput}
          content={content}
          formFields={formFields}
          editorTab={editorTab}
          profiles={profiles}
          selectedProfileIds={selectedProfileIds}
          onMobileBack={() => setMobileDetailOpen(false)}
          onSave={() => void saveSkill()}
          onDelete={() => void deleteSkill()}
          onSingleUpdate={(slug) => void runSingleUpdate(slug)}
          onSlugChange={setSlugInput}
          onContentChange={handleContentChange}
          onNameChange={(name) => applyFormFields({ name })}
          onDescriptionChange={(description) => applyFormFields({ description })}
          onEditorTabChange={setEditorTab}
          onToggleProfile={toggleProfile}
          federationBar={
            !isNew && selectedSlug ? (
              <span className="row wrap">
                <AssetInstanceBar kind="skill" id={selectedSlug} />
                <AssetDistributePopover
                  kind="skill"
                  id={selectedSlug}
                  label={skillMeta?.name ?? selectedSlug}
                />
              </span>
            ) : null
          }
        />
      </div>

      <SkillDiscoverModal
        open={discoverOpen}
        authMode={props.authMode}
        profiles={profiles}
        onClose={() => setDiscoverOpen(false)}
        onImported={handleImported}
      />
      <SkillBatchAssignModal
        open={batchAssignOpen}
        slugs={selectedSlugs}
        profiles={profiles}
        onClose={() => setBatchAssignOpen(false)}
        onAssigned={() => {
          setSelectedSlugs([]);
          void loadSkills();
        }}
      />
      <SkillBatchUpdateModal
        open={batchUpdateOpen}
        slugs={updateableSlugs}
        items={updateItems}
        busy={batchBusy}
        onClose={() => setBatchUpdateOpen(false)}
        onConfirm={() => void confirmBatchUpdate()}
      />
    </>
  );
}

export default SkillsPanel;
