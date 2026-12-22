import { useCallback, useEffect, useRef, useState, type DragEvent as ReactDragEvent, type RefObject } from 'react';
import {
  File as FileIcon,
  FileArchive,
  FileImage,
  FileSpreadsheet,
  FileText,
  Upload,
  X
} from 'lucide-react';
import { id } from '../../shared/core';
import {
  formatBytes,
  formatSpeed,
  isImageUploadFile,
  type ChatUploadOutcome
} from '../../shared/upload-client';

export interface PendingUpload {
  readonly id: string;
  readonly file: File;
  readonly kind: 'image' | 'document';
  readonly previewUrl?: string;
  readonly progress: number;
  readonly loaded: number;
  readonly total: number;
  readonly bytesPerSecond: number;
  readonly status: 'pending' | 'uploading' | 'done' | 'error' | 'cancelled';
  readonly error?: string;
  readonly taskId?: string;
  readonly outcome?: ChatUploadOutcome;
  readonly uploadedChatId?: string;
  readonly uploadedScopePrefix?: string;
}

export interface ComposerUploadsController {
  readonly pending: readonly PendingUpload[];
  readonly dragging: boolean;
  readonly addFiles: (files: FileList | readonly File[] | null | undefined) => void;
  readonly remove: (uploadId: string) => void;
  readonly clear: () => void;
  readonly clearSubmitted: (
    uploadIds: readonly string[],
    handoff?: { readonly scopePrefix: string; readonly chatId: string }
  ) => void;
  readonly update: (uploadId: string, patch: Partial<PendingUpload>) => void;
  readonly openImagePicker: () => void;
  readonly openDocumentPicker: () => void;
  readonly dropProps: {
    readonly onDragEnter: (event: ReactDragEvent<HTMLElement>) => void;
    readonly onDragOver: (event: ReactDragEvent<HTMLElement>) => void;
    readonly onDragLeave: (event: ReactDragEvent<HTMLElement>) => void;
    readonly onDrop: (event: ReactDragEvent<HTMLElement>) => void;
  };
  readonly imageInputRef: RefObject<HTMLInputElement | null>;
  readonly documentInputRef: RefObject<HTMLInputElement | null>;
}

function hasFilePayload(event: ReactDragEvent<HTMLElement>): boolean {
  const dataTransfer = event.dataTransfer;
  if (!dataTransfer) return false;
  const types = Array.from(dataTransfer.types || []);
  if (types.includes('Files')) return true;
  return Boolean(dataTransfer.files && dataTransfer.files.length > 0);
}

export const PENDING_UPLOAD_STASH_TTL_MS = 30_000;

interface PendingUploadStashEntry {
  readonly items: PendingUpload[];
  readonly timer: ReturnType<typeof setTimeout>;
}

const pendingUploadStash = new Map<string, PendingUploadStashEntry>();

function pendingStashKey(scopePrefix: string, chatId: string): string {
  return `${scopePrefix}::${chatId}`;
}

function revokePreviewItems(items: readonly PendingUpload[]): void {
  if (typeof URL === 'undefined' || typeof URL.revokeObjectURL !== 'function') return;
  for (const item of items) {
    if (!item.previewUrl) continue;
    try {
      URL.revokeObjectURL(item.previewUrl);
    } catch {
      /* ignore */
    }
  }
}

/** Moves unsubmitted uploads (and preview URL ownership) across a new-chat navigation. */
export function stashPendingUploadsForChat(
  scopePrefix: string,
  chatId: string,
  items: readonly PendingUpload[]
): void {
  if (!scopePrefix || !chatId || items.length === 0) return;
  const key = pendingStashKey(scopePrefix, chatId);
  const existing = pendingUploadStash.get(key);
  if (existing) {
    clearTimeout(existing.timer);
    pendingUploadStash.delete(key);
    revokePreviewItems(existing.items);
  }
  const copy = [...items];
  const timer = setTimeout(() => {
    const entry = pendingUploadStash.get(key);
    if (!entry) return;
    pendingUploadStash.delete(key);
    revokePreviewItems(entry.items);
  }, PENDING_UPLOAD_STASH_TTL_MS);
  pendingUploadStash.set(key, { items: copy, timer });
}

export function takePendingUploadsForChat(scopePrefix: string, chatId: string): PendingUpload[] {
  if (!scopePrefix || !chatId) return [];
  const key = pendingStashKey(scopePrefix, chatId);
  const entry = pendingUploadStash.get(key);
  if (!entry) return [];
  clearTimeout(entry.timer);
  pendingUploadStash.delete(key);
  return [...entry.items];
}

export function clearPendingUploadsStash(): void {
  for (const entry of pendingUploadStash.values()) {
    clearTimeout(entry.timer);
    revokePreviewItems(entry.items);
  }
  pendingUploadStash.clear();
}

export function useComposerUploads(options?: {
  readonly chatId?: string;
  readonly scopePrefix?: string;
}): ComposerUploadsController {
  const handoffChatId = options?.chatId || '';
  const handoffPrefix = options?.scopePrefix || '';
  const [pending, setPending] = useState<PendingUpload[]>(() =>
    handoffChatId && handoffPrefix
      ? takePendingUploadsForChat(handoffPrefix, handoffChatId)
      : []
  );
  const pendingRef = useRef<PendingUpload[]>(pending);
  pendingRef.current = pending;
  const [dragging, setDragging] = useState(false);
  const previewUrls = useRef(new Map<string, string>());
  const initialPreviewDone = useRef(false);
  if (!initialPreviewDone.current) {
    initialPreviewDone.current = true;
    for (const item of pending) {
      if (item.previewUrl) previewUrls.current.set(item.id, item.previewUrl);
    }
  }
  const lastHandoffKey = useRef(
    handoffChatId && handoffPrefix ? pendingStashKey(handoffPrefix, handoffChatId) : ''
  );
  const dragDepth = useRef(0);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const documentInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    const key =
      handoffChatId && handoffPrefix ? pendingStashKey(handoffPrefix, handoffChatId) : '';
    if (!key || key === lastHandoffKey.current) return;
    lastHandoffKey.current = key;
    const taken = takePendingUploadsForChat(handoffPrefix, handoffChatId);
    if (taken.length === 0) return;
    for (const item of taken) {
      if (item.previewUrl) previewUrls.current.set(item.id, item.previewUrl);
    }
    setPending((previous) => {
      const existing = new Set(previous.map((item) => item.id));
      const additions = taken.filter((item) => !existing.has(item.id));
      if (additions.length === 0) return previous;
      const next = [...previous, ...additions];
      pendingRef.current = next;
      return next;
    });
  }, [handoffChatId, handoffPrefix]);

  const revokeUrl = useCallback((uploadId: string, explicitUrl?: string) => {
    const url = explicitUrl ?? previewUrls.current.get(uploadId);
    if (url && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      try {
        URL.revokeObjectURL(url);
      } catch {
        /* ignore revoke failures */
      }
    }
    previewUrls.current.delete(uploadId);
  }, []);

  const addFiles = useCallback((filesInput: FileList | readonly File[] | null | undefined) => {
    if (!filesInput) return;
    const files = Array.from(filesInput as ArrayLike<File>);
    if (files.length === 0) return;
    const next: PendingUpload[] = [];
    for (const file of files) {
      if (!file) continue;
      const uploadId = id();
      const kind: 'image' | 'document' = isImageUploadFile(file) ? 'image' : 'document';
      let previewUrl: string | undefined;
      if (
        kind === 'image' &&
        typeof URL !== 'undefined' &&
        typeof URL.createObjectURL === 'function'
      ) {
        try {
          const created = URL.createObjectURL(file);
          if (created) {
            previewUrl = created;
            previewUrls.current.set(uploadId, created);
          }
        } catch {
          previewUrl = undefined;
        }
      }
      next.push({
        id: uploadId,
        file,
        kind,
        previewUrl,
        progress: 0,
        loaded: 0,
        total: file.size || 0,
        bytesPerSecond: 0,
        status: 'pending'
      });
    }
    if (next.length > 0) setPending((previous) => [...previous, ...next]);
  }, []);

  const remove = useCallback(
    (uploadId: string) => {
      revokeUrl(uploadId);
      setPending((previous) => previous.filter((item) => item.id !== uploadId));
    },
    [revokeUrl]
  );

  const clear = useCallback(() => {
    for (const uploadId of Array.from(previewUrls.current.keys())) revokeUrl(uploadId);
    previewUrls.current.clear();
    setPending([]);
  }, [revokeUrl]);

  const clearSubmitted = useCallback(
    (
      uploadIds: readonly string[],
      handoff?: { readonly scopePrefix: string; readonly chatId: string }
    ) => {
      const submitted = new Set(uploadIds);
      const snapshot = pendingRef.current;
      const remaining = snapshot.filter((item) => !submitted.has(item.id));
      if (handoff && handoff.scopePrefix && handoff.chatId && remaining.length > 0) {
        for (const item of remaining) {
          // Transfer preview URL ownership to the handoff slot without revoking it.
          previewUrls.current.delete(item.id);
        }
        stashPendingUploadsForChat(handoff.scopePrefix, handoff.chatId, remaining);
        for (const item of snapshot) {
          if (submitted.has(item.id)) revokeUrl(item.id);
        }
        pendingRef.current = [];
        setPending([]);
        return;
      }
      if (submitted.size === 0) return;
      for (const item of snapshot) {
        if (submitted.has(item.id)) {
          revokeUrl(item.id);
          pendingRef.current = pendingRef.current.filter((entry) => entry.id !== item.id);
        }
      }
      setPending((previous) => previous.filter((item) => !submitted.has(item.id)));
    },
    [revokeUrl]
  );

  const update = useCallback((uploadId: string, patch: Partial<PendingUpload>) => {
    setPending((previous) =>
      previous.map((item) => (item.id === uploadId ? { ...item, ...patch, id: uploadId, file: item.file } : item))
    );
  }, []);

  const openImagePicker = useCallback(() => {
    imageInputRef.current?.click();
  }, []);

  const openDocumentPicker = useCallback(() => {
    documentInputRef.current?.click();
  }, []);

  useEffect(() => {
    return () => {
      for (const url of Array.from(previewUrls.current.values())) {
        if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
          try {
            URL.revokeObjectURL(url);
          } catch {
            /* ignore */
          }
        }
      }
      previewUrls.current.clear();
    };
  }, []);

  const dropProps = {
    onDragEnter(event: ReactDragEvent<HTMLElement>) {
      if (!hasFilePayload(event)) return;
      event.preventDefault();
      dragDepth.current += 1;
      setDragging(true);
    },
    onDragOver(event: ReactDragEvent<HTMLElement>) {
      if (!hasFilePayload(event)) return;
      event.preventDefault();
      setDragging(true);
      if (event.dataTransfer) {
        try {
          event.dataTransfer.dropEffect = 'copy';
        } catch {
          /* ignore */
        }
      }
    },
    onDragLeave(event: ReactDragEvent<HTMLElement>) {
      if (!hasFilePayload(event)) return;
      dragDepth.current = Math.max(0, dragDepth.current - 1);
      if (dragDepth.current === 0) setDragging(false);
    },
    onDrop(event: ReactDragEvent<HTMLElement>) {
      event.preventDefault();
      dragDepth.current = 0;
      setDragging(false);
      const files = event.dataTransfer?.files;
      if (files && files.length > 0) addFiles(files);
    }
  };

  return {
    pending,
    dragging,
    addFiles,
    remove,
    clear,
    clearSubmitted,
    update,
    openImagePicker,
    openDocumentPicker,
    dropProps,
    imageInputRef,
    documentInputRef
  };
}

function DocumentIcon({ file }: { readonly file: File }) {
  const name = (file.name || '').toLowerCase();
  const type = (file.type || '').toLowerCase();
  if (type.startsWith('image/')) return <FileImage aria-hidden="true" />;
  if (/\.(zip|tar|gz|tgz|rar|7z)$/.test(name) || type.includes('zip') || type.includes('compressed')) {
    return <FileArchive aria-hidden="true" />;
  }
  if (/\.(xlsx?|csv|tsv)$/.test(name) || type.includes('spreadsheet') || type === 'text/csv') {
    return <FileSpreadsheet aria-hidden="true" />;
  }
  if (
    /\.(pdf|docx?|pptx?|md|txt|rtf|json|ya?ml)$/.test(name) ||
    type.startsWith('text/') ||
    type === 'application/pdf' ||
    type.includes('word') ||
    type.includes('presentation')
  ) {
    return <FileText aria-hidden="true" />;
  }
  return <FileIcon aria-hidden="true" />;
}

export function ComposerUploads({
  uploads,
  onCancelUpload
}: {
  readonly uploads: ComposerUploadsController;
  readonly onCancelUpload?: (item: PendingUpload) => void;
}) {
  const { pending, dragging, remove, addFiles, imageInputRef, documentInputRef } = uploads;
  return (
    <>
      <input
        ref={imageInputRef}
        className="peerFileInput"
        type="file"
        accept="image/*,.heic,.heif"
        multiple
        aria-label="拍照或选择图片"
        onChange={(event) => {
          const input = event.currentTarget;
          const picked = Array.from(input.files ?? []);
          input.value = '';
          if (picked.length > 0) addFiles(picked);
        }}
      />
      <input
        ref={documentInputRef}
        className="peerFileInput"
        type="file"
        multiple
        aria-label="选择文档或大文件"
        onChange={(event) => {
          const input = event.currentTarget;
          const picked = Array.from(input.files ?? []);
          input.value = '';
          if (picked.length > 0) addFiles(picked);
        }}
      />
      {dragging && (
        <div className="peerDropOverlay" role="status">
          <Upload aria-hidden="true" />
          <strong>松手即可上传图片或文件</strong>
          <small>支持任意格式，大文件流式直传</small>
        </div>
      )}
      {pending.map((item) => (
        <div
          key={item.id}
          className={`chip peerUploadCard ${item.status}`}
          data-upload-id={item.id}
          title={item.file.name}
        >
          {item.kind === 'image' && item.previewUrl ? (
            <img className="peerUploadThumb" src={item.previewUrl} alt="" />
          ) : (
            <span className="peerUploadIcon" aria-hidden="true">
              <DocumentIcon file={item.file} />
            </span>
          )}
          <span className="peerUploadInfo grow">
            <span className="peerUploadName cut">{item.file.name}</span>
            <small className="cut">
              {formatBytes(item.file.size)}
              {item.status === 'uploading'
                ? ` · ${Math.round(item.progress)}% · ${formatSpeed(item.bytesPerSecond)}`
                : item.status === 'error'
                  ? ` · ${item.error || '上传失败'}`
                  : item.status === 'cancelled'
                    ? ' · 已取消'
                    : ''}
            </small>
            {item.status === 'uploading' && (
              <progress
                value={item.progress}
                max={100}
                aria-label={`${item.file.name} 上传进度`}
              />
            )}
          </span>
          {item.status === 'uploading' ? (
            <button
              type="button"
              className="peerCardBtn"
              aria-label={`取消上传 ${item.file.name}`}
              onClick={() => onCancelUpload?.(item)}
            >
              取消
            </button>
          ) : (
            <button
              type="button"
              className="peerUploadAction"
              aria-label={`移除 ${item.file.name}`}
              title="移除"
              onClick={() => remove(item.id)}
            >
              <X aria-hidden="true" />
            </button>
          )}
        </div>
      ))}
    </>
  );
}
