import { useEffect, useRef, useState } from 'react';
import { BookOpen, Boxes, Brain, FileText, PlugZap } from 'lucide-react';

import type { CredentialSummary, ResourceSummary, RoleSummary } from '../chat/types.js';
import { chatApi } from '../../shared/api/client.js';
import { ChatMarkdown } from '../chat/ChatMarkdown.js';
import {
  bumpObjectEditVersion,
  clearDraft,
  draftKey,
  readDraft,
  writeDraft
} from '../../app/objectDrafts.js';
import { beginObjectSave, completeObjectSave, isObjectSaving, useObjectSaving } from '../../app/objectSave.js';
import { ErrorNotice } from '../config/layout.js';
import { isManagedMemoryResource } from './resources/resourceRefs.js';
import { RoleResourcesPanel } from './resources/RoleResourcesPanel.js';

export type CapabilityView = 'instructions' | 'skills' | 'mcp' | 'memory';

const CAPABILITIES: readonly { readonly key: CapabilityView; readonly label: string; readonly icon: typeof FileText }[] = [
  { key: 'instructions', label: '指令', icon: FileText },
  { key: 'skills', label: 'Skills', icon: Boxes },
  { key: 'mcp', label: 'MCP', icon: PlugZap },
  { key: 'memory', label: '记忆', icon: Brain }
];

interface InstructionDraft {
  readonly instructions: string;
  readonly dirty: boolean;
}

interface RoleCapabilitiesProps {
  readonly role: RoleSummary;
  readonly resources: readonly ResourceSummary[];
  readonly resourcesError: string | null;
  readonly onReloadResources?: () => void;
  readonly credentials: readonly CredentialSummary[];
  readonly credentialsLoading?: boolean;
  readonly credentialsError?: string | null;
  readonly onChanged: (role: RoleSummary) => void;
  readonly onReload: () => void | Promise<RoleSummary | null>;
  readonly onOpenMemoryConnections?: () => void;
  readonly resourcesUnavailableReason?: string;
  readonly initialView?: CapabilityView;
}

export function RoleCapabilities({
  role,
  resources,
  resourcesError,
  onReloadResources,
  credentials = [],
  credentialsLoading = false,
  credentialsError = null,
  onChanged,
  onReload,
  onOpenMemoryConnections,
  resourcesUnavailableReason,
  initialView = 'instructions'
}: RoleCapabilitiesProps) {
  const [view, setView] = useState<CapabilityView>(initialView);
  useEffect(() => {
    setView(initialView);
  }, [initialView]);
  const [instructionMode, setInstructionMode] = useState<'edit' | 'preview'>('edit');
  const key = draftKey('role', role.roleId, 'capabilities');
  const stored = readDraft<InstructionDraft>(key);
  const [instructions, setInstructions] = useState(stored?.instructions ?? role.instructions);
  const [dirty, setDirty] = useState(stored?.dirty ?? false);
  const [localBusy, setLocalBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const latest = useRef(instructions);
  latest.current = instructions;
  const saving = useObjectSaving(key);
  const busy = localBusy || saving;

  useEffect(() => {
    const draft = readDraft<InstructionDraft>(key);
    if (draft) {
      setInstructions(draft.instructions);
      setDirty(draft.dirty);
      return;
    }
    setInstructions(role.instructions);
    setDirty(false);
  }, [key, role.instructions, role.revision]);

  const update = (next: string) => {
    bumpObjectEditVersion(key);
    // While a save is in flight the parent baseline may change on ACK; an edit
    // back to the old value is still a user intent and must keep its draft.
    const nextDirty = next !== role.instructions || isObjectSaving(key);
    setInstructions(next);
    setDirty(nextDirty);
    if (nextDirty) writeDraft(key, { instructions: next, dirty: true } satisfies InstructionDraft);
    else clearDraft(key);
  };

  const save = async () => {
    if (busy || !dirty) return;
    const token = beginObjectSave(key);
    if (token === null) {
      setError('保存正在进行中，请稍候。');
      return;
    }
    const submitted = instructions;
    let settled = false;
    setLocalBusy(true);
    setError(null);
    setNotice(null);
    try {
      const next = await chatApi.updateRole(role.roleId, role.revision, {
        instructions: submitted
      });
      onChanged(next);
      const settlement = completeObjectSave(token);
      settled = true;
      if (!settlement.editedSince) {
        setInstructions(next.instructions);
        setDirty(false);
        clearDraft(key);
        setNotice(`已保存修订 ${next.revision}。`);
      } else {
        const draft = readDraft<InstructionDraft>(key);
        const latestText = draft?.instructions ?? latest.current;
        const stillDirty = latestText !== next.instructions;
        setDirty(stillDirty);
        // Preserve an edit-back-to-old-value intent when the draft was not
        // present; never overwrite a draft owned by a newer instance.
        if (stillDirty && draft === undefined) {
          writeDraft(key, { instructions: latestText, dirty: true } satisfies InstructionDraft);
        }
        setNotice(`已保存提交时的指令（修订 ${next.revision}）；之后的编辑仍保留，未提交。`);
      }
    } catch (saveError) {
      if (!settled) completeObjectSave(token);
      setError(saveError instanceof Error ? saveError.message : String(saveError));
    } finally {
      setLocalBusy(false);
    }
  };

  const references = role.resources.map((ref) => ({
    ref,
    resource: resources.find((resource) => resource.resourceId === ref.resourceId)
  }));

  return (
    <div className="capabilities-layout">
      <nav className="capabilities-nav" aria-label="角色能力">
        {CAPABILITIES.map((item) => {
          const Icon = item.icon;
          return (
            <button
              key={item.key}
              type="button"
              aria-current={view === item.key ? 'page' : undefined}
              onClick={() => setView(item.key)}
            >
              <Icon size={15} aria-hidden="true" />
              <span>{item.label}</span>
              {item.key === 'skills' || item.key === 'mcp' || item.key === 'memory' ? (
                <small>{references.filter((entry) => kindMatches(item.key, entry.resource)).length}</small>
              ) : null}
            </button>
          );
        })}
      </nav>

      <div className="capabilities-pane">
        {view === 'instructions' ? (
          <>
            <div className="instruction-card">
              <header className="config-section__header">
                <div>
                  <h2>角色指令</h2>
                  <p>一个完整的 Catalog instructions 字段；保存会写入新修订，不影响共用运行配置。</p>
                </div>
              </header>
              {error ? (
                <ErrorNotice
                  message={error}
                  onRetry={onReload}
                  retryLabel="重新读取当前修订"
                />
              ) : null}
              {notice ? <p className="config-success" role="status">{notice}</p> : null}
              <div className="instruction-tool">
                <div className="instruction-card__toolbar">
                  <div className="segmented" role="group" aria-label="指令显示">
                    <button
                      type="button"
                      aria-pressed={instructionMode === 'edit'}
                      onClick={() => setInstructionMode('edit')}
                    >
                      编辑
                    </button>
                    <button
                      type="button"
                      aria-pressed={instructionMode === 'preview'}
                      onClick={() => setInstructionMode('preview')}
                    >
                      预览
                    </button>
                  </div>
                  <span className="config-char-count" role="status">
                    {instructions.length.toLocaleString()} / 100,000 字符
                  </span>
                </div>
                {instructionMode === 'edit' ? (
                  <label className="instruction-card__field">
                    <span className="sr-only">角色指令</span>
                    <textarea
                      value={instructions}
                      onChange={(event) => update(event.target.value)}
                      maxLength={100000}
                      spellCheck={false}
                      aria-label="角色指令"
                    />
                  </label>
                ) : (
                  <div className="instruction-card__preview" aria-label="指令预览">
                    {instructions.trim() === '' ? (
                      <p className="config-muted-block">还没有指令。保存空值会保留空指令，不会套用隐藏默认文案。</p>
                    ) : (
                      <ChatMarkdown source={instructions} />
                    )}
                  </div>
                )}
              </div>
            </div>
            <div className="config-actions">
              <button type="button" className="quiet-button" disabled={!dirty || busy} onClick={() => update(role.instructions)}>
                还原未保存修改
              </button>
              <button type="button" className="primary-button" disabled={!dirty || busy} onClick={() => void save()}>
                {busy ? '正在保存…' : '保存指令'}
              </button>
            </div>
          </>
        ) : (
          <RoleResourcesPanel
            view={view}
            role={role}
            resources={resources}
            resourcesError={resourcesError}
            {...(onReloadResources === undefined ? {} : { onReloadResources })}
            credentials={credentials}
            credentialsLoading={credentialsLoading}
            credentialsError={credentialsError}
            onRoleChanged={onChanged}
            onReloadRole={onReload}
            {...(onOpenMemoryConnections === undefined ? {} : { onOpenMemoryConnections })}
            {...(resourcesUnavailableReason === undefined
              ? {}
              : { unavailableReason: resourcesUnavailableReason })}
          />
        )}

        {view !== 'instructions' ? (
          <p className="config-footnote">
            <BookOpen size={13} aria-hidden="true" />
            {'Skill/MCP/记忆绑定固定精确修订；定义正文只在明确编辑时读取，保存不会启动或测试 Native。'}
          </p>
        ) : null}
      </div>
    </div>
  );
}

function kindMatches(view: CapabilityView, resource: ResourceSummary | undefined): boolean {
  if (view === 'skills') return resource?.kind === 'skill';
  if (view === 'mcp') return resource?.kind === 'mcp' && !isManagedMemoryResource(resource);
  if (view === 'memory') return resource !== undefined && isManagedMemoryResource(resource);
  return false;
}
