import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject
} from 'react';
import { createPortal } from 'react-dom';
import {
  Archive,
  ArrowUp,
  AtSign,
  Check,
  ChevronDown,
  FileText,
  Folder,
  Paperclip,
  Plus,
  Sparkles,
  Square,
  Terminal,
  X,
  Zap
} from 'lucide-react';

import { isComposingKey } from '../../shared/ui/imeGuard.js';
import { matchesAnyPinyin } from '../../shared/ui/pinyinMatch.js';
import { isTopOverlay, pushOverlay, removeOverlay } from '../../shared/ui/overlayStack.js';
import {
  extractAtMentionQuery,
  filterWorkspaceMentionCandidates,
  replaceAtMentionWithBacktickPath,
  stripAtMentionToken,
  type WorkspaceMentionCandidate
} from './atMentions.js';
import {
  directorySuggestionPrefix,
  filterDirectorySuggestions,
  formatDirectoryCommand
} from './directorySuggestions.js';
import {
  parseDirectoryCommandInput,
  parseLocalCommandInput
} from './draft.js';
import type { ChatDraftAttachment, ChatPastedTextBlock } from './draft.js';
import { getAttachmentBlob } from './attachmentStorage.js';
import { AttachmentLightbox } from './AttachmentLightbox.js';
import {
  ComposerModelEffortPopover,
  type ComposerModelEffortPopoverProps
} from './ComposerModelEffortPopover.js';
import {
  ComposerRolePopover,
  type ComposerRolePopoverProps
} from './ComposerRolePopover.js';
import { ComposerStashMenu } from './ComposerStashMenu.js';
import {
  loadChatStash,
  pushChatStash,
  removeChatStashEntry,
  type ChatStashEntry
} from './stashStorage.js';
import { useComposerGlobalInput } from './useComposerGlobalInput.js';
import {
  buildSlashCommandItems,
  extractSlashMenuQuery,
  filterSlashCommands,
  formatSkillInvocationMessage,
  parseMountedSkillInvocation,
  type MountedSkillOption,
  type SlashCommandItem
} from './slashCommands.js';
import type {
  ChatDirectorySuggestion,
  ChatProjectContext,
  ChatProjectRef,
  ExecutionPermissionMode
} from './types.js';
import { ContextUsageRing, type ActiveContextUsage } from './ContextUsageRing.js';
import {
  PermissionModeMenu,
  isPermissionModeSelectable,
  parsePermissionSlashCommand,
  permissionModeLabel
} from './PermissionModeMenu.js';
import { useContainedPopoverStyle } from './useContainedPopoverStyle.js';
import {
  StagedShareDraftSlot,
  clearStagedShareDraft,
  composeStagedShareOutgoingText,
  useStagedShareDraft
} from '../task-space/index.js';

interface ChatComposerProps {
  readonly chatId?: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly projectRefs: readonly ChatProjectRef[];
  readonly onProjectRefsChange: (refs: readonly ChatProjectRef[]) => void;
  readonly projectContext: ChatProjectContext | null;
  readonly mountedSkills?: readonly MountedSkillOption[];
  readonly mountedSkillsReady?: boolean;
  readonly activeSkill?: string | null;
  readonly onActiveSkillChange?: (skillName: string | null) => void;
  readonly mentionCandidates?: readonly WorkspaceMentionCandidate[];
  readonly mentionLoading?: boolean;
  readonly onRequestMentionCandidates?: () => void | Promise<void>;
  readonly modelSummaryLabel?: string;
  readonly modelSummaryTitle?: string;
  readonly onOpenSettings?: () => void;
  readonly onStartNewChat?: () => void;
  readonly onOpenChat?: (chatId: string) => void;
  readonly permissionMode?: ExecutionPermissionMode;
  readonly permissionModeIsOverride?: boolean;
  readonly permissionSupportedModes?: ReadonlySet<ExecutionPermissionMode> | null;
  readonly permissionBusy?: boolean;
  readonly permissionDisabledReason?: string | null;
  readonly onChangePermissionMode?: (mode: ExecutionPermissionMode | null) => Promise<void> | void;
  readonly contextUsage?: ActiveContextUsage | null;
  readonly manualCompactionSupported?: boolean;
  readonly manualCompactionDisabledReason?: string | null;
  readonly compacting?: boolean;
  readonly compactionError?: string | null;
  readonly onCompactContext?: () => Promise<void> | void;
  readonly externalTextareaRef?: RefObject<HTMLTextAreaElement | null>;
  readonly draftStorageChatId?: string;
  readonly pastedBlocks?: readonly ChatPastedTextBlock[];
  readonly onPastedBlocksChange?: (blocks: readonly ChatPastedTextBlock[]) => void;
  readonly quotedText?: string;
  readonly onQuotedTextChange?: (text: string | undefined) => void;
  readonly sentHistory?: readonly string[];
  readonly rolePopover?: ComposerRolePopoverProps | null;
  readonly modelEffortPopover?: ComposerModelEffortPopoverProps | null;
  readonly modelOpenSignal?: number;
  readonly resetSignal?: number;
  readonly globalInputEnabled?: boolean;
  readonly directorySuggestions?: readonly ChatDirectorySuggestion[];
  readonly directorySuggestionsState?: 'idle' | 'loading' | 'ready' | 'error';
  readonly directorySuggestionContext?: string;
  readonly onRequestDirectorySuggestions?: () => void;
  readonly onCloseDirectorySuggestions?: () => void;
  readonly draftUnsaved: boolean;
  readonly attachments: readonly ChatDraftAttachment[];
  readonly onFiles: (files: readonly File[]) => void | Promise<void>;
  readonly onRemoveAttachment: (clientUploadId: string) => void;
  readonly onCheckAttachment: (attachment: ChatDraftAttachment) => void | Promise<void>;
  readonly onRetryAttachment: (attachment: ChatDraftAttachment) => void | Promise<void>;
  readonly onSend: (
    text: string,
    refs: readonly ChatProjectRef[]
  ) => Promise<boolean | void>;
  readonly onSendOrdinary?: (
    text: string,
    refs: readonly ChatProjectRef[]
  ) => Promise<void>;
  readonly onInterruptAndSend?: (
    text: string,
    refs: readonly ChatProjectRef[]
  ) => Promise<boolean | void>;
  readonly onStop: () => Promise<void>;
  readonly sending: boolean;
  readonly interrupting?: boolean;
  readonly stopping: boolean;
  readonly running: boolean;
  readonly interruptEligible?: boolean;
  readonly disabled: boolean;
  readonly error: string | null;
  readonly blockedReason: string | null;
  /** Role-switch readback pauses ordinary sends, not Chat-local commands. */
  readonly allowLocalCommandsWhileBlocked?: boolean;
  readonly roleName: string;
  readonly imageHint?: string;
}

interface DirectoryOption extends ChatDirectorySuggestion {
  readonly insertText: string;
}

function refLabel(ref: ChatProjectRef): string {
  return ref.lineStart === undefined
    ? ref.relativePath
    : `${ref.relativePath}:${ref.lineStart}-${ref.lineEnd}`;
}

function sameRef(left: ChatProjectRef, right: ChatProjectRef): boolean {
  return (
    left.relativePath === right.relativePath &&
    left.lineStart === right.lineStart &&
    left.lineEnd === right.lineEnd
  );
}

function selection(
  relativePath: string,
  start: string,
  end: string
): ChatProjectRef | string {
  const trimmed = relativePath.trim();
  if (trimmed === '') return '请填写相对项目文件路径。';
  if (trimmed.startsWith('/') || trimmed.includes('\\') || trimmed.includes('\0')) {
    return '只能填写项目根内的相对路径，不接受本机绝对路径。';
  }
  const segments = trimmed.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    return '路径不能包含空段、“.”或“..”。';
  }
  const hasStart = start.trim() !== '';
  const hasEnd = end.trim() !== '';
  if (hasStart !== hasEnd) return '起止行必须同时填写，或都留空表示整个文件。';
  if (!hasStart) return { relativePath: trimmed };
  const lineStart = Number(start);
  const lineEnd = Number(end);
  if (
    !Number.isSafeInteger(lineStart) ||
    !Number.isSafeInteger(lineEnd) ||
    lineStart < 1 ||
    lineEnd < 1
  ) {
    return '行号必须是正整数。';
  }
  if (lineStart > lineEnd) return '起始行不能大于结束行。';
  return { relativePath: trimmed, lineStart, lineEnd };
}

function gitStatusShortCode(status: WorkspaceMentionCandidate['gitStatus']): string {
  switch (status) {
    case 'modified':
      return 'M';
    case 'added':
      return 'A';
    case 'deleted':
      return 'D';
    case 'renamed':
      return 'R';
    case 'untracked':
      return '?';
    case 'conflicted':
      return '!';
    default:
      return '';
  }
}

export function composeQuotedText(quotedText: string | undefined, text: string): string {
  const quoted = quotedText?.trim();
  if (quoted === undefined || quoted === '') return text;
  const block = quoted
    .split(/\r?\n/)
    .map((line) => `> ${line}`)
    .join('\n');
  return text === '' ? block : `${block}\n\n${text}`;
}

/** Shared by composer submit and ordinary-message authorization checks. */
export function composeTextWithPastedBlocks(
  text: string,
  blocks: readonly ChatPastedTextBlock[]
): string {
  return [
    ...blocks.map((block) => block.text),
    ...(text.trim() !== '' ? [text] : [])
  ].join('\n\n');
}

export function ChatComposer({
  chatId,
  value,
  onChange,
  projectRefs,
  onProjectRefsChange,
  projectContext,
  mountedSkills = [],
  mountedSkillsReady = true,
  activeSkill: activeSkillProp,
  onActiveSkillChange,
  mentionCandidates,
  mentionLoading = false,
  onRequestMentionCandidates,
  modelSummaryLabel,
  modelSummaryTitle,
  onOpenSettings,
  onStartNewChat,
  onOpenChat,
  permissionMode,
  permissionModeIsOverride = false,
  permissionSupportedModes = null,
  permissionBusy = false,
  permissionDisabledReason = null,
  onChangePermissionMode,
  contextUsage = null,
  manualCompactionSupported = false,
  manualCompactionDisabledReason = null,
  compacting = false,
  compactionError = null,
  onCompactContext,
  externalTextareaRef,
  draftStorageChatId,
  pastedBlocks: pastedBlocksProp,
  onPastedBlocksChange,
  quotedText,
  onQuotedTextChange,
  sentHistory = [],
  rolePopover = null,
  modelEffortPopover = null,
  modelOpenSignal = 0,
  resetSignal,
  globalInputEnabled = false,
  directorySuggestions = [],
  directorySuggestionsState = 'idle',
  directorySuggestionContext = '',
  onRequestDirectorySuggestions = () => undefined,
  onCloseDirectorySuggestions = () => undefined,
  draftUnsaved,
  attachments,
  onFiles,
  onRemoveAttachment,
  onCheckAttachment,
  onRetryAttachment,
  onSend,
  onSendOrdinary,
  onInterruptAndSend,
  onStop,
  sending,
  interrupting = false,
  stopping,
  running,
  interruptEligible = false,
  disabled,
  error,
  blockedReason,
  allowLocalCommandsWhileBlocked = false,
  roleName,
  imageHint
}: ChatComposerProps) {
  const composingRef = useRef(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const internalTextareaRef = useRef<HTMLTextAreaElement>(null);
  const textareaRef = externalTextareaRef ?? internalTextareaRef;
  const suggestionsRef = useRef<HTMLDivElement>(null);
  const suggestionOptionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const slashMenuRef = useRef<HTMLDivElement>(null);
  const slashOptionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const atMenuRef = useRef<HTMLDivElement>(null);
  const atOptionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const suggestionsContextRef = useRef(directorySuggestionContext);
  const enterSelectionGuardRef = useRef(false);
  const [suggestionsOpen, setSuggestionsOpen] = useState(false);
  const [suggestionsDismissed, setSuggestionsDismissed] = useState(false);
  const [activeSuggestion, setActiveSuggestion] = useState(-1);
  const [slashDismissed, setSlashDismissed] = useState(false);
  const [activeSlashIndex, setActiveSlashIndex] = useState(0);
  const [internalActiveSkill, setInternalActiveSkill] = useState<string | null>(null);
  const isControlledActiveSkill = activeSkillProp !== undefined;
  const activeSkill = isControlledActiveSkill ? activeSkillProp : internalActiveSkill;
  const setActiveSkill = useCallback(
    (nextSkill: string | null) => {
      if (onActiveSkillChange) {
        onActiveSkillChange(nextSkill);
      }
      if (!isControlledActiveSkill) {
        setInternalActiveSkill(nextSkill);
      }
    },
    [isControlledActiveSkill, onActiveSkillChange]
  );
  const [cursorOffset, setCursorOffset] = useState(value.length);
  const [atDismissed, setAtDismissed] = useState(false);
  const [activeAtIndex, setActiveAtIndex] = useState(0);
  const [refsOpen, setRefsOpen] = useState(false);
  const [plusOpen, setPlusOpen] = useState(false);
  const plusTriggerRef = useRef<HTMLButtonElement>(null);
  const plusMenuRef = useRef<HTMLDivElement>(null);
  const plusTokenRef = useRef<symbol>(Symbol('composer-plus-menu'));
  const plusMenuStyle = useContainedPopoverStyle(plusTriggerRef, plusOpen, 236, 'start', 'up');
  const [refPath, setRefPath] = useState('');
  const [refStart, setRefStart] = useState('');
  const [refEnd, setRefEnd] = useState('');
  const [refsError, setRefsError] = useState<string | null>(null);
  const [permissionOpenSignal, setPermissionOpenSignal] = useState(0);
  const [localModelOpenSignal, setLocalModelOpenSignal] = useState(0);
  const [commandFeedback, setCommandFeedback] = useState<string | null>(null);
  const [internalPastedBlocks, setInternalPastedBlocks] = useState<
    readonly ChatPastedTextBlock[]
  >([]);
  const pastedBlocks = pastedBlocksProp ?? internalPastedBlocks;
  const updatePastedBlocks = (next: readonly ChatPastedTextBlock[]) => {
    if (onPastedBlocksChange !== undefined) {
      onPastedBlocksChange(next);
      return;
    }
    setInternalPastedBlocks(next);
  };
  const [previewBlockId, setPreviewBlockId] = useState<string | null>(null);
  const previewCloseRef = useRef<HTMLButtonElement>(null);
  const previewTokenRef = useRef<symbol>(Symbol('composer-paste-preview'));
  const pasteChipRefs = useRef(new Map<string, HTMLButtonElement>());
  const [stashEntries, setStashEntries] = useState<readonly ChatStashEntry[]>(() =>
    loadChatStash()
  );
  const [historyIndex, setHistoryIndex] = useState<number | null>(null);
  const savedDraftBeforeHistoryRef = useRef('');
  const [attachmentPreviews, setAttachmentPreviews] = useState<
    Readonly<Record<string, string>>
  >({});
  const attachmentPreviewsRef = useRef(attachmentPreviews);
  attachmentPreviewsRef.current = attachmentPreviews;
  const attachmentPreviewLoadsRef = useRef(new Set<string>());
  const thumbnailRefs = useRef(new Map<string, HTMLButtonElement>());
  const lightboxReturnFocusRef = useRef<HTMLElement | null>(null);
  const [lightbox, setLightbox] = useState<{ src: string; filename: string } | null>(
    null
  );

  useEffect(() => {
    if (!plusOpen) return;
    pushOverlay(plusTokenRef.current);
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target === null) return;
      if (plusMenuRef.current?.contains(target) || plusTriggerRef.current?.contains(target)) {
        return;
      }
      setPlusOpen(false);
    };
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (!isTopOverlay(plusTokenRef.current)) return;
      event.preventDefault();
      event.stopPropagation();
      setPlusOpen(false);
      plusTriggerRef.current?.focus();
    };
    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown, true);
    return () => {
      removeOverlay(plusTokenRef.current);
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [plusOpen]);

  useEffect(() => {
    if (draftStorageChatId === undefined) return;
    const images = attachments.filter((attachment) =>
      attachment.contentType.startsWith('image/')
    );
    setAttachmentPreviews((current) => {
      let changed = false;
      const next: Record<string, string> = { ...current };
      for (const [clientUploadId, url] of Object.entries(next)) {
        if (images.some((attachment) => attachment.clientUploadId === clientUploadId)) {
          continue;
        }
        if (typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(url);
        delete next[clientUploadId];
        changed = true;
      }
      return changed ? next : current;
    });
    let cancelled = false;
    for (const attachment of images) {
      if (attachmentPreviewsRef.current[attachment.clientUploadId] !== undefined) continue;
      if (attachmentPreviewLoadsRef.current.has(attachment.clientUploadId)) continue;
      if (typeof URL.createObjectURL !== 'function') {
        continue;
      }
      attachmentPreviewLoadsRef.current.add(attachment.clientUploadId);
      void getAttachmentBlob(draftStorageChatId, attachment.clientUploadId)
        .then((blob) => {
          if (cancelled || blob === undefined || typeof URL.createObjectURL !== 'function') {
            return;
          }
          const url = URL.createObjectURL(blob);
          setAttachmentPreviews((current) => {
            if (current[attachment.clientUploadId] !== undefined) {
              URL.revokeObjectURL(url);
              return current;
            }
            return { ...current, [attachment.clientUploadId]: url };
          });
        })
        .finally(() => {
          attachmentPreviewLoadsRef.current.delete(attachment.clientUploadId);
        });
    }
    return () => {
      cancelled = true;
    };
  }, [attachments, draftStorageChatId]);

  useEffect(() => {
    return () => {
      for (const url of Object.values(attachmentPreviewsRef.current)) {
        if (typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(url);
      }
    };
  }, []);

  const previewBlock =
    previewBlockId === null
      ? undefined
      : pastedBlocks.find((entry) => entry.id === previewBlockId);

  useEffect(() => {
    if (previewBlock === undefined) return;
    pushOverlay(previewTokenRef.current);
    previewCloseRef.current?.focus();
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (!isTopOverlay(previewTokenRef.current)) return;
      event.preventDefault();
      event.stopPropagation();
      setPreviewBlockId(null);
    };
    document.addEventListener('keydown', handleKeyDown, true);
    return () => {
      removeOverlay(previewTokenRef.current);
      document.removeEventListener('keydown', handleKeyDown, true);
      const target = pasteChipRefs.current.get(previewBlock.id);
      window.requestAnimationFrame(() => target?.focus());
    };
  }, [previewBlock !== undefined, previewBlockId]);

  const insertAtMention = () => {
    const next = value === '' || /\s$/.test(value) ? `${value}@` : `${value} @`;
    onChange(next);
    setPlusOpen(false);
    window.requestAnimationFrame(() => {
      const box = textareaRef.current;
      if (box === null) return;
      box.focus();
      box.setSelectionRange?.(next.length, next.length);
    });
  };

  const focusComposerAtEnd = (textLength?: number) => {
    window.requestAnimationFrame(() => {
      const box = textareaRef.current;
      if (box === null) return;
      box.focus();
      const end = Math.min(textLength ?? box.value.length, box.value.length);
      box.setSelectionRange?.(end, end);
    });
  };

  const newPasteId = (): string =>
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

  const largePaste = (text: string): boolean =>
    text.length > 8_192 || text.split(/\r\n|\r|\n/).length > 150;

  const addPastedBlock = (text: string) => {
    const lineCount = text.split(/\r\n|\r|\n/).length;
    updatePastedBlocks([
      ...pastedBlocks,
      {
        id: newPasteId(),
        text,
        lineCount,
        charCount: text.length
      }
    ]);
    setHistoryIndex(null);
    focusComposerAtEnd();
  };

  const insertTextAtEnd = (text: string) => {
    const next = value + text;
    onChange(next);
    setCursorOffset(next.length);
    setHistoryIndex(null);
    focusComposerAtEnd(next.length);
  };

  const handlePastedText = (text: string) => {
    if (largePaste(text)) {
      addPastedBlock(text);
      return;
    }
    insertTextAtEnd(text);
  };

  useComposerGlobalInput({
    enabled: globalInputEnabled,
    disabled: disabled || sending,
    textareaRef,
    insertText: handlePastedText,
    onFiles
  });

  const mergeRefs = (
    left: readonly ChatProjectRef[],
    right: readonly ChatProjectRef[]
  ): readonly ChatProjectRef[] => {
    const merged = [...left];
    for (const ref of right) {
      if (!merged.some((entry) => sameRef(entry, ref))) merged.push(ref);
    }
    return merged;
  };

  const mergePastedBlocks = (
    left: readonly ChatPastedTextBlock[],
    right: readonly ChatPastedTextBlock[]
  ): readonly ChatPastedTextBlock[] => {
    const merged = [...left];
    for (const block of right) {
      const duplicate = merged.some(
        (entry) =>
          entry.text === block.text &&
          entry.lineCount === block.lineCount &&
          entry.charCount === block.charCount
      );
      if (duplicate) continue;
      merged.push(
        merged.some((entry) => entry.id === block.id)
          ? { ...block, id: newPasteId() }
          : block
      );
    }
    return merged;
  };

  const stashable =
    value.trim() !== '' ||
    projectRefs.length > 0 ||
    pastedBlocks.length > 0 ||
    activeSkill !== null;

  const stashCurrentDraft = () => {
    if (!stashable || disabled) return;
    const next = pushChatStash({
      sourceChatId: chatId,
      text: value,
      projectRefs,
      pastedBlocks,
      activeSkill
    });
    setStashEntries(next);
    onChange('');
    onProjectRefsChange([]);
    updatePastedBlocks([]);
    setActiveSkill(null);
    setCursorOffset(0);
    setCommandFeedback(null);
    setHistoryIndex(null);
    focusComposerAtEnd(0);
  };

  const restoreStashedDraft = (entry: ChatStashEntry) => {
    const nextText =
      value.trim() === ''
        ? entry.text
        : entry.text.trim() === ''
          ? value
          : `${value}\n\n${entry.text}`;
    onChange(nextText);
    onProjectRefsChange(mergeRefs(projectRefs, entry.projectRefs));
    updatePastedBlocks(mergePastedBlocks(pastedBlocks, entry.pastedBlocks));
    if (activeSkill === null && entry.activeSkill !== undefined && entry.activeSkill !== null) {
      setActiveSkill(entry.activeSkill);
    }
    setStashEntries(removeChatStashEntry(entry.id));
    setCursorOffset(nextText.length);
    setHistoryIndex(null);
    focusComposerAtEnd(nextText.length);
  };

  const deleteStashedDraft = (entry: ChatStashEntry) => {
    setStashEntries(removeChatStashEntry(entry.id));
  };

  const applyHistoryText = (text: string, caret: number) => {
    onChange(text);
    setCursorOffset(caret);
    window.requestAnimationFrame(() => {
      const box = textareaRef.current;
      if (box === null) return;
      box.focus();
      box.setSelectionRange?.(caret, caret);
    });
  };

  const trimmed = value.trim();
  const directoryIntent = parseDirectoryCommandInput(value);
  const localIntent = parseLocalCommandInput(value);
  const localCommand = localIntent.kind === 'local' ? localIntent.command : null;
  const permissionSlash = useMemo(
    () => (disabled ? null : parsePermissionSlashCommand(value)),
    [disabled, value]
  );
  const isCompactSlash = !disabled && trimmed.toLowerCase() === '/compact';
  const specialSlash = permissionSlash !== null || isCompactSlash;
  const typedSkillInvocation = useMemo(
    () =>
      activeSkill === null
        ? parseMountedSkillInvocation(value, mountedSkills)
        : null,
    [activeSkill, mountedSkills, value]
  );
  const commandLike =
    localIntent.kind === 'unknown' && typedSkillInvocation === null && !specialSlash;
  const suggestionPrefix = directorySuggestionPrefix(value);
  const slashQuery = disabled ? null : extractSlashMenuQuery(value);
  const effectiveCompactDisabledReason =
    onCompactContext === undefined
      ? null
      : !manualCompactionSupported
        ? manualCompactionDisabledReason ?? '当前运行时不支持手动压缩'
        : manualCompactionDisabledReason;
  const allSlashItems = useMemo(
    () =>
      buildSlashCommandItems({
        hasSettings: onOpenSettings !== undefined || modelEffortPopover !== null,
        hasNewChat: onStartNewChat !== undefined,
        hasPermission: onChangePermissionMode !== undefined,
        permissionDisabledReason,
        hasCompact: onCompactContext !== undefined,
        compactDisabledReason: effectiveCompactDisabledReason,
        mountedSkills
      }),
    [
      effectiveCompactDisabledReason,
      modelEffortPopover,
      mountedSkills,
      onChangePermissionMode,
      onCompactContext,
      onOpenSettings,
      onStartNewChat,
      permissionDisabledReason
    ]
  );
  const slashOptions = useMemo(
    () => filterSlashCommands(allSlashItems, slashQuery),
    [allSlashItems, slashQuery]
  );
  const slashMenuOpen =
    !disabled && slashQuery !== null && slashOptions.length > 0 && !slashDismissed;
  const suggestionsContextCurrent =
    suggestionsContextRef.current === directorySuggestionContext;
  const dirMenuVisible =
    suggestionsOpen && suggestionPrefix !== null && suggestionsContextCurrent;
  const clampedCursor = Math.min(cursorOffset, value.length);
  const atQuery =
    !disabled &&
    !slashMenuOpen &&
    !dirMenuVisible &&
    mentionCandidates !== undefined
      ? extractAtMentionQuery(value, clampedCursor)
      : null;
  const atOptions = useMemo(
    () =>
      atQuery === null || mentionCandidates === undefined
        ? []
        : filterWorkspaceMentionCandidates(mentionCandidates, atQuery.query, 12),
    [atQuery, mentionCandidates]
  );
  const atMenuOpen =
    !disabled && atQuery !== null && !atDismissed && mentionCandidates !== undefined;
  const suggestionOptions = useMemo<readonly DirectoryOption[]>(() => {
    return filterDirectorySuggestions(directorySuggestions, suggestionPrefix)
      .map((suggestion) => {
        const insertText = formatDirectoryCommand(suggestion.path);
        return insertText === null ? null : { ...suggestion, insertText };
      })
      .filter((suggestion): suggestion is DirectoryOption => suggestion !== null);
  }, [directorySuggestions, suggestionPrefix]);
  const stagedShareKey = draftStorageChatId ?? chatId;
  const stagedShare = useStagedShareDraft(stagedShareKey);
  const validDirectoryCommand = directoryIntent.kind === 'valid';
  const selectionConflict = projectRefs.length > 0 || attachments.length > 0 || stagedShare !== null;
  const directoryConflict = validDirectoryCommand && selectionConflict;
  const localCommandConflict = localCommand !== null && selectionConflict;
  const canReference = projectContext !== null && projectContext.authorized;
  const attachmentsReady = attachments.every((attachment) => attachment.status === 'ready');
  const activeSkillVerified =
    activeSkill === null ||
    (mountedSkillsReady && mountedSkills.some((skill) => skill.name === activeSkill));
  const skillBlocked = activeSkill !== null && !activeSkillVerified;
  const baseSendable =
    !disabled &&
    !sending &&
    !compacting &&
    !permissionBusy &&
    blockedReason === null &&
    attachmentsReady;
  const canSendLocal =
    !disabled &&
    !sending &&
    !compacting &&
    !permissionBusy &&
    attachmentsReady &&
    !localCommandConflict &&
    (blockedReason === null || allowLocalCommandsWhileBlocked);
  const hasSendPayload =
    trimmed !== '' ||
    selectionConflict ||
    stagedShare !== null ||
    pastedBlocks.length > 0 ||
    (quotedText !== undefined && quotedText.trim() !== '') ||
    activeSkill !== null ||
    typedSkillInvocation !== null;
  const canSend =
    localCommand !== null
      ? canSendLocal
      : specialSlash
        ? !disabled && !sending && !compacting && !permissionBusy && blockedReason === null
        : baseSendable &&
          !skillBlocked &&
          (directoryIntent.kind === 'invalid'
            ? false
            : validDirectoryCommand
              ? !directoryConflict
              : commandLike
                ? false
                : hasSendPayload);
  const canSendOrdinary =
    baseSendable &&
    !skillBlocked &&
    commandLike &&
    onSendOrdinary !== undefined;
  const canInterrupt =
    interruptEligible &&
    !interrupting &&
    canSend &&
    directoryIntent.kind !== 'valid' &&
    localCommand === null &&
    !commandLike &&
    onInterruptAndSend !== undefined;

  useEffect(() => {
    if (!isControlledActiveSkill) {
      setInternalActiveSkill(null);
    }
    setAtDismissed(false);
    setActiveAtIndex(0);
    setHistoryIndex(null);
    savedDraftBeforeHistoryRef.current = '';
  }, [chatId, isControlledActiveSkill]);

  useEffect(() => {
    if (
      !isControlledActiveSkill &&
      !sending &&
      blockedReason === null &&
      internalActiveSkill !== null &&
      !mountedSkills.some((skill) => skill.name === internalActiveSkill)
    ) {
      setInternalActiveSkill(null);
    }
  }, [blockedReason, internalActiveSkill, isControlledActiveSkill, mountedSkills, sending]);

  const previousResetSignalRef = useRef(resetSignal);
  useEffect(() => {
    if (resetSignal === undefined || resetSignal === previousResetSignalRef.current) return;
    previousResetSignalRef.current = resetSignal;
    setSlashDismissed(true);
    setActiveSlashIndex(0);
    setAtDismissed(true);
    setActiveAtIndex(0);
    setPlusOpen(false);
    setRefsOpen(false);
    setRefsError(null);
    setSuggestionsOpen(false);
    setSuggestionsDismissed(true);
    setActiveSuggestion(-1);
    onCloseDirectorySuggestions();
  }, [onCloseDirectorySuggestions, resetSignal]);

  useEffect(() => {
    if (suggestionsContextRef.current === directorySuggestionContext) return;
    suggestionsContextRef.current = directorySuggestionContext;
    setSuggestionsOpen(false);
    setSuggestionsDismissed(false);
    setActiveSuggestion(-1);
    onCloseDirectorySuggestions();
  }, [directorySuggestionContext, onCloseDirectorySuggestions]);

  useEffect(() => {
    if (suggestionPrefix !== null) return;
    setSuggestionsOpen(false);
    setSuggestionsDismissed(false);
    setActiveSuggestion(-1);
    onCloseDirectorySuggestions();
  }, [suggestionPrefix, onCloseDirectorySuggestions]);

  useEffect(() => {
    setActiveSuggestion((current) =>
      current >= suggestionOptions.length ? -1 : current
    );
  }, [suggestionOptions.length]);

  useEffect(() => {
    if (activeSuggestion < 0) return;
    const option = suggestionOptionRefs.current[activeSuggestion];
    option?.scrollIntoView?.({ block: 'nearest' });
  }, [activeSuggestion, suggestionOptions.length]);

  useEffect(() => {
    if (slashQuery === null) {
      setSlashDismissed(false);
      setActiveSlashIndex(0);
      return;
    }
    if (slashOptions.length === 0) {
      setActiveSlashIndex(-1);
      return;
    }
    setActiveSlashIndex((current) =>
      current < 0 || current >= slashOptions.length ? 0 : current
    );
  }, [slashOptions.length, slashQuery]);

  useEffect(() => {
    if (activeSlashIndex < 0) return;
    const option = slashOptionRefs.current[activeSlashIndex];
    option?.scrollIntoView?.({ block: 'nearest' });
  }, [activeSlashIndex, slashOptions.length]);

  const hasAtQuery = atQuery !== null;

  useEffect(() => {
    if (hasAtQuery && !atDismissed) {
      void onRequestMentionCandidates?.();
    }
  }, [atDismissed, hasAtQuery, onRequestMentionCandidates]);

  useEffect(() => {
    if (!hasAtQuery) {
      setAtDismissed(false);
      setActiveAtIndex(0);
      return;
    }
    if (atOptions.length === 0) {
      setActiveAtIndex(-1);
      return;
    }
    setActiveAtIndex((current) =>
      current < 0 || current >= atOptions.length ? 0 : current
    );
  }, [atOptions.length, hasAtQuery]);

  useEffect(() => {
    if (activeAtIndex < 0) return;
    const option = atOptionRefs.current[activeAtIndex];
    option?.scrollIntoView?.({ block: 'nearest' });
  }, [activeAtIndex, atOptions.length]);

  const openSuggestions = (nextPrefix: string | null) => {
    if (
      nextPrefix === null ||
      suggestionsContextRef.current !== directorySuggestionContext
    ) {
      return;
    }
    setSuggestionsOpen(true);
    setActiveSuggestion(-1);
    if (directorySuggestionsState === 'idle' || directorySuggestionsState === 'error') {
      onRequestDirectorySuggestions();
    }
  };

  const handleValueChange = (next: string, nextCursor = next.length) => {
    onChange(next);
    setCursorOffset(nextCursor);
    setHistoryIndex(null);
    setCommandFeedback(null);
    setActiveSuggestion(-1);
    setActiveSlashIndex(0);
    setSlashDismissed(false);
    setAtDismissed(false);
    setActiveAtIndex(0);
    const nextPrefix = directorySuggestionPrefix(next);
    if (nextPrefix === null) {
      if (suggestionsOpen) onCloseDirectorySuggestions();
      setSuggestionsOpen(false);
      setSuggestionsDismissed(false);
      return;
    }
    setSuggestionsDismissed(false);
    if (!suggestionsOpen) {
      setSuggestionsOpen(true);
      if (directorySuggestionsState === 'idle' || directorySuggestionsState === 'error') {
        onRequestDirectorySuggestions();
      }
    }
  };

  const selectSlashItem = (item: SlashCommandItem) => {
    if (item.group === 'command' && item.disabled) {
      textareaRef.current?.focus();
      return;
    }

    setSlashDismissed(true);
    setActiveSlashIndex(0);

    if (item.group === 'skill') {
      setActiveSkill(item.skillName);
      onChange('');
      setCursorOffset(0);
      window.requestAnimationFrame(() => {
        textareaRef.current?.focus();
      });
      textareaRef.current?.focus();
      return;
    }

    if (item.commandId === 'cd') {
      onChange('/cd ');
      setCursorOffset(4);
      setSuggestionsDismissed(false);
      setSuggestionsOpen(true);
      if (directorySuggestionsState === 'idle' || directorySuggestionsState === 'error') {
        onRequestDirectorySuggestions();
      }
      textareaRef.current?.focus();
      return;
    }

    if (item.commandId === 'model') {
      onChange('');
      setCursorOffset(0);
      if (modelEffortPopover !== null) {
        setLocalModelOpenSignal((current) => current + 1);
      } else {
        onOpenSettings?.();
      }
      return;
    }

    if (item.commandId === 'permission') {
      if (permissionDisabledReason !== null) {
        setCommandFeedback(permissionDisabledReason);
        return;
      }
      onChange('');
      setCursorOffset(0);
      setCommandFeedback(null);
      setPermissionOpenSignal((n) => n + 1);
      return;
    }

    if (item.commandId === 'compact') {
      if (effectiveCompactDisabledReason !== null) {
        setCommandFeedback(effectiveCompactDisabledReason);
        return;
      }
      onChange('');
      setCursorOffset(0);
      setCommandFeedback(null);
      void onCompactContext?.();
      textareaRef.current?.focus();
      return;
    }

    if (item.commandId === 'new') {
      onChange('');
      setCursorOffset(0);
      onStartNewChat?.();
      return;
    }

    const cmdText = item.commandId === 'help' ? '/help' : '/status';
    const canExecuteNow =
      !disabled &&
      !sending &&
      attachmentsReady &&
      projectRefs.length === 0 &&
      attachments.length === 0 &&
      (blockedReason === null || allowLocalCommandsWhileBlocked);
    onChange(cmdText);
    setCursorOffset(cmdText.length);
    if (canExecuteNow) {
      void onSend(cmdText, projectRefs);
    }
    textareaRef.current?.focus();
  };

  const selectAtCandidate = (candidate: WorkspaceMentionCandidate) => {
    if (atQuery === null) return;
    setAtDismissed(true);
    setActiveAtIndex(0);
    const canAttachAsRef =
      candidate.referenceable &&
      canReference &&
      projectRefs.length < 20;

    if (canAttachAsRef) {
      const nextText = stripAtMentionToken(value, atQuery);
      onChange(nextText);
      const alreadyExists = projectRefs.some(
        (ref) =>
          ref.relativePath === candidate.path &&
          ref.lineStart === undefined &&
          ref.lineEnd === undefined
      );
      if (!alreadyExists) {
        onProjectRefsChange([...projectRefs, { relativePath: candidate.path }]);
      }
      const caret = Math.min(atQuery.tokenStart, nextText.length);
      setCursorOffset(caret);
      window.requestAnimationFrame(() => {
        const box = textareaRef.current;
        if (!box) return;
        box.focus();
        box.setSelectionRange?.(caret, caret);
      });
    } else {
      const nextText = replaceAtMentionWithBacktickPath(
        value,
        atQuery,
        candidate.path
      );
      onChange(nextText);
      const caret = Math.min(
        atQuery.tokenStart + candidate.path.length + 3,
        nextText.length
      );
      setCursorOffset(caret);
      window.requestAnimationFrame(() => {
        const box = textareaRef.current;
        if (!box) return;
        box.focus();
        box.setSelectionRange?.(caret, caret);
      });
    }
    textareaRef.current?.focus();
  };

  const selectSuggestion = (option: DirectoryOption) => {
    if (suggestionsContextRef.current !== directorySuggestionContext) {
      setSuggestionsOpen(false);
      setActiveSuggestion(-1);
      onCloseDirectorySuggestions();
      return;
    }
    onChange(option.insertText);
    setCursorOffset(option.insertText.length);
    setSuggestionsOpen(false);
    setSuggestionsDismissed(true);
    setActiveSuggestion(-1);
    onCloseDirectorySuggestions();
    textareaRef.current?.focus();
  };

  const resolveOutgoingText = (): string => {
    if (localCommand !== null || directoryIntent.kind !== 'none') {
      return value;
    }
    const body = composeTextWithPastedBlocks(value, pastedBlocks);
    const combined = composeQuotedText(quotedText, body);
    const attachStagedShare = (text: string) =>
      stagedShare !== null
        ? composeStagedShareOutgoingText(stagedShare.stagedEnvelopeMarkdown, text)
        : text;
    if (commandLike) return attachStagedShare(combined);
    if (activeSkill !== null) {
      return attachStagedShare(formatSkillInvocationMessage(activeSkill, combined));
    }
    if (typedSkillInvocation !== null) {
      const typedBody = composeQuotedText(
        quotedText,
        [
          ...pastedBlocks.map((block) => block.text),
          ...(typedSkillInvocation.promptBody.trim() !== ''
            ? [typedSkillInvocation.promptBody]
            : [])
        ].join('\n\n')
      );
      return attachStagedShare(
        formatSkillInvocationMessage(typedSkillInvocation.skillName, typedBody)
      );
    }
    return attachStagedShare(combined);
  };

  const submit = async () => {
    if (!canSend || (localCommand === null && !specialSlash && skillBlocked)) return;
    if (isCompactSlash) {
      if (effectiveCompactDisabledReason !== null) {
        setCommandFeedback(effectiveCompactDisabledReason);
        return;
      }
      onChange('');
      setCursorOffset(0);
      setCommandFeedback(null);
      await onCompactContext?.();
      textareaRef.current?.focus();
      return;
    }
    if (permissionSlash !== null) {
      if (permissionSlash.kind === 'menu') {
        onChange('');
        setCursorOffset(0);
        setCommandFeedback(null);
        if (permissionDisabledReason !== null) {
          setCommandFeedback(permissionDisabledReason);
        } else {
          setPermissionOpenSignal((n) => n + 1);
        }
        return;
      }
      if (permissionSlash.kind === 'invalid') {
        setCommandFeedback(
          `未知权限模式「${permissionSlash.raw}」，可选：full-access、auto、accept-edits、plan、inherit。`
        );
        return;
      }
      if (permissionDisabledReason !== null) {
        setCommandFeedback(permissionDisabledReason);
        return;
      }
      if (!isPermissionModeSelectable(permissionSlash.mode, permissionSupportedModes)) {
        setCommandFeedback(
          permissionSupportedModes === null
            ? '正在加载或未确认运行时权限能力，暂无法切换该权限模式。'
            : `当前运行时不支持「${permissionModeLabel(permissionSlash.mode)}」权限模式。`
        );
        return;
      }
      onChange('');
      setCursorOffset(0);
      setCommandFeedback(null);
      await onChangePermissionMode?.(permissionSlash.mode);
      textareaRef.current?.focus();
      return;
    }
    const outgoing = resolveOutgoingText();
    try {
      const ok = await onSend(outgoing, projectRefs);
      if (ok !== false) {
        setHistoryIndex(null);
        savedDraftBeforeHistoryRef.current = '';
        if (stagedShare !== null && localCommand === null && !specialSlash) {
          clearStagedShareDraft(stagedShareKey);
        }
      }
      if (!isControlledActiveSkill && ok !== false && activeSkill !== null) {
        setInternalActiveSkill(null);
      }
      if (
        ok !== false &&
        localCommand === null &&
        !specialSlash &&
        pastedBlocks.length > 0 &&
        onPastedBlocksChange === undefined
      ) {
        setInternalPastedBlocks([]);
      }
    } catch {
      // Preserve mounted skill pill if submission fails.
    }
  };

  const submitOrdinary = async () => {
    if (!canSendOrdinary || skillBlocked || onSendOrdinary === undefined) return;
    await onSendOrdinary(resolveOutgoingText(), projectRefs);
    setHistoryIndex(null);
    savedDraftBeforeHistoryRef.current = '';
    if (stagedShare !== null) {
      clearStagedShareDraft(stagedShareKey);
    }
  };

  const interruptAndSend = async () => {
    if (!canInterrupt || skillBlocked || onInterruptAndSend === undefined) return;
    const outgoing = resolveOutgoingText();
    try {
      const ok = await onInterruptAndSend(outgoing, projectRefs);
      if (ok !== false) {
        setHistoryIndex(null);
        savedDraftBeforeHistoryRef.current = '';
        if (stagedShare !== null) {
          clearStagedShareDraft(stagedShareKey);
        }
      }
      if (!isControlledActiveSkill && ok !== false && activeSkill !== null) {
        setInternalActiveSkill(null);
      }
      if (ok !== false && pastedBlocks.length > 0 && onPastedBlocksChange === undefined) {
        setInternalPastedBlocks([]);
      }
    } catch {
      // Preserve mounted skill pill if interrupt-and-send fails.
    }
  };

  const refCandidates = useMemo(() => {
    if (!refsOpen) return [];
    const source = (mentionCandidates ?? []).filter((candidate) => candidate.referenceable);
    const query = refPath.trim();
    const matched =
      query === ''
        ? source
        : source.filter((candidate) => matchesAnyPinyin([candidate.name, candidate.path], query));
    return matched.slice(0, 8);
  }, [mentionCandidates, refPath, refsOpen]);

  const addWholeRef = (path: string) => {
    if (projectRefs.length >= 20) {
      setRefsError('每条输入最多引用 20 个项目选段。');
      return;
    }
    const ref = { relativePath: path };
    if (projectRefs.some((entry) => sameRef(entry, ref))) {
      setRefsError('该项目选段已在引用列表中。');
      return;
    }
    onProjectRefsChange([...projectRefs, ref]);
    setRefPath('');
    setRefStart('');
    setRefEnd('');
    setRefsError(null);
    setRefsOpen(false);
    textareaRef.current?.focus();
  };

  const addRef = () => {
    const selected = selection(refPath, refStart, refEnd);
    if (typeof selected === 'string') {
      setRefsError(selected);
      return;
    }
    if (projectRefs.length >= 20) {
      setRefsError('每条输入最多引用 20 个项目选段。');
      return;
    }
    if (projectRefs.some((ref) => sameRef(ref, selected))) {
      setRefsError('该项目选段已在引用列表中。');
      return;
    }
    onProjectRefsChange([...projectRefs, selected]);
    setRefPath('');
    setRefStart('');
    setRefEnd('');
    setRefsError(null);
    setRefsOpen(false);
  };

  const syncCursorFromInput = (input: HTMLTextAreaElement, prevValue?: string) => {
    const raw = input.selectionStart;
    if (
      typeof raw === 'number' &&
      !(prevValue !== undefined && raw === 0 && input.value.length > prevValue.length && input.value.startsWith(prevValue))
    ) {
      setCursorOffset(raw);
      return raw;
    }
    setCursorOffset(input.value.length);
    return input.value.length;
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    const composing = composingRef.current || isComposingKey(event);
    if (event.key === 'Enter' && enterSelectionGuardRef.current) {
      if (event.repeat || event.nativeEvent.repeat) {
        event.preventDefault();
        return;
      }
      enterSelectionGuardRef.current = false;
    }
    if (
      event.key === 'Backspace' &&
      !composing &&
      activeSkill !== null &&
      value === ''
    ) {
      event.preventDefault();
      setActiveSkill(null);
      return;
    }
    if (!composing && sentHistory.length > 0 && !dirMenuVisible && !slashMenuOpen && !atMenuOpen) {
      const box = textareaRef.current;
      const selectionStart = box?.selectionStart ?? value.length;
      const selectionEnd = box?.selectionEnd ?? value.length;
      if (event.key === 'ArrowUp') {
        if (historyIndex === null) {
          if (value === '' || (selectionStart === 0 && selectionEnd === 0)) {
            event.preventDefault();
            savedDraftBeforeHistoryRef.current = value;
            const index = sentHistory.length - 1;
            setHistoryIndex(index);
            applyHistoryText(sentHistory[index] ?? '', 0);
            return;
          }
        } else if (!value.slice(0, selectionStart).includes('\n')) {
          event.preventDefault();
          const index = Math.max(0, historyIndex - 1);
          setHistoryIndex(index);
          applyHistoryText(sentHistory[index] ?? '', 0);
          return;
        }
      }
      if (event.key === 'ArrowDown' && historyIndex !== null) {
        if (!value.slice(selectionEnd).includes('\n')) {
          event.preventDefault();
          if (historyIndex < sentHistory.length - 1) {
            const index = historyIndex + 1;
            setHistoryIndex(index);
            const next = sentHistory[index] ?? '';
            applyHistoryText(next, next.length);
          } else {
            const restored = savedDraftBeforeHistoryRef.current;
            setHistoryIndex(null);
            applyHistoryText(restored, restored.length);
          }
          return;
        }
      }
    }
    if (dirMenuVisible && !composing) {
      if (event.key === 'Escape') {
        event.preventDefault();
        setSuggestionsOpen(false);
        setSuggestionsDismissed(true);
        setActiveSuggestion(-1);
        onCloseDirectorySuggestions();
        return;
      }
      if (event.key === 'ArrowDown' && suggestionOptions.length > 0) {
        event.preventDefault();
        setActiveSuggestion((current) =>
          current < 0 ? 0 : (current + 1) % suggestionOptions.length
        );
        return;
      }
      if (event.key === 'ArrowUp' && suggestionOptions.length > 0) {
        event.preventDefault();
        setActiveSuggestion((current) =>
          current <= 0 ? suggestionOptions.length - 1 : current - 1
        );
        return;
      }
      if (event.key === 'Tab') {
        setSuggestionsOpen(false);
        setSuggestionsDismissed(true);
        setActiveSuggestion(-1);
        onCloseDirectorySuggestions();
        return;
      }
      if (
        event.key === 'Enter' &&
        !event.shiftKey &&
        activeSuggestion >= 0
      ) {
        const option = suggestionOptions[activeSuggestion];
        if (option) {
          event.preventDefault();
          enterSelectionGuardRef.current = true;
          selectSuggestion(option);
          return;
        }
      }
    }
    if (slashMenuOpen && !composing) {
      if (event.key === 'Escape') {
        event.preventDefault();
        setSlashDismissed(true);
        return;
      }
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        setActiveSlashIndex((current) =>
          current < 0 ? 0 : (current + 1) % slashOptions.length
        );
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        setActiveSlashIndex((current) =>
          current <= 0 ? slashOptions.length - 1 : current - 1
        );
        return;
      }
      if (event.key === 'Tab') {
        const idx = activeSlashIndex >= 0 ? activeSlashIndex : 0;
        const tabOption = slashOptions[idx];
        if (tabOption) {
          event.preventDefault();
          selectSlashItem(tabOption);
          return;
        }
      }
      if (event.key === 'Enter' && !event.shiftKey) {
        const idx = activeSlashIndex >= 0 ? activeSlashIndex : 0;
        const enterOption = slashOptions[idx];
        if (enterOption) {
          event.preventDefault();
          if (!(enterOption.group === 'command' && enterOption.disabled)) {
            enterSelectionGuardRef.current = true;
          }
          selectSlashItem(enterOption);
          return;
        }
      }
    }
    if (atMenuOpen && !composing) {
      if (event.key === 'Escape') {
        event.preventDefault();
        setAtDismissed(true);
        setActiveAtIndex(0);
        return;
      }
      if (event.key === 'ArrowDown' && atOptions.length > 0) {
        event.preventDefault();
        setActiveAtIndex((current) =>
          current < 0 ? 0 : (current + 1) % atOptions.length
        );
        return;
      }
      if (event.key === 'ArrowUp' && atOptions.length > 0) {
        event.preventDefault();
        setActiveAtIndex((current) =>
          current <= 0 ? atOptions.length - 1 : current - 1
        );
        return;
      }
      if (event.key === 'Tab' && atOptions.length > 0) {
        const idx = activeAtIndex >= 0 ? activeAtIndex : 0;
        const tabOption = atOptions[idx];
        if (tabOption) {
          event.preventDefault();
          selectAtCandidate(tabOption);
          return;
        }
      }
      if (event.key === 'Enter' && !event.shiftKey && atOptions.length > 0) {
        const idx = activeAtIndex >= 0 ? activeAtIndex : 0;
        const enterOption = atOptions[idx];
        if (enterOption) {
          event.preventDefault();
          enterSelectionGuardRef.current = true;
          selectAtCandidate(enterOption);
          return;
        }
      }
    }
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && !composing) {
      event.preventDefault();
      if (running && canInterrupt) {
        void interruptAndSend();
      } else if (!running && canSend && !commandLike) {
        void submit();
      }
      return;
    }
    if (event.key !== 'Enter' || event.shiftKey || composing) {
      return;
    }
    event.preventDefault();
    if (commandLike) return;
    void submit();
  };

  return (
    <div className="composer-region">
      {error || compactionError || commandFeedback ? (
        <p className="composer-error" role="alert">
          {commandFeedback ?? compactionError ?? error}
        </p>
      ) : null}
      {blockedReason ? (
        <p className="composer-hint" role="status">
          {blockedReason}
        </p>
      ) : null}
      {directoryIntent.kind === 'invalid' ? (
        <p className="composer-hint" role="alert">
          {directoryIntent.message}
        </p>
      ) : directoryConflict ? (
        <p className="composer-hint" role="alert">
          目录命令不能附带项目引用或附件；请移除后再发送。
        </p>
      ) : validDirectoryCommand ? (
        <p className="composer-hint" role="status">
          将作为目录命令排队；执行前不会改变当前目录。
        </p>
      ) : localCommandConflict ? (
        <p className="composer-hint" role="alert">
          本机命令不能附带项目引用或附件；请移除后再发送。
        </p>
      ) : localCommand !== null ? (
        <p className="composer-hint" role="status">
          将记录本机命令 {localCommand === 'help' ? '/help' : '/status'}；不会发送给模型。
        </p>
      ) : commandLike ? (
        <div className="composer-hint composer-local-optin" role="status">
          <span>
            这是一条命令样式的输入；不会作为本机命令或模型消息自动发送。
          </span>
          <button
            type="button"
            className="quiet-button"
            onClick={() => void submitOrdinary()}
            disabled={!canSendOrdinary}
          >
            作为普通消息发送
          </button>
        </div>
      ) : null}
      {skillBlocked ? (
        <p className="composer-hint" role="status">
          {!mountedSkillsReady
            ? '正在核验已选技能可用性…'
            : `当前技能 /${activeSkill} 未挂载或不可用，请移除后再发送。`}
        </p>
      ) : null}
      {draftUnsaved ? (
        <p className="composer-hint" role="status">
          草稿尚未保存到本页；可见文字仍在，恢复浏览器存储后可显式重试。
        </p>
      ) : null}
      {imageHint && attachments.some((item) => item.contentType === 'image/png') ? (
        <p className="composer-image-hint" role="status">
          {imageHint}
        </p>
      ) : null}
      <div
        className={`composer${running ? ' composer--running' : ''}`}
        onDragOver={(event) => {
          if (disabled) return;
          event.preventDefault();
        }}
        onDrop={(event) => {
          if (disabled) {
            event.preventDefault();
            return;
          }
          event.preventDefault();
          const files = [...event.dataTransfer.files];
          if (files.length > 0) void onFiles(files);
        }}
      >
        <StagedShareDraftSlot
          chatId={stagedShareKey}
          disabled={disabled || sending}
          onOpenChat={onOpenChat}
        />
        {activeSkill !== null ? (
          <div className="composer-active-skill" role="group" aria-label="已选技能">
            <span className="composer-skill-chip">
              <span>✦ {activeSkill}</span>
              <button
                type="button"
                className="composer-skill-chip__remove"
                aria-label={`移除技能 ${activeSkill}`}
                title={`移除技能 /${activeSkill}`}
                onClick={() => {
                  setActiveSkill(null);
                  textareaRef.current?.focus();
                }}
              >
                <X size={11} aria-hidden="true" />
              </button>
            </span>
          </div>
        ) : null}
        {attachments.length > 0 ? (
          <ul className="composer-attachments" aria-label="待发送附件">
            {attachments.map((attachment) => (
              <li className="composer-attachment" key={attachment.clientUploadId}>
                {attachment.contentType.startsWith('image/') &&
                attachmentPreviews[attachment.clientUploadId] !== undefined ? (
                  <button
                    type="button"
                    className="composer-attachment__thumb"
                    aria-label={`预览图片附件 ${attachment.filename}`}
                    title={`预览图片附件 ${attachment.filename}`}
                    ref={(node) => {
                      if (node === null) {
                        thumbnailRefs.current.delete(attachment.clientUploadId);
                        return;
                      }
                      thumbnailRefs.current.set(attachment.clientUploadId, node);
                    }}
                    onClick={() => {
                      lightboxReturnFocusRef.current =
                        thumbnailRefs.current.get(attachment.clientUploadId) ?? null;
                      setLightbox({
                        src: attachmentPreviews[attachment.clientUploadId]!,
                        filename: attachment.filename
                      });
                    }}
                  >
                    <img
                      src={attachmentPreviews[attachment.clientUploadId]}
                      alt=""
                      aria-hidden="true"
                    />
                  </button>
                ) : (
                  <FileText size={12} aria-hidden="true" />
                )}
                <span className="composer-attachment__name">{attachment.filename}</span>
                <span className="composer-ref__tag">
                  {attachment.status === 'ready'
                    ? '已暂存'
                    : attachment.status === 'uploading'
                      ? '上传中…'
                      : attachment.status === 'local-error'
                        ? '需重选'
                        : '待核对'}
                </span>
                {attachment.status === 'unknown' ? (
                  <>
                    <button
                      type="button"
                      className="composer-ref__action"
                      onClick={() => void onCheckAttachment(attachment)}
                    >
                      核对
                    </button>
                    <button
                      type="button"
                      className="composer-ref__action"
                      onClick={() => void onRetryAttachment(attachment)}
                    >
                      继续上传
                    </button>
                  </>
                ) : null}
                {attachment.status === 'local-error' ? (
                  <button
                    type="button"
                    className="composer-ref__action"
                    onClick={() => void onRetryAttachment(attachment)}
                  >
                    继续上传
                  </button>
                ) : null}
                <button
                  type="button"
                  className="composer-ref__remove"
                  aria-label={`移除附件 ${attachment.filename}`}
                  onClick={() => onRemoveAttachment(attachment.clientUploadId)}
                >
                  <X size={11} aria-hidden="true" />
                </button>
              </li>
            ))}
          </ul>
        ) : null}
        {quotedText !== undefined && quotedText.trim() !== '' ? (
          <div className="composer-quoted" role="group" aria-label="引用内容">
            <span className="composer-quoted__mark" aria-hidden="true">❝</span>
            <span className="composer-quoted__text" title={quotedText}>
              {quotedText.length > 120 ? `${quotedText.slice(0, 120)}…` : quotedText}
            </span>
            <button
              type="button"
              className="composer-quoted__remove"
              aria-label="移除引用内容"
              onClick={() => onQuotedTextChange?.(undefined)}
            >
              <X size={11} aria-hidden="true" />
            </button>
          </div>
        ) : null}
        {pastedBlocks.length > 0 ? (
          <ul className="composer-paste-blocks" aria-label="粘贴文本块">
            {pastedBlocks.map((block) => (
              <li className="composer-paste-block" key={block.id}>
                <button
                  type="button"
                  className="composer-paste-block__body"
                  aria-label="预览粘贴文本"
                  title="预览粘贴文本"
                  ref={(node) => {
                    if (node === null) {
                      pasteChipRefs.current.delete(block.id);
                      return;
                    }
                    pasteChipRefs.current.set(block.id, node);
                  }}
                  onClick={() => setPreviewBlockId(block.id)}
                >
                  <FileText size={12} aria-hidden="true" />
                  <span>粘贴文本 · {block.lineCount} 行</span>
                  <small>{block.charCount.toLocaleString('zh-CN')} 字符</small>
                </button>
                <button
                  type="button"
                  className="composer-paste-block__expand"
                  aria-label="将粘贴文本展开回输入框"
                  title="将粘贴文本展开回输入框"
                  onClick={() => {
                    const next =
                      value.trim() === ''
                        ? block.text
                        : `${value}\n\n${block.text}`;
                    onChange(next);
                    setCursorOffset(next.length);
                    updatePastedBlocks(
                      pastedBlocks.filter((entry) => entry.id !== block.id)
                    );
                    setHistoryIndex(null);
                    focusComposerAtEnd(next.length);
                  }}
                >
                  展开回正文
                </button>
                <button
                  type="button"
                  className="composer-paste-block__remove"
                  aria-label="移除粘贴文本"
                  title="移除粘贴文本"
                  onClick={() =>
                    updatePastedBlocks(
                      pastedBlocks.filter((entry) => entry.id !== block.id)
                    )
                  }
                >
                  <X size={11} aria-hidden="true" />
                </button>
              </li>
            ))}
          </ul>
        ) : null}
        {projectRefs.length > 0 ? (
          <ul className="composer-refs" aria-label="已引用项目选段">
            {projectRefs.map((ref) => (
              <li className="composer-ref" key={refLabel(ref)}>
                <FileText size={12} aria-hidden="true" />
                <span>{refLabel(ref)}</span>
                <span className="composer-ref__tag">提交时选段</span>
                <button
                  type="button"
                  className="composer-ref__remove"
                  aria-label={`移除引用 ${refLabel(ref)}`}
                  onClick={() => {
                    onProjectRefsChange(
                      projectRefs.filter((entry) => !sameRef(entry, ref))
                    );
                    setRefsError(null);
                  }}
                >
                  <X size={11} aria-hidden="true" />
                </button>
              </li>
            ))}
          </ul>
        ) : null}
        {refsOpen ? (
          <div
            className="composer-refs-form"
            role="group"
            aria-label="添加项目引用"
            onKeyDown={(event) => {
              if (event.key !== 'Escape' || event.defaultPrevented) return;
              event.preventDefault();
              event.stopPropagation();
              setRefsOpen(false);
              setRefsError(null);
              textareaRef.current?.focus();
            }}
          >
            <input
              className="composer-refs-form__path"
              value={refPath}
              aria-label="项目相对路径"
              placeholder="搜索或输入工作区文件，例如 src/app.ts…"
              spellCheck={false}
              onChange={(event) => {
                setRefPath(event.target.value);
                setRefsError(null);
              }}
            />
            {refCandidates.length > 0 ? (
              <ul
                className="composer-ref-candidates"
                role="listbox"
                aria-label="可引用的工作区文件"
              >
                {refCandidates.map((candidate) => (
                  <li
                    key={candidate.path}
                    role="option"
                    aria-selected={refPath === candidate.path}
                    className="composer-ref-candidates__row"
                  >
                    <button
                      type="button"
                      className="composer-ref-candidates__main"
                      onClick={() => {
                        setRefPath(candidate.path);
                        setRefsError(null);
                      }}
                      onDoubleClick={() => addWholeRef(candidate.path)}
                    >
                      <FileText size={12} aria-hidden="true" />
                      <span>{candidate.path}</span>
                      {candidate.gitStatus !== undefined ? (
                        <small>{gitStatusShortCode(candidate.gitStatus)}</small>
                      ) : null}
                    </button>
                    <button
                      type="button"
                      className="composer-ref-candidates__whole"
                      onClick={() => addWholeRef(candidate.path)}
                    >
                      引用整份
                    </button>
                  </li>
                ))}
              </ul>
            ) : null}
            <div className="composer-refs-form__actions">
              <input
                className="composer-refs-form__line"
                value={refStart}
                aria-label="起始行（可选）"
                placeholder="起始行"
                inputMode="numeric"
                onChange={(event) => {
                  setRefStart(event.target.value);
                  setRefsError(null);
                }}
              />
              <input
                className="composer-refs-form__line"
                value={refEnd}
                aria-label="结束行（可选）"
                placeholder="结束行"
                inputMode="numeric"
                onChange={(event) => {
                  setRefEnd(event.target.value);
                  setRefsError(null);
                }}
              />
              <button type="button" className="quiet-button" onClick={addRef}>
                添加引用
              </button>
              <button
                type="button"
                className="quiet-button"
                onClick={() => {
                  setRefsOpen(false);
                  setRefsError(null);
                  textareaRef.current?.focus();
                }}
              >
                取消
              </button>
            </div>
          </div>
        ) : null}
        {refsError ? (
          <p className="composer-error composer-error--inline" role="alert">
            {refsError}
          </p>
        ) : null}
        {projectContext && !projectContext.authorized ? (
          <p className="composer-hint" role="status">
            项目文件读取未授权；请由服务启动方设置 SIDERA_PROJECT_ROOT 后重启。当前仍可发送普通文本。
          </p>
        ) : null}
        {suggestionsOpen && suggestionPrefix !== null && suggestionsContextCurrent ? (
          <div
            className="composer-suggestions"
            id="composer-directory-suggestions"
            ref={suggestionsRef}
          >
            <div className="composer-suggestions__header">
              <span>授权目录根</span>
              <span>仅显示启动方授权的项目根</span>
            </div>
            {directorySuggestionsState === 'loading' ||
            directorySuggestionsState === 'idle' ? (
              <p className="composer-suggestions__status" role="status">
                正在读取授权目录根…
              </p>
            ) : directorySuggestionsState === 'error' ? (
              <p className="composer-suggestions__status" role="status">
                目录根建议暂不可用；仍可手动输入 /cd。
              </p>
            ) : suggestionOptions.length === 0 ? (
              <p className="composer-suggestions__status" role="status">
                没有可显示的授权目录根；仍可手动输入 /cd。
              </p>
            ) : (
              <div
                className="composer-suggestions__list"
                role="listbox"
                aria-label="授权目录根"
              >
                {suggestionOptions.map((option, index) => (
                  <button
                    key={option.path}
                    ref={(node) => {
                      suggestionOptionRefs.current[index] = node;
                    }}
                    id={`composer-directory-option-${index}`}
                    type="button"
                    role="option"
                    aria-selected={index === activeSuggestion}
                    className={`composer-suggestion${
                      index === activeSuggestion ? ' is-active' : ''
                    }`}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => selectSuggestion(option)}
                  >
                    {index === activeSuggestion ? (
                      <Check size={14} aria-hidden="true" />
                    ) : (
                      <Folder size={14} aria-hidden="true" />
                    )}
                    <span className="composer-suggestion__text">
                      <span className="composer-suggestion__label">{option.label}</span>
                      <span
                        className="composer-suggestion__path"
                        title={option.path}
                      >
                        {option.path}
                      </span>
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>
        ) : null}
        {slashMenuOpen ? (
          <div
            className="composer-suggestions composer-slash-menu"
            id="composer-slash-menu"
            ref={slashMenuRef}
          >
            <div className="composer-suggestions__header">
              <span>斜杠命令与技能</span>
              <span>↑↓ 选择 · Enter / Tab 插入 · Esc 关闭</span>
            </div>
            <div
              className="composer-suggestions__list"
              role="listbox"
              aria-label="斜杠命令与技能"
            >
              {(() => {
                const commandItems = slashOptions.filter((item) => item.group === 'command');
                const skillItems = slashOptions.filter((item) => item.group === 'skill');
                return (
                  <>
                    {commandItems.length > 0 ? (
                      <div className="composer-slash__group-label" aria-hidden="true">
                        对话命令
                      </div>
                    ) : null}
                    {slashOptions.map((item, index) => {
                      const prev = slashOptions[index - 1];
                      const showSkillHeader =
                        item.group === 'skill' && (prev === undefined || prev.group !== 'skill');
                      const isActive = index === activeSlashIndex;
                      const itemDisabled = item.group === 'command' && item.disabled === true;
                      return (
                        <div key={item.key}>
                          {showSkillHeader && skillItems.length > 0 ? (
                            <div className="composer-slash__group-label" aria-hidden="true">
                              已挂载技能
                            </div>
                          ) : null}
                          <button
                            ref={(node) => {
                              slashOptionRefs.current[index] = node;
                            }}
                            id={`composer-slash-option-${index}`}
                            type="button"
                            role="option"
                            aria-selected={isActive}
                            aria-disabled={itemDisabled || undefined}
                            className={`composer-suggestion composer-slash__option${
                              isActive ? ' is-active' : ''
                            }${itemDisabled ? ' is-disabled' : ''}`}
                            onMouseDown={(event) => event.preventDefault()}
                            onClick={() => selectSlashItem(item)}
                          >
                            {item.group === 'skill' ? (
                              <Sparkles size={14} aria-hidden="true" />
                            ) : (
                              <Terminal size={14} aria-hidden="true" />
                            )}
                            <span className="composer-suggestion__text">
                              <span className="composer-suggestion__label-row">
                                <span className="composer-suggestion__label">{item.label}</span>
                                {itemDisabled && item.disabledReason ? (
                                  <span className="composer-slash__disabled-reason">
                                    {item.disabledReason}
                                  </span>
                                ) : null}
                              </span>
                              <span className="composer-suggestion__path">
                                {item.description}
                              </span>
                            </span>
                          </button>
                        </div>
                      );
                    })}
                  </>
                );
              })()}
            </div>
          </div>
        ) : null}
        {atMenuOpen ? (
          <div
            className="composer-suggestions composer-at-menu"
            id="composer-at-menu"
            ref={atMenuRef}
          >
            <div className="composer-suggestions__header">
              <span>工作区文件引用</span>
              <span>↑↓ 选择 · Enter / Tab 插入 · Esc 关闭</span>
            </div>
            {mentionLoading && atOptions.length === 0 ? (
              <p className="composer-suggestions__status" role="status">
                正在索引工作区文件…
              </p>
            ) : atOptions.length === 0 ? (
              <p className="composer-suggestions__status" role="status">
                没有匹配的工作区文件；继续输入或按 Esc 关闭。
              </p>
            ) : (
              <div
                className="composer-suggestions__list"
                role="listbox"
                aria-label="工作区文件候选"
              >
                {atOptions.map((candidate, index) => {
                  const isActive = index === activeAtIndex;
                  const attachAsRef =
                    candidate.referenceable && canReference && projectRefs.length < 20;
                  return (
                    <button
                      key={candidate.path}
                      ref={(node) => {
                        atOptionRefs.current[index] = node;
                      }}
                      id={`composer-at-option-${index}`}
                      type="button"
                      role="option"
                      aria-selected={isActive}
                      className={`composer-suggestion composer-at__option${
                        isActive ? ' is-active' : ''
                      }`}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => selectAtCandidate(candidate)}
                    >
                      <FileText size={14} aria-hidden="true" />
                      <span className="composer-suggestion__text">
                        <span className="composer-suggestion__label">
                          {candidate.name}
                          {candidate.gitStatus ? (
                            <span
                              className={`composer-at__git composer-at__git--${candidate.gitStatus}`}
                            >
                              {gitStatusShortCode(candidate.gitStatus)}
                            </span>
                          ) : null}
                        </span>
                        <span className="composer-suggestion__path" title={candidate.path}>
                          {candidate.path}
                        </span>
                      </span>
                      <span className="composer-at__mode">
                        {attachAsRef ? '@ 引用' : '插入路径'}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        ) : null}
        <textarea
          ref={textareaRef}
          value={value}
          aria-label={`给 ${roleName} 发消息`}
          aria-autocomplete="list"
          aria-expanded={
            dirMenuVisible || slashMenuOpen || (atMenuOpen && atOptions.length > 0)
          }
          aria-controls={
            dirMenuVisible
              ? 'composer-directory-suggestions'
              : slashMenuOpen
                ? 'composer-slash-menu'
                : atMenuOpen && atOptions.length > 0
                  ? 'composer-at-menu'
                  : undefined
          }
          aria-activedescendant={
            activeSuggestion >= 0 && dirMenuVisible
              ? `composer-directory-option-${activeSuggestion}`
              : activeSlashIndex >= 0 && slashMenuOpen
                ? `composer-slash-option-${activeSlashIndex}`
                : activeAtIndex >= 0 && atMenuOpen && atOptions.length > 0
                  ? `composer-at-option-${activeAtIndex}`
                  : undefined
          }
          placeholder={
            disabled
              ? '此聊天已归档，不能继续发送。'
              : activeSkill !== null
                ? `使用 /${activeSkill} 描述任务，或直接回车执行…`
                : `给 ${roleName} 发消息（/ 调用命令或技能，@ 引用工作区文件）`
          }
          rows={1}
          spellCheck={false}
          disabled={disabled}
          onChange={(event) => {
            const nextCursor = syncCursorFromInput(event.target, value);
            handleValueChange(event.target.value, nextCursor);
          }}
          onClick={(event) => {
            syncCursorFromInput(event.currentTarget);
          }}
          onSelect={(event) => {
            syncCursorFromInput(event.currentTarget);
          }}
          onFocus={(event) => {
            syncCursorFromInput(event.currentTarget);
            if (
              !suggestionsOpen &&
              !suggestionsDismissed &&
              suggestionPrefix !== null
            ) {
              openSuggestions(suggestionPrefix);
            }
          }}
          onBlur={() => {
            if (!suggestionsOpen && !slashMenuOpen && !atMenuOpen) return;
            window.setTimeout(() => {
              if (
                suggestionsOpen &&
                !suggestionsRef.current?.contains(document.activeElement)
              ) {
                setSuggestionsOpen(false);
                setSuggestionsDismissed(true);
                setActiveSuggestion(-1);
                onCloseDirectorySuggestions();
              }
              if (
                slashMenuOpen &&
                !slashMenuRef.current?.contains(document.activeElement) &&
                document.activeElement !== textareaRef.current
              ) {
                setSlashDismissed(true);
              }
              if (
                atMenuOpen &&
                !atMenuRef.current?.contains(document.activeElement) &&
                document.activeElement !== textareaRef.current
              ) {
                setAtDismissed(true);
              }
            }, 0);
          }}
          onPaste={(event) => {
            const files = [...event.clipboardData.files];
            if (files.length > 0) {
              event.preventDefault();
              void onFiles(files);
              return;
            }
            const text = event.clipboardData.getData('text/plain');
            if (text !== '' && largePaste(text)) {
              event.preventDefault();
              addPastedBlock(text);
            }
          }}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={(event) => {
            composingRef.current = false;
            syncCursorFromInput(event.currentTarget);
          }}
          onKeyDown={handleKeyDown}
          onKeyUp={(event) => {
            if (event.key === 'Enter') enterSelectionGuardRef.current = false;
            if (!isComposingKey(event)) {
              syncCursorFromInput(event.currentTarget);
            }
          }}
        />
        <div className="composer__footer">
          <div className="composer__left">
            <input
              ref={fileRef}
              type="file"
              multiple
              accept=".txt,.md,.png,text/plain,text/markdown,image/png"
              className="composer__file-input"
              aria-label="选择附件文件"
              onChange={(event) => {
                const files = [...(event.target.files ?? [])];
                event.target.value = '';
                if (files.length > 0) void onFiles(files);
              }}
            />
            <div className="composer-plus-anchor">
              <button
                ref={plusTriggerRef}
                type="button"
                className={`composer-plus${plusOpen ? ' is-open' : ''}`}
                aria-label="添加附件或引用"
                aria-haspopup="menu"
                aria-expanded={plusOpen}
                title="添加附件或引用"
                disabled={disabled}
                onClick={() => setPlusOpen((open) => !open)}
              >
                <Plus size={16} aria-hidden="true" />
              </button>
              {plusOpen ? (
                <div
                  ref={plusMenuRef}
                  className="composer-popover composer-plus-menu"
                  role="menu"
                  aria-label="添加附件或引用"
                  style={plusMenuStyle}
                >
                  <button
                    type="button"
                    role="menuitem"
                    disabled={disabled}
                    title={imageHint ?? '文本或 PNG 附件'}
                    onClick={() => {
                      setPlusOpen(false);
                      fileRef.current?.click();
                    }}
                  >
                    <Paperclip size={15} aria-hidden="true" />
                    <span>
                      <strong>上传附件</strong>
                      <small>{imageHint ?? '文本或 PNG 附件'}</small>
                    </span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    disabled={disabled || !canReference}
                    title={canReference ? undefined : '请先选择工作区目录'}
                    onClick={() => {
                      setPlusOpen(false);
                      setRefsError(null);
                      setRefsOpen((open) => {
                        const next = !open;
                        if (next) {
                          void onRequestMentionCandidates?.();
                        } else {
                          window.requestAnimationFrame(() =>
                            textareaRef.current?.focus()
                          );
                        }
                        return next;
                      });
                    }}
                  >
                    <FileText size={15} aria-hidden="true" />
                    <span>
                      <strong>引用工作区文件</strong>
                      <small>相对路径与可选行号</small>
                    </span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    disabled={disabled}
                    onClick={insertAtMention}
                  >
                    <AtSign size={15} aria-hidden="true" />
                    <span>
                      <strong>提及工作区文件</strong>
                      <small>输入 @ 快速选择文件</small>
                    </span>
                  </button>
                  {mountedSkillsReady && mountedSkills.length > 0 ? (
                    <>
                      <div className="composer-slash__group-label" aria-hidden="true">
                        已挂载技能
                      </div>
                      {mountedSkills.map((skill) => (
                        <button
                          key={`plus-skill:${skill.name}`}
                          type="button"
                          role="menuitem"
                          disabled={disabled}
                          onClick={() => {
                            setPlusOpen(false);
                            setActiveSkill(skill.name);
                            window.requestAnimationFrame(() =>
                              textareaRef.current?.focus()
                            );
                          }}
                        >
                          <Sparkles size={15} aria-hidden="true" />
                          <span>
                            <strong>{skill.displayName ?? skill.name}</strong>
                            <small>挂载技能 · /{skill.name}</small>
                          </span>
                        </button>
                      ))}
                    </>
                  ) : null}
                </div>
              ) : null}
            </div>
            {rolePopover !== null ? (
              <ComposerRolePopover
                {...rolePopover}
                onReturnFocus={() => textareaRef.current?.focus()}
              />
            ) : null}
            {modelEffortPopover !== null ? (
              <ComposerModelEffortPopover
                {...modelEffortPopover}
                externalOpenSignal={modelOpenSignal + localModelOpenSignal}
              />
            ) : onOpenSettings ? (
              <button
                type="button"
                className="composer__model-pill composer-ghost-pill"
                aria-label="模型与思考设置"
                title={modelSummaryTitle ?? '调整当前对话的模型与思考强度'}
                onClick={onOpenSettings}
              >
                <span className="composer-model-trigger__text">
                  {modelSummaryLabel ?? '模型与思考'}
                </span>
                <ChevronDown
                  size={14}
                  className="composer-model-trigger__caret"
                  aria-hidden="true"
                />
              </button>
            ) : null}
            {onChangePermissionMode !== undefined && permissionMode !== undefined ? (
              <PermissionModeMenu
                value={permissionMode}
                isOverride={permissionModeIsOverride}
                supportedModes={permissionSupportedModes}
                disabled={disabled}
                disabledReason={permissionDisabledReason}
                busy={permissionBusy || compacting}
                externalOpenSignal={permissionOpenSignal}
                onSelect={onChangePermissionMode}
                onReturnFocus={() => textareaRef.current?.focus()}
                buttonClassName="composer-ghost-pill"
              />
            ) : null}
            {stashable ? (
              <button
                type="button"
                className="composer-pill composer-ghost-pill composer-stash-action"
                aria-label="暂存当前草稿"
                title="把当前草稿与引用暂存起来，稍后可恢复"
                disabled={disabled}
                onClick={stashCurrentDraft}
              >
                <Archive size={13} aria-hidden="true" />
                暂存
              </button>
            ) : null}
            {stashEntries.length > 0 ? (
              <ComposerStashMenu
                entries={stashEntries}
                disabled={disabled}
                onRestore={restoreStashedDraft}
                onDelete={deleteStashedDraft}
                onReturnFocus={() => textareaRef.current?.focus()}
              />
            ) : null}
          </div>
          <div className="composer__actions">
            {onCompactContext !== undefined ? (
              <ContextUsageRing
                contextUsage={contextUsage}
                manualCompactionSupported={manualCompactionSupported}
                manualCompactionDisabledReason={manualCompactionDisabledReason}
                compacting={compacting}
                error={compactionError}
                onCompact={onCompactContext}
              />
            ) : null}
            {interruptEligible ? (
              <button
                type="button"
                className="composer__priority"
                aria-label="中断并发送当前消息"
                title="中断当前轮，并把这条消息优先排队；不会重复提交内容"
                disabled={!canInterrupt}
                onClick={() => void interruptAndSend()}
              >
                <Zap size={14} aria-hidden="true" />
                <span>{interrupting ? '中断中…' : '中断并发送'}</span>
              </button>
            ) : null}
            {running ? (
              <button
                type="button"
                className="composer__stop"
                aria-label="停止当前轮"
                title="停止当前轮并暂停队列"
                disabled={stopping}
                onClick={() => void onStop()}
              >
                <Square size={14} aria-hidden="true" />
                <span>{stopping ? '停止中…' : '停止'}</span>
              </button>
            ) : null}
            <button
              type="button"
              className="composer__send"
              aria-label="发送消息"
              title={
                disabled
                  ? '聊天已归档'
                  : blockedReason ??
                    (localCommand !== null
                      ? localCommandConflict
                        ? '请先移除项目引用或附件'
                        : '提交本机命令'
                      : skillBlocked
                        ? !mountedSkillsReady
                          ? '正在核验已选技能可用性…'
                          : `当前技能 /${activeSkill} 未挂载或不可用`
                        : directoryIntent.kind === 'invalid'
                          ? directoryIntent.message
                          : validDirectoryCommand
                            ? '提交目录命令'
                            : commandLike
                              ? '请使用“作为普通消息发送”'
                              : '发送消息')
              }
              disabled={!canSend}
              onClick={() => void submit()}
            >
              <ArrowUp size={17} aria-hidden="true" />
            </button>
          </div>
        </div>
      </div>
      {previewBlock !== undefined && typeof document !== 'undefined'
        ? createPortal(
            <div
              className="composer-paste-preview"
              role="presentation"
              onMouseDown={(event) => {
                if (event.target !== event.currentTarget) return;
                event.preventDefault();
                setPreviewBlockId(null);
              }}
            >
              <section
                className="composer-paste-preview__dialog"
                role="dialog"
                aria-modal="true"
                aria-label="粘贴文本预览"
              >
                <header className="composer-paste-preview__head">
                  <strong>粘贴文本 · {previewBlock.lineCount} 行</strong>
                  <button
                    ref={previewCloseRef}
                    type="button"
                    className="icon-button"
                    aria-label="关闭粘贴文本预览"
                    title="关闭粘贴文本预览"
                    onClick={() => setPreviewBlockId(null)}
                  >
                    <X size={16} aria-hidden="true" />
                  </button>
                </header>
                <pre>{previewBlock.text}</pre>
              </section>
            </div>,
            document.body
          )
        : null}
      {lightbox !== null && typeof document !== 'undefined'
        ? createPortal(
            <AttachmentLightbox
              src={lightbox.src}
              filename={lightbox.filename}
              onClose={() => setLightbox(null)}
              returnFocusRef={lightboxReturnFocusRef}
            />,
            document.body
          )
        : null}
    </div>
  );
}
