import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, Sparkles, Tag, X } from 'lucide-react';

import type {
  ChatProjectRef,
  ChatSummary,
  ExecutionPermissionMode,
  ModelSelection,
  ResourceSummary,
  RoleSummary,
  RuntimeConfigSummary,
  RuntimeInstallation,
  RuntimeNativeStatus,
  ThinkingSelection
} from './types.js';
import { missingLabel } from '../config/format.js';
import { ActorAvatar } from '../roles/ActorAvatar.js';
import { formatEffortLabel } from '../roles/RuntimeModelSelectors.js';
import { RuntimeBrandIcon } from '../runtimes/RuntimeBrandIcon.js';
import { runtimeDisplayName } from '../runtimes/runtimeCatalog.js';
import {
  PermissionModeMenu,
  resolveSupportedPermissionModes
} from './PermissionModeMenu.js';
import { WorkspaceDirectoryPicker } from './WorkspaceDirectoryPicker.js';
import { ChatComposer } from './ChatComposer.js';
import { cleanChatTaskTitle, formatChatTaskTitle } from './chatOverview.js';
import { useVerifiedMountedSkills } from './useVerifiedMountedSkills.js';
import { parseShellCommandInput } from './chatRecords.js';
import {
  collectWorkspaceMentionTree,
  mergeWorkspaceMentionCandidates,
  type WorkspaceMentionCandidate
} from './atMentions.js';
import { useFileDropZone, FileDropOverlay } from './FileDropOverlay.js';
import {
  clearChatDraft,
  clearNewChatDraftMeta,
  isChatDraftPersisted,
  loadChatDraft,
  loadNewChatDraftMeta,
  saveNewChatDraftMeta,
  subscribeChatDraft,
  updateChatDraft,
  type ChatDraftAttachment,
  type ChatNewDraftMeta,
  type ChatPastedTextBlock
} from './draft.js';
import {
  deleteAttachmentBlob,
  getAttachmentBlob,
  putAttachmentBlob
} from './attachmentStorage.js';
import { chatApi, withCreateChatTitleSource } from '../../shared/api/client.js';
import { readRecentWorkspaces, recordRecentWorkspace } from './recentWorkspaces.js';
import { hasOpenOverlay } from '../../shared/ui/overlayStack.js';

export const NEW_CHAT_DRAFT_KEY = '__new__';

export interface ChatDraftHeroProps {
  readonly roles: readonly RoleSummary[];
  readonly configs?: readonly RuntimeConfigSummary[];
  readonly runtimes?: readonly RuntimeInstallation[];
  readonly resources?: readonly ResourceSummary[];
  readonly runtimeStatuses?: Readonly<Record<string, RuntimeNativeStatus>>;
  readonly initialRoleId?: string;
  readonly initialDirectory?: string;
  readonly initialTopic?: string;
  readonly initialSubtopic?: string;
  readonly focusNonce?: number;
  readonly loading: boolean;
  readonly error: string | null;
  readonly recentDirectories?: readonly string[];
  readonly runtimePreferences?: Readonly<Record<string, string>>;
  readonly canCancel?: boolean;
  readonly onOpenCreateRole?: () => void;
  readonly onQuickStartWithRuntime?: (runtime: RuntimeInstallation) => Promise<void> | void;
  readonly onCreated: (chat: ChatSummary, notice?: string) => void;
  readonly onCancel: () => void;
}

const GENERIC_PROMPTS = [
  '帮我分析这个问题的关键点与可行方案',
  '把这段内容整理成清晰要点清单',
  '用通俗语言解释一个复杂概念',
  '帮我写一段简洁准确的产品说明'
] as const;

const CODE_PROMPTS = [
  '梳理仓库架构与核心模块',
  '排查当前未提交改动与潜在风险',
  '定位并修复测试失败',
  '为这个功能补一组测试'
] as const;

function firstInstructionTitleSource(text: string): string {
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    if (line.trim().startsWith('>')) continue;
    const cleaned = line
      .replace(/^\s*\[Skill:[^\]]+\]\s*/i, '')
      .replace(/^\s*>\s?/, '')
      .trim();
    if (cleaned !== '') return cleaned;
  }
  return '';
}

export function deriveInitialTitle(
  text: string,
  attachments: readonly ChatDraftAttachment[],
  roleName: string
): string {
  const rawBody = firstInstructionTitleSource(text).replace(/\s+/g, ' ').trim();
  const cleaned = cleanChatTaskTitle(text);
  if (cleaned !== '') return formatChatTaskTitle(rawBody, cleaned, 36);
  const filename = attachments[0]?.filename?.trim();
  if (filename !== undefined && filename !== '') {
    return formatChatTaskTitle(filename, filename, 36);
  }
  const name = roleName.trim();
  const fallback = name === '' ? '新对话' : name;
  return formatChatTaskTitle(fallback, fallback, 36);
}

function attachmentContentType(file: File): string {
  const lower = file.name.toLowerCase();
  if (lower.endsWith('.png') && (file.type === '' || file.type === 'image/png')) {
    return 'image/png';
  }
  if (lower.endsWith('.md')) return 'text/markdown; charset=utf-8';
  if (lower.endsWith('.txt')) return 'text/plain; charset=utf-8';
  return file.type || 'application/octet-stream';
}

async function blobSha256(blob: Blob): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function canAutoFocusComposer(heroRoot: HTMLElement | null): boolean {
  if (hasOpenOverlay()) return false;
  const active = document.activeElement;
  if (active === null || active === document.body || active === document.documentElement) {
    return true;
  }
  if (heroRoot !== null && heroRoot.contains(active)) return false;
  if (
    active instanceof HTMLInputElement ||
    active instanceof HTMLTextAreaElement ||
    (active instanceof HTMLElement && active.isContentEditable)
  ) {
    return false;
  }
  return true;
}

export function ChatDraftHero({
  roles,
  configs = [],
  runtimes = [],
  resources = [],
  runtimeStatuses = {},
  initialRoleId,
  initialDirectory,
  initialTopic,
  initialSubtopic,
  focusNonce,
  loading,
  error,
  recentDirectories,
  runtimePreferences = {},
  canCancel = true,
  onOpenCreateRole,
  onQuickStartWithRuntime,
  onCreated,
  onCancel
}: ChatDraftHeroProps) {
  const available = useMemo(
    () => roles.filter((role) => !role.archived && role.runnable),
    [roles]
  );
  const storedMeta = useMemo(() => loadNewChatDraftMeta(), []);
  const requestedRole = initialRoleId === undefined
    ? undefined
    : roles.find((role) => role.roleId === initialRoleId);
  const initialBlocked =
    initialRoleId !== undefined &&
    requestedRole !== undefined &&
    (requestedRole.archived || !requestedRole.runnable);
  const [roleId, setRoleId] = useState<string>(() => {
    if (initialBlocked) return '';
    if (initialRoleId !== undefined && available.some((role) => role.roleId === initialRoleId)) {
      return initialRoleId;
    }
    if (storedMeta.roleId !== undefined && available.some((role) => role.roleId === storedMeta.roleId)) {
      return storedMeta.roleId;
    }
    return available[0]?.roleId ?? '';
  });
  const [directory, setDirectory] = useState<string | undefined>(
    initialDirectory ?? storedMeta.directory
  );
  const [draftTopic, setDraftTopic] = useState<string>(() => initialTopic?.trim() ?? '');
  const [draftSubtopic, setDraftSubtopic] = useState<string>(() => initialSubtopic?.trim() ?? '');
  const [permissionOverride, setPermissionOverride] = useState<ExecutionPermissionMode | null>(
    storedMeta.permissionMode ?? null
  );
  const [modelOverride, setModelOverride] = useState<ModelSelection | undefined>(
    storedMeta.model
  );
  const [thinkingOverride, setThinkingOverride] = useState<ThinkingSelection | undefined>(
    storedMeta.thinking
  );
  const [draftText, setDraftText] = useState(() => loadChatDraft(NEW_CHAT_DRAFT_KEY).text);
  const [draftRefs, setDraftRefs] = useState<readonly ChatProjectRef[]>(
    () => loadChatDraft(NEW_CHAT_DRAFT_KEY).projectRefs
  );
  const [draftAttachments, setDraftAttachments] = useState<readonly ChatDraftAttachment[]>(
    () => loadChatDraft(NEW_CHAT_DRAFT_KEY).attachments
  );
  const [mentionCandidates, setMentionCandidates] = useState<
    readonly WorkspaceMentionCandidate[] | undefined
  >(undefined);
  const [mentionLoading, setMentionLoading] = useState(false);
  const [mentionRefreshToken, setMentionRefreshToken] = useState(0);
  const mentionSeqRef = useRef(0);
  const requestMentionCandidates = useCallback(() => {
    setMentionRefreshToken((current) => current + 1);
  }, []);

  useEffect(() => {
    if (directory === undefined || directory.trim() === '') {
      setMentionCandidates(undefined);
      setMentionLoading(false);
      return;
    }
    const seq = ++mentionSeqRef.current;
    const controller = new AbortController();
    setMentionLoading(true);
    void (async () => {
      try {
        await collectWorkspaceMentionTree({
          fetchTree: async (dirPath, signal) => {
            const result = await chatApi.getDirectoryWorkspaceTree(
              directory,
              dirPath,
              signal
            );
            return result.entries;
          },
          signal: controller.signal,
          onUpdate: (map) => {
            if (controller.signal.aborted || seq !== mentionSeqRef.current) return;
            setMentionCandidates(mergeWorkspaceMentionCandidates([], map));
          }
        });
        if (!controller.signal.aborted && seq === mentionSeqRef.current) {
          setMentionCandidates((current) => current ?? []);
        }
      } catch {
        if (!controller.signal.aborted && seq === mentionSeqRef.current) {
          setMentionCandidates([]);
        }
      } finally {
        if (!controller.signal.aborted && seq === mentionSeqRef.current) {
          setMentionLoading(false);
        }
      }
    })();
    return () => {
      controller.abort();
    };
  }, [directory, mentionRefreshToken]);
  const [draftPastedBlocks, setDraftPastedBlocks] = useState<
    readonly ChatPastedTextBlock[]
  >(() => loadChatDraft(NEW_CHAT_DRAFT_KEY).pastedBlocks ?? []);
  const [draftUnsaved, setDraftUnsaved] = useState(
    () => !isChatDraftPersisted(NEW_CHAT_DRAFT_KEY)
  );
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [quickStartBusy, setQuickStartBusy] = useState(false);
  const [quickStartError, setQuickStartError] = useState<string | null>(null);
  const [modelOpenSignal, setModelOpenSignal] = useState(0);
  const [composerResetSignal, setComposerResetSignal] = useState(0);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const appliedInitialRoleIdRef = useRef<string | undefined>(undefined);
  const appliedInitialDirectoryRef = useRef<string | undefined>(initialDirectory);
  const previousInitialRoleIdRef = useRef<string | undefined>(initialRoleId);
  const previousFocusNonceRef = useRef<number | undefined>(
    focusNonce !== undefined && focusNonce > 0 ? 0 : focusNonce
  );
  const autoFocusedRef = useRef(false);
  const heroRef = useRef<HTMLElement>(null);

  useEffect(() => {
    const listener = (chatId: string) => {
      if (chatId !== NEW_CHAT_DRAFT_KEY) return;
      const draft = loadChatDraft(NEW_CHAT_DRAFT_KEY);
      setDraftText(draft.text);
      setDraftRefs(draft.projectRefs);
      setDraftAttachments(draft.attachments);
      setDraftPastedBlocks(draft.pastedBlocks ?? []);
      setDraftUnsaved(!isChatDraftPersisted(NEW_CHAT_DRAFT_KEY));
    };
    return subscribeChatDraft(listener);
  }, []);

  useEffect(() => {
    const initialRoleChanged = previousInitialRoleIdRef.current !== initialRoleId;
    previousInitialRoleIdRef.current = initialRoleId;
    if (initialRoleChanged) autoFocusedRef.current = false;
    if (initialRoleId === undefined) appliedInitialRoleIdRef.current = undefined;
    if (initialBlocked) return;
    const initialAvailable =
      initialRoleId !== undefined &&
      available.some((role) => role.roleId === initialRoleId);
    const intentChanged = initialRoleId !== appliedInitialRoleIdRef.current;
    if (
      initialAvailable &&
      (intentChanged || !available.some((role) => role.roleId === roleId))
    ) {
      appliedInitialRoleIdRef.current = initialRoleId;
      setRoleId(initialRoleId);
      return;
    }
    if (available.some((role) => role.roleId === roleId)) return;
    setRoleId(available[0]?.roleId ?? '');
  }, [available, initialBlocked, initialRoleId, roleId]);

  useEffect(() => {
    if (initialDirectory !== undefined) {
      setDirectory(initialDirectory);
    }
  }, [initialDirectory, focusNonce]);

  useEffect(() => {
    setDraftTopic(initialTopic?.trim() ?? '');
  }, [initialTopic, focusNonce]);

  useEffect(() => {
    setDraftSubtopic(initialSubtopic?.trim() ?? '');
  }, [initialSubtopic, focusNonce]);

  const selectedRole = available.find((role) => role.roleId === roleId);
  const selectedConfig = useMemo(
    () => configs.find((item) => item.runtimeConfigId === selectedRole?.runtimeConfigId),
    [configs, selectedRole?.runtimeConfigId]
  );
  const selectedRuntime = useMemo(
    () =>
      selectedConfig?.runtimeId
        ? runtimes.find((item) => item.runtimeId === selectedConfig.runtimeId)
        : undefined,
    [runtimes, selectedConfig?.runtimeId]
  );
  const runtimeSupportsMountedSkills = useMemo(() => {
    if (
      selectedRole === undefined ||
      selectedRole.archived ||
      !selectedRole.runnable ||
      selectedRuntime === undefined
    ) {
      return false;
    }
    const resourcesCap = selectedRuntime.capabilities.resources;
    if (resourcesCap?.status !== 'supported') return false;
    const constraints = resourcesCap.constraints ?? {};
    if (constraints.mcpServerCredentialsRefused === true) return false;
    if (constraints.appendSystemPromptRefused === true) return false;
    return (
      Array.isArray(constraints.mcpTransports) && constraints.mcpTransports.includes('http')
    );
  }, [selectedRole, selectedRuntime]);
  const { skills: mountedSkills, ready: mountedSkillsReady } = useVerifiedMountedSkills({
    role: selectedRole,
    resources,
    runtimeSupportsMountedSkills,
    runtimeResolved: selectedConfig !== undefined && selectedRuntime !== undefined
  });

  const supportedModes = useMemo(
    () => resolveSupportedPermissionModes(selectedRuntime),
    [selectedRuntime]
  );
  const roleDefaultPermissionMode: ExecutionPermissionMode =
    selectedRole?.permissionMode ?? 'full-access';
  const effectivePermissionMode: ExecutionPermissionMode =
    permissionOverride ?? roleDefaultPermissionMode;
  const roleDefaultModel =
    selectedRole?.model ?? selectedConfig?.model ?? selectedConfig?.nativeDefaults?.model;
  const roleDefaultThinking =
    selectedRole?.thinking?.variant ??
    selectedConfig?.thinking?.variant ??
    selectedConfig?.nativeDefaults?.thinking?.variant;
  const effectiveModel = modelOverride ?? roleDefaultModel;
  const effectiveThinking = thinkingOverride?.variant ?? roleDefaultThinking;
  const nativeModels =
    selectedRuntime === undefined
      ? []
      : runtimeStatuses[selectedRuntime.runtimeId]?.models ?? [];
  const runtimeName = selectedRuntime
    ? runtimeDisplayName(selectedRuntime.kind, selectedRuntime.brand)
    : selectedConfig?.name;
  const modelLabel = effectiveModel
    ? `${effectiveModel.providerId} / ${effectiveModel.modelId}${
        effectiveModel.variant ? ` · ${effectiveModel.variant}` : ''
      }`
    : '默认模型';
  const compactModelLabel = effectiveModel
    ? `${effectiveModel.modelId}${effectiveModel.variant ? ` · ${effectiveModel.variant}` : ''}`
    : '默认模型';
  const thinkingLabel = effectiveThinking
    ? `思考：${formatEffortLabel(effectiveThinking)}`
    : '思考：默认';
  const nativeModel = effectiveModel === undefined
    ? undefined
    : nativeModels.find(
        (model) =>
          model.providerId === effectiveModel.providerId &&
          model.modelId === effectiveModel.modelId
      );
  const executionCapability = selectedRuntime?.capabilities.execution;
  const imageInputUnsupported =
    (executionCapability?.status === 'supported' &&
      executionCapability.constraints?.images !== true) ||
    (nativeModel?.input !== undefined && !nativeModel.input.includes('image'));
  const hasImageAttachment = draftAttachments.some((attachment) =>
    attachment.contentType.startsWith('image/')
  );
  const imageBlockReason =
    hasImageAttachment && imageInputUnsupported
      ? '当前所选运行时或模型不支持图片输入，请先移除图片附件或切换到支持视觉的运行时/模型后再发送。'
      : null;

  const blockedRole = requestedRole !== undefined && (requestedRole.archived || !requestedRole.runnable)
    ? requestedRole
    : undefined;

  const persistMeta = useCallback((patch: ChatNewDraftMeta) => {
    const current = loadNewChatDraftMeta();
    saveNewChatDraftMeta({
      ...current,
      ...patch
    });
  }, []);

  useEffect(() => {
    if (initialDirectory === appliedInitialDirectoryRef.current) return;
    appliedInitialDirectoryRef.current = initialDirectory;
    autoFocusedRef.current = false;
    setDirectory(initialDirectory);
    const current = loadNewChatDraftMeta();
    if (initialDirectory === undefined) {
      const next = { ...current };
      delete (next as { directory?: string }).directory;
      saveNewChatDraftMeta(next);
    } else {
      saveNewChatDraftMeta({ ...current, directory: initialDirectory });
    }
  }, [initialDirectory]);

  useEffect(() => {
    if (focusNonce === previousFocusNonceRef.current) return;
    previousFocusNonceRef.current = focusNonce;
    autoFocusedRef.current = false;
    setComposerResetSignal((current) => current + 1);
    const latest = loadChatDraft(NEW_CHAT_DRAFT_KEY);
    const trimmedDraft = latest.text.trim();
    if (
      (trimmedDraft === '/' || trimmedDraft === '@') &&
      latest.projectRefs.length === 0 &&
      latest.attachments.length === 0 &&
      (latest.pastedBlocks?.length ?? 0) === 0
    ) {
      const cleared = updateChatDraft(NEW_CHAT_DRAFT_KEY, '');
      setDraftText(cleared.text);
      setDraftUnsaved(!isChatDraftPersisted(NEW_CHAT_DRAFT_KEY));
    }
  }, [focusNonce]);

  useEffect(() => {
    if (composerRef.current !== null && document.activeElement === composerRef.current) {
      autoFocusedRef.current = true;
    }
    if (autoFocusedRef.current) return;
    const composerDisabled = sending || loading || roleId === '' || available.length === 0;
    if (composerDisabled || !canAutoFocusComposer(heroRef.current)) return;
    const frame = window.requestAnimationFrame(() => {
      const composer = composerRef.current;
      if (
        composer === null ||
        composer.disabled ||
        !canAutoFocusComposer(heroRef.current)
      ) {
        return;
      }
      composer.focus();
      if (document.activeElement === composer) autoFocusedRef.current = true;
    });
    return () => window.cancelAnimationFrame(frame);
  }, [
    available.length,
    directory,
    focusNonce,
    initialDirectory,
    initialRoleId,
    loading,
    roleId,
    sending
  ]);

  const updateDraftText = (value: string) => {
    const stored = updateChatDraft(NEW_CHAT_DRAFT_KEY, value);
    setDraftText(stored.text);
    setDraftUnsaved(!isChatDraftPersisted(NEW_CHAT_DRAFT_KEY));
  };

  const updateDraftRefs = (refs: readonly ChatProjectRef[]) => {
    const latest = loadChatDraft(NEW_CHAT_DRAFT_KEY);
    const stored = updateChatDraft(NEW_CHAT_DRAFT_KEY, latest.text, refs);
    setDraftRefs(stored.projectRefs);
    setDraftUnsaved(!isChatDraftPersisted(NEW_CHAT_DRAFT_KEY));
  };

  const updateDraftPastedBlocks = (blocks: readonly ChatPastedTextBlock[]) => {
    const latest = loadChatDraft(NEW_CHAT_DRAFT_KEY);
    const stored = updateChatDraft(
      NEW_CHAT_DRAFT_KEY,
      latest.text,
      undefined,
      undefined,
      undefined,
      undefined,
      blocks
    );
    setDraftPastedBlocks(stored.pastedBlocks ?? []);
    setDraftUnsaved(!isChatDraftPersisted(NEW_CHAT_DRAFT_KEY));
  };

  const applyModelEffort = (patch: {
    readonly model?: ModelSelection | null;
    readonly thinking?: ThinkingSelection | null;
  }) => {
    const nextModel =
      patch.model === undefined ? modelOverride : patch.model ?? undefined;
    const roleModelForTarget = roleDefaultModel;
    const targetModel = nextModel ?? roleModelForTarget;
    const targetNative =
      targetModel === undefined
        ? undefined
        : nativeModels.find(
            (model) =>
              model.providerId === targetModel.providerId &&
              model.modelId === targetModel.modelId
          );
    let nextThinking: ThinkingSelection | undefined =
      patch.thinking === undefined
        ? thinkingOverride
        : patch.thinking ?? undefined;
    if (patch.model !== undefined && nextThinking !== undefined && targetNative !== undefined) {
      const supported = new Set(targetNative.efforts ?? []);
      if (targetNative.defaultEffort !== undefined) supported.add(targetNative.defaultEffort);
      if (!supported.has(nextThinking.variant)) {
        nextThinking =
          targetNative.defaultEffort !== undefined
            ? { variant: targetNative.defaultEffort }
            : undefined;
      }
    }
    setModelOverride(nextModel);
    setThinkingOverride(nextThinking);
    const current = loadNewChatDraftMeta();
    const nextMeta: ChatNewDraftMeta = { ...current };
    if (patch.model !== undefined) {
      if (patch.model === null) delete (nextMeta as { model?: ModelSelection }).model;
      else (nextMeta as { model?: ModelSelection }).model = patch.model;
    }
    if (nextThinking === undefined) {
      delete (nextMeta as { thinking?: ThinkingSelection }).thinking;
    } else {
      (nextMeta as { thinking?: ThinkingSelection }).thinking = nextThinking;
    }
    saveNewChatDraftMeta(nextMeta);
  };


  const storeAttachments = (next: readonly ChatDraftAttachment[]) => {
    const stored = updateChatDraft(
      NEW_CHAT_DRAFT_KEY,
      loadChatDraft(NEW_CHAT_DRAFT_KEY).text,
      loadChatDraft(NEW_CHAT_DRAFT_KEY).projectRefs,
      0,
      next
    );
    setDraftAttachments(stored.attachments);
    setDraftUnsaved(!isChatDraftPersisted(NEW_CHAT_DRAFT_KEY));
  };

  const addFiles = async (files: readonly File[]) => {
    const current = loadChatDraft(NEW_CHAT_DRAFT_KEY).attachments;
    const selected = files.slice(0, Math.max(0, 10 - current.length));
    if (selected.length < files.length) {
      setSendError('每条输入最多 10 个附件；多余文件未加入。');
    }
    if (selected.length === 0) return;
    const entries = selected.map((file) => {
      const clientUploadId = crypto.randomUUID();
      return {
        file,
        attachment: {
          clientUploadId,
          filename: file.name,
          contentType: attachmentContentType(file),
          sizeBytes: file.size,
          status: 'uploading' as const
        } satisfies ChatDraftAttachment
      };
    });
    storeAttachments([...current, ...entries.map((entry) => entry.attachment)]);
    for (const entry of entries) {
      const stored = await putAttachmentBlob(
        NEW_CHAT_DRAFT_KEY,
        entry.attachment.clientUploadId,
        entry.file
      );
      const latest = loadChatDraft(NEW_CHAT_DRAFT_KEY).attachments;
      if (
        !latest.some(
          (attachment) => attachment.clientUploadId === entry.attachment.clientUploadId
        )
      ) {
        continue;
      }
      if (!stored) {
        storeAttachments(
          latest.map((attachment) =>
            attachment.clientUploadId === entry.attachment.clientUploadId
              ? {
                  ...attachment,
                  status: 'local-error' as const,
                  error: '浏览器未能保存附件原文件。'
                }
              : attachment
          )
        );
        setSendError('浏览器未能保存附件原文件；请检查存储空间或重新选择。');
        continue;
      }
      let sha256: string | undefined;
      try {
        sha256 = await blobSha256(entry.file);
      } catch {
        sha256 = undefined;
      }
      storeAttachments(
        loadChatDraft(NEW_CHAT_DRAFT_KEY).attachments.map((attachment) =>
          attachment.clientUploadId === entry.attachment.clientUploadId
            ? {
                ...attachment,
                status: 'ready' as const,
                ...(sha256 === undefined ? {} : { sha256 })
              }
            : attachment
        )
      );
    }
  };

  const removeAttachment = (clientUploadId: string) => {
    storeAttachments(
      loadChatDraft(NEW_CHAT_DRAFT_KEY).attachments.filter(
        (attachment) => attachment.clientUploadId !== clientUploadId
      )
    );
    void deleteAttachmentBlob(NEW_CHAT_DRAFT_KEY, clientUploadId);
  };

  const checkAttachment = async (attachment: ChatDraftAttachment) => {
    const blob = await getAttachmentBlob(NEW_CHAT_DRAFT_KEY, attachment.clientUploadId);
    const current = loadChatDraft(NEW_CHAT_DRAFT_KEY).attachments;
    if (!current.some((entry) => entry.clientUploadId === attachment.clientUploadId)) return;
    storeAttachments(
      current.map((entry) =>
        entry.clientUploadId === attachment.clientUploadId
          ? blob === undefined
            ? {
                ...entry,
                status: 'local-error' as const,
                error: '浏览器已没有该附件的原文件；请移除后重新选择。'
              }
            : { ...entry, status: 'ready' as const, error: undefined }
          : entry
      )
    );
  };

  const retryAttachment = async (attachment: ChatDraftAttachment) => {
    await checkAttachment(attachment);
  };

  const fileDrop = useFileDropZone(!sending, addFiles);

  const selectRole = (nextRoleId: string) => {
    appliedInitialRoleIdRef.current = initialRoleId;
    setRoleId(nextRoleId);
    setPermissionOverride(null);
    setModelOverride(undefined);
    setThinkingOverride(undefined);
    const current = loadNewChatDraftMeta();
    const next: ChatNewDraftMeta = { ...current, roleId: nextRoleId };
    delete (next as { permissionMode?: ExecutionPermissionMode }).permissionMode;
    delete (next as { model?: ModelSelection }).model;
    delete (next as { thinking?: ThinkingSelection }).thinking;
    saveNewChatDraftMeta(next);
  };

  const selectDirectory = (nextDirectory: string) => {
    setDirectory(nextDirectory);
    recordRecentWorkspace(nextDirectory);
    persistMeta({ directory: nextDirectory });
  };

  const clearDirectory = () => {
    setDirectory(undefined);
    const next = { ...loadNewChatDraftMeta() };
    delete (next as { directory?: string }).directory;
    saveNewChatDraftMeta(next);
  };

  const changePermissionMode = (mode: ExecutionPermissionMode | null) => {
    setPermissionOverride(mode);
    if (mode === null || mode === roleDefaultPermissionMode) {
      const next = { ...loadNewChatDraftMeta() };
      delete (next as { permissionMode?: ExecutionPermissionMode }).permissionMode;
      saveNewChatDraftMeta(next);
    } else {
      persistMeta({ permissionMode: mode });
    }
  };

  const quickPrompts = directory === undefined ? GENERIC_PROMPTS : CODE_PROMPTS;

  const send = async (text: string, refs: readonly ChatProjectRef[]): Promise<boolean> => {
    if (sending) return false;
    if (selectedRole === undefined) {
      setSendError('请先选择一个可用智能体。');
      return false;
    }
    const shellCommand = parseShellCommandInput(text);
    if (shellCommand !== null) {
      if (refs.length > 0 || draftAttachments.length > 0 || draftPastedBlocks.length > 0) {
        setSendError('本机命令 `!` 不能附带附件或文件引用，请先移除后再运行。');
        return false;
      }
      if (directory === undefined || directory.trim() === '') {
        setSendError('请先为对话绑定工作区目录，再使用 `!` 运行本机命令。');
        return false;
      }
      setSending(true);
      setSendError(null);
      let created: ChatSummary;
      const trimmedTopic = draftTopic.trim();
      const trimmedSubtopic = draftSubtopic.trim();
      try {
        created = await withCreateChatTitleSource('auto_initial', () =>
          chatApi.createChat({
            roleId: selectedRole.roleId,
            title: `! ${shellCommand}`.slice(0, 28),
            directory,
            ...(trimmedTopic === '' ? {} : { topic: trimmedTopic }),
            ...(trimmedSubtopic === '' ? {} : { subtopic: trimmedSubtopic }),
            ...(permissionOverride === null || permissionOverride === roleDefaultPermissionMode
              ? {}
              : { permissionMode: permissionOverride })
          })
        );
      } catch (error) {
        setSendError(`创建会话失败：${errorMessage(error)}。草稿已保留。`);
        setSending(false);
        return false;
      }
      try {
        const metaNow = loadNewChatDraftMeta();
        if (metaNow.model !== undefined || metaNow.thinking !== undefined) {
          created = await chatApi.updateSettings(created.chatId, {
            expectedRevision: created.revision,
            ...(metaNow.model === undefined ? {} : { model: metaNow.model }),
            ...(metaNow.thinking === undefined ? {} : { thinking: metaNow.thinking })
          });
        }
        await chatApi.runShellCommand(created.chatId, {
          commandId: crypto.randomUUID(),
          command: shellCommand
        });
        clearChatDraft(NEW_CHAT_DRAFT_KEY);
        clearNewChatDraftMeta();
        setDraftText('');
        setDraftRefs([]);
        setDraftAttachments([]);
        setDraftPastedBlocks([]);
        onCreated(created);
        return true;
      } catch (error) {
        clearChatDraft(NEW_CHAT_DRAFT_KEY);
        clearNewChatDraftMeta();
        setDraftText('');
        setDraftRefs([]);
        setDraftAttachments([]);
        setDraftPastedBlocks([]);
        onCreated(
          created,
          `本机命令执行失败：${errorMessage(error)}。已进入新会话，可在其中重试。`
        );
        return false;
      } finally {
        setSending(false);
      }
    }
    if (draftAttachments.some((attachment) => attachment.status !== 'ready')) {
      setSendError('附件尚未准备好；请等待上传完成或移除异常附件后再发送。');
      return false;
    }
    if (imageBlockReason !== null) {
      setSendError(imageBlockReason);
      return false;
    }
    const draft = loadChatDraft(NEW_CHAT_DRAFT_KEY);
    const attachments = draft.attachments;
    const titleSource = firstInstructionTitleSource(draft.text) !== '' ? draft.text : text;
    const title = deriveInitialTitle(titleSource, attachments, selectedRole.name);
    setSending(true);
    setSendError(null);
    const trimmedTopic = draftTopic.trim();
    const trimmedSubtopic = draftSubtopic.trim();
    let created: ChatSummary | undefined;
    try {
      created = await withCreateChatTitleSource('auto_initial', () =>
        chatApi.createChat({
          roleId: selectedRole.roleId,
          title,
          ...(directory === undefined ? {} : { directory }),
          ...(trimmedTopic === '' ? {} : { topic: trimmedTopic }),
          ...(trimmedSubtopic === '' ? {} : { subtopic: trimmedSubtopic }),
          ...(permissionOverride === null || permissionOverride === roleDefaultPermissionMode
            ? {}
            : { permissionMode: permissionOverride })
        })
      );
    } catch (error) {
      setSendError(`创建会话失败：${errorMessage(error)}。草稿已保留。`);
      setSending(false);
      return false;
    }
    const chatId = created.chatId;
    const uploaded = new Map<string, string>();
    try {
      const metaNow = loadNewChatDraftMeta();
      if (metaNow.model !== undefined || metaNow.thinking !== undefined) {
        created = await chatApi.updateSettings(chatId, {
          expectedRevision: created.revision,
          ...(metaNow.model === undefined ? {} : { model: metaNow.model }),
          ...(metaNow.thinking === undefined ? {} : { thinking: metaNow.thinking })
        });
      }
      for (const attachment of attachments) {
        const blob = await getAttachmentBlob(NEW_CHAT_DRAFT_KEY, attachment.clientUploadId);
        if (blob === undefined) {
          throw new Error(`附件「${attachment.filename}」的本地原文件不可用。`);
        }
        const receipt = await chatApi.uploadAttachment(chatId, {
          clientUploadId: attachment.clientUploadId,
          filename: attachment.filename,
          blob
        });
        if (
          receipt.chatId !== chatId ||
          receipt.clientUploadId !== attachment.clientUploadId ||
          (attachment.sha256 !== undefined && receipt.sha256 !== attachment.sha256)
        ) {
          throw new Error(`附件「${attachment.filename}」的上传回执不一致。`);
        }
        uploaded.set(attachment.clientUploadId, receipt.attachmentId);
      }
      const receipt = await chatApi.submitInput(chatId, {
        inputId: crypto.randomUUID(),
        kind: 'message',
        text,
        ...(refs.length === 0 ? {} : { projectRefs: refs }),
        ...(uploaded.size === 0 ? {} : { attachmentIds: [...uploaded.values()] })
      });
      if (receipt.status !== 'accepted' && receipt.status !== 'duplicate') {
        throw new Error(
          receipt.reasonCode ? `消息未受理：${receipt.reasonCode}` : '消息未受理。'
        );
      }
      clearChatDraft(NEW_CHAT_DRAFT_KEY);
      clearNewChatDraftMeta();
      setDraftText('');
      setDraftRefs([]);
      setDraftAttachments([]);
      setDraftPastedBlocks([]);
      for (const attachment of attachments) {
        await deleteAttachmentBlob(NEW_CHAT_DRAFT_KEY, attachment.clientUploadId);
      }
      onCreated(created);
      return true;
    } catch (error) {
      // The chat exists; migrate the draft so nothing is lost and the user can
      // resend from the conversation view.
      const migrated = attachments.map((attachment) => {
        const attachmentId = uploaded.get(attachment.clientUploadId);
        return attachmentId === undefined
          ? {
              ...attachment,
              status: 'unknown' as const,
              error: '尚未上传到该会话，请核对或重试。'
            }
          : { ...attachment, status: 'ready' as const, attachmentId, error: undefined };
      });
      updateChatDraft(
        chatId,
        draft.text,
        refs,
        0,
        migrated,
        undefined,
        draft.pastedBlocks ?? []
      );
      for (const attachment of attachments) {
        if (uploaded.has(attachment.clientUploadId)) {
          if (attachment.contentType.startsWith('image/')) {
            const blob = await getAttachmentBlob(
              NEW_CHAT_DRAFT_KEY,
              attachment.clientUploadId
            );
            if (blob !== undefined) {
              await putAttachmentBlob(chatId, attachment.clientUploadId, blob);
            }
          }
          await deleteAttachmentBlob(NEW_CHAT_DRAFT_KEY, attachment.clientUploadId);
          continue;
        }
        const blob = await getAttachmentBlob(NEW_CHAT_DRAFT_KEY, attachment.clientUploadId);
        if (blob !== undefined) {
          await putAttachmentBlob(chatId, attachment.clientUploadId, blob);
          await deleteAttachmentBlob(NEW_CHAT_DRAFT_KEY, attachment.clientUploadId);
        }
      }
      clearChatDraft(NEW_CHAT_DRAFT_KEY);
      clearNewChatDraftMeta();
      setSendError(`会话已创建，但首条消息未发送成功：${errorMessage(error)}。草稿已迁移到该会话。`);
      onCreated(
        created,
        `会话已创建，但首条消息未发送成功：${errorMessage(error)}。草稿已迁移到该会话，可直接重发。`
      );
      return false;
    } finally {
      setSending(false);
    }
  };

  const quickStartCandidates = useMemo(() => {
    const score = (runtime: RuntimeInstallation): number => {
      const preferred = runtimePreferences[runtime.kind] === runtime.runtimeId;
      const status = runtimeStatuses[runtime.runtimeId];
      const authReady = status?.auth?.status === 'present';
      const hasModels = (status?.models.length ?? 0) > 0;
      return (preferred ? 4 : 0) + (authReady ? 2 : 0) + (hasModels ? 1 : 0);
    };
    const byKind = new Map<string, RuntimeInstallation>();
    for (const runtime of runtimes) {
      if (runtime.capabilities?.execution?.status !== 'supported') continue;
      const existing = byKind.get(runtime.kind);
      if (existing === undefined || score(runtime) > score(existing)) {
        byKind.set(runtime.kind, runtime);
      }
    }
    return [...byKind.values()].sort((left, right) => score(right) - score(left));
  }, [runtimePreferences, runtimes, runtimeStatuses]);

  const startWithRuntime = async (runtime: RuntimeInstallation) => {
    if (quickStartBusy || onQuickStartWithRuntime === undefined) return;
    setQuickStartBusy(true);
    setQuickStartError(null);
    try {
      await onQuickStartWithRuntime(runtime);
    } catch (quickStartFailure) {
      setQuickStartError(
        quickStartFailure instanceof Error
          ? quickStartFailure.message
          : String(quickStartFailure)
      );
    } finally {
      setQuickStartBusy(false);
    }
  };

  if (loading) {
    return (
      <section className="chat-draft-hero" aria-label="新建对话">
        <p className="muted">正在读取智能体…</p>
      </section>
    );
  }

  if (error !== null) {
    return (
      <section className="chat-draft-hero" aria-label="新建对话">
        <div className="notice notice-error" role="alert">
          <AlertCircle size={16} aria-hidden="true" />
          <span>{error}</span>
        </div>
      </section>
    );
  }

  if (available.length === 0) {
    const recommended = quickStartCandidates[0];
    return (
      <section className="chat-draft-hero" aria-label="新建对话">
        {blockedRole !== undefined ? (
          <div className="notice notice-warn chat-draft-hero__blocked" role="status">
            <strong>「{blockedRole.name || blockedRole.roleId}」暂时不能开始聊天。</strong>
            <p>
              {blockedRole.archived
                ? '该智能体已归档。'
                : `配置不完整：${[
                    ...new Set(
                      blockedRole.missing.map((missing) => missingLabel(missing, resources))
                    )
                  ].join('、') || '未提供原因'}。请先在智能体设置中补齐并保存。`}
            </p>
          </div>
        ) : null}
        <div className="chat-draft-hero__empty">
          <strong>没有可用智能体。</strong>
          <p>智能体尚未创建、已归档或运行环境未就绪。你可以直接用本机已就绪的 CLI 开始。</p>
          {recommended !== undefined && onQuickStartWithRuntime !== undefined ? (
            <div className="chat-draft-hero__quick-start" role="group" aria-label="快速开始">
              <button
                type="button"
                className="primary-button"
                disabled={quickStartBusy}
                onClick={() => void startWithRuntime(recommended)}
              >
                {quickStartBusy
                  ? '正在准备…'
                  : `使用 ${runtimeDisplayName(recommended.kind, recommended.brand)} 立即开始`}
              </button>
              {quickStartCandidates.length > 1 ? (
                <div className="chat-draft-hero__quick-start-more">
                  {quickStartCandidates.slice(1).map((runtime) => (
                    <button
                      key={runtime.runtimeId}
                      type="button"
                      className="quiet-button"
                      disabled={quickStartBusy}
                      onClick={() => void startWithRuntime(runtime)}
                    >
                      使用 {runtimeDisplayName(runtime.kind, runtime.brand)}
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}
          {quickStartError !== null ? (
            <p className="form-error" role="alert">
              {quickStartError}
            </p>
          ) : null}
          <div className="chat-draft-hero__empty-actions">
            {onOpenCreateRole !== undefined ? (
              <button type="button" className="quiet-button" onClick={onOpenCreateRole}>
                自定义新建智能体…
              </button>
            ) : null}
            {canCancel ? (
              <button type="button" className="quiet-button" onClick={onCancel}>
                返回
              </button>
            ) : null}
          </div>
        </div>
      </section>
    );
  }

  return (
    <section
      ref={heroRef}
      className="chat-draft-hero"
      aria-labelledby="chat-draft-heading"
      {...fileDrop.handlers}
    >
      {fileDrop.active ? <FileDropOverlay /> : null}
      <div className="chat-draft-hero__stage">
        {blockedRole !== undefined ? (
          <div className="notice notice-warn chat-draft-hero__blocked" role="status">
            <strong>「{blockedRole.name || blockedRole.roleId}」暂时不能开始聊天。</strong>
            <p>
              {blockedRole.archived
                ? '该智能体已归档。'
                : `配置不完整：${[
                    ...new Set(
                      blockedRole.missing.map((missing) => missingLabel(missing, resources))
                    )
                  ].join('、') || '未提供原因'}。请先在智能体设置中补齐并保存。`}
            </p>
          </div>
        ) : null}

        <div className="chat-draft-hero__card">
          <div className="chat-draft-hero__avatar">
            {selectedRole !== undefined ? (
              selectedRole.avatar !== undefined && selectedRole.avatar.trim() !== '' ? (
                <ActorAvatar name={selectedRole.name} avatar={selectedRole.avatar} size={56} />
              ) : selectedRuntime !== undefined ? (
                <RuntimeBrandIcon
                  kind={selectedRuntime.kind}
                  brand={selectedRuntime.brand}
                  size={56}
                />
              ) : (
                <ActorAvatar name={selectedRole.name} size={56} />
              )
            ) : null}
          </div>
          <div className="chat-draft-hero__identity">
            <h1 id="chat-draft-heading" className="chat-draft-hero__name">
              {selectedRole?.name ?? '选择一个智能体'}
            </h1>
            <p className="chat-draft-hero__description">
              {selectedRole?.description || '未提供智能体说明'}
            </p>
            <button
              type="button"
              className="chat-draft-hero__meta"
              aria-label="调整模型与思考强度"
              onClick={() => setModelOpenSignal((value) => value + 1)}
            >
              {selectedRuntime !== undefined ? (
                <RuntimeBrandIcon
                  kind={selectedRuntime.kind}
                  brand={selectedRuntime.brand}
                  size={14}
                />
              ) : null}
              <span>{runtimeName ?? '尚未绑定运行时'}</span>
              <span aria-hidden="true">·</span>
              <span>{modelLabel}</span>
              <span aria-hidden="true">·</span>
              <span>{thinkingLabel}</span>
            </button>
          </div>
        </div>

        <div className="chat-draft-hero__prompts" role="group" aria-label="开场快捷指令">
          {quickPrompts.map((prompt) => (
            <button
              key={prompt}
              type="button"
              className="chat-draft-hero__prompt"
              onClick={() => {
                updateDraftText(prompt);
                window.requestAnimationFrame(() => composerRef.current?.focus());
              }}
            >
              <Sparkles size={12} aria-hidden="true" />
              {prompt}
            </button>
          ))}
        </div>
      </div>

      <div className="chat-draft-hero__composer">
        <div className="chat-draft-hero__context" role="group" aria-label="新对话上下文">
          <WorkspaceDirectoryPicker
            value={directory}
            allowClear
            emptyLabel="未绑定目录（日常秒聊）"
            submitLabel={directory === undefined ? '确定' : '切换目录'}
            disabled={sending}
            busy={sending}
            recentDirectories={recentDirectories ?? readRecentWorkspaces()}
            onSelect={(nextDirectory) => selectDirectory(nextDirectory)}
            onClear={clearDirectory}
          />
          <PermissionModeMenu
            value={effectivePermissionMode}
            isOverride={
              permissionOverride !== null && permissionOverride !== roleDefaultPermissionMode
            }
            supportedModes={supportedModes}
            disabled={sending || selectedRole === undefined}
            busy={sending}
            onSelect={changePermissionMode}
          />
          {draftTopic.trim() !== '' ? (
            <span className="chat-draft-hero__topic-pill" title={`主话题：${draftTopic.trim()}`}>
              <Tag size={11} aria-hidden="true" />
              <span>主话题：{draftTopic.trim()}</span>
              <button
                type="button"
                className="chat-draft-hero__topic-clear"
                aria-label="清除预选主话题"
                title="清除预选主话题"
                disabled={sending}
                onClick={() => setDraftTopic('')}
              >
                <X size={11} aria-hidden="true" />
              </button>
            </span>
          ) : null}
          {draftSubtopic.trim() !== '' ? (
            <span className="chat-draft-hero__topic-pill" title={`子话题：${draftSubtopic.trim()}`}>
              <Tag size={11} aria-hidden="true" />
              <span>子话题：{draftSubtopic.trim()}</span>
              <button
                type="button"
                className="chat-draft-hero__topic-clear"
                aria-label="清除预选子话题"
                title="清除预选子话题"
                disabled={sending}
                onClick={() => setDraftSubtopic('')}
              >
                <X size={11} aria-hidden="true" />
              </button>
            </span>
          ) : null}
          <span className="chat-draft-hero__context-hint">
            目录与权限只作用于当前新对话，发送后仍可随时调整。
          </span>
        </div>

        <ChatComposer
          value={draftText}
          onChange={updateDraftText}
          projectRefs={draftRefs}
          onProjectRefsChange={updateDraftRefs}
          projectContext={directory === undefined ? null : { authorized: true }}
          mountedSkills={mountedSkills}
          mountedSkillsReady={mountedSkillsReady}
          modelOpenSignal={modelOpenSignal}
          resetSignal={composerResetSignal}
          mentionCandidates={mentionCandidates}
          mentionLoading={mentionLoading}
          onRequestMentionCandidates={requestMentionCandidates}
          rolePopover={{
            mode: 'draft',
            currentRole: selectedRole,
            roles: available,
            configs,
            runtimes,
            disabled: sending,
            onSelectDraftRole: selectRole,
            onReturnFocus: () => composerRef.current?.focus()
          }}
          modelEffortPopover={{
            summaryLabel: `${compactModelLabel} · ${thinkingLabel}`,
            summaryTitle: `${runtimeName ?? '未绑定运行时'} · ${modelLabel} · ${thinkingLabel}`,
            nativeModels,
            currentModel: modelOverride,
            currentThinking: thinkingOverride,
            roleModel: roleDefaultModel,
            roleThinking:
              roleDefaultThinking === undefined
                ? undefined
                : { variant: roleDefaultThinking },
            busy: sending,
            disabled: sending,
            onApply: applyModelEffort,
            onReturnFocus: () => composerRef.current?.focus()
          }}
          pastedBlocks={draftPastedBlocks}
          onPastedBlocksChange={updateDraftPastedBlocks}
          draftStorageChatId={NEW_CHAT_DRAFT_KEY}
          globalInputEnabled={!sending}
          modelSummaryLabel={`${compactModelLabel} · ${thinkingLabel}`}
          modelSummaryTitle={`${runtimeName ?? '未绑定运行时'} · ${modelLabel} · ${thinkingLabel}`}
          contextUsage={null}
          manualCompactionSupported={false}
          manualCompactionDisabledReason={null}
          compacting={false}
          compactionError={null}
          externalTextareaRef={composerRef}
          directorySuggestions={[]}
          directorySuggestionsState="idle"
          directorySuggestionContext=""
          draftUnsaved={draftUnsaved}
          attachments={draftAttachments}
          onFiles={addFiles}
          onRemoveAttachment={removeAttachment}
          onCheckAttachment={checkAttachment}
          onRetryAttachment={retryAttachment}
          onSend={send}
          onStop={async () => undefined}
          sending={sending}
          stopping={false}
          running={false}
          disabled={selectedRole === undefined}
          error={sendError}
          blockedReason={imageBlockReason}
          roleName={selectedRole?.name ?? '这个角色'}
          imageHint="发送前会按当前智能体运行时的图片能力检查 PNG 附件。"
        />
      </div>
    </section>
  );
}
