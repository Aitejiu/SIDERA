import type {
  ApiErrorPayload,
  UploadedFileDto,
  WorkspaceUploadResponse
} from '../types';
import {
  beginLocalTransfer,
  finishLocalTransfer,
  registerLocalTransferAbort,
  updateLocalTransfer
} from './transferBus';

function parseErrorBody(text: string, fallback: string): string {
  if (!text) return fallback;
  try {
    const parsed = JSON.parse(text) as Partial<ApiErrorPayload>;
    if (typeof parsed.message === 'string' && parsed.message.length > 0) return parsed.message;
    if (typeof parsed.error === 'string' && parsed.error.length > 0) return parsed.error;
  } catch {
    // Plain text error.
  }
  return text;
}

async function streamUpload<T>(options: {
  readonly url: string;
  readonly file: File;
  readonly label: string;
  readonly onProgress?: (progress: number) => void;
}): Promise<T> {
  const transferId = beginLocalTransfer({
    kind: 'upload',
    label: options.label,
    fileName: options.file.name,
    bytesTotal: options.file.size
  });
  const controller = new AbortController();
  registerLocalTransferAbort(transferId, () => controller.abort());
  const startedAt = Date.now();
  let uploadedBytes = 0;
  const report = (): void => {
    const elapsed = Math.max(1, Date.now() - startedAt);
    const progress = options.file.size > 0 ? Math.min(1, uploadedBytes / options.file.size) : 0;
    updateLocalTransfer(transferId, {
      progress,
      bytesTransferred: uploadedBytes,
      bytesTotal: options.file.size,
      speedBps: Math.round((uploadedBytes / elapsed) * 1000)
    });
    options.onProgress?.(progress);
  };
  report();
  let body: BodyInit = options.file;
  let streaming = false;
  const fileWithStream = options.file as File & {
    readonly stream?: () => ReadableStream<Uint8Array>;
  };
  if (
    typeof ReadableStream !== 'undefined' &&
    typeof fileWithStream.stream === 'function' &&
    options.file.size > 0
  ) {
    try {
      const reader = fileWithStream.stream().getReader();
      body = new ReadableStream<Uint8Array>({
        async pull(controllerStream) {
          try {
            const next = await reader.read();
            if (next.done) {
              controllerStream.close();
              return;
            }
            if (next.value) {
              uploadedBytes += next.value.byteLength;
              report();
              controllerStream.enqueue(next.value);
            }
          } catch (error) {
            controllerStream.error(error);
          }
        }
      }) as BodyInit;
      streaming = true;
    } catch {
      body = options.file;
    }
  }
  try {
    const init: RequestInit & { readonly duplex?: 'half' } = {
      method: 'POST',
      headers: {
        'content-type': 'application/x-sidera-stream',
        'x-sidera-filename': encodeURIComponent(options.file.name),
        'x-sidera-size': String(options.file.size)
      },
      body,
      signal: controller.signal,
      ...(streaming ? { duplex: 'half' as const } : {})
    };
    const response = await fetch(options.url, init);
    const text = await response.text();
    if (!response.ok) {
      throw new Error(parseErrorBody(text, `上传失败 (${response.status})`));
    }
    uploadedBytes = options.file.size;
    report();
    updateLocalTransfer(transferId, { progress: 1, bytesTransferred: options.file.size });
    finishLocalTransfer(transferId, 'succeeded');
    if (!text) return {} as T;
    return JSON.parse(text) as T;
  } catch (error) {
    if (controller.signal.aborted) {
      finishLocalTransfer(transferId, 'cancelled');
      throw new Error('上传已取消');
    }
    const message = error instanceof Error ? error.message : String(error);
    finishLocalTransfer(transferId, 'failed', message);
    throw error instanceof Error ? error : new Error(message);
  }
}

export function uploadChatFile(options: {
  readonly chatId: string;
  readonly file: File;
  readonly onProgress?: (progress: number) => void;
}): Promise<UploadedFileDto> {
  return streamUpload<UploadedFileDto>({
    url: `/api/peer-transfer/uploads/chat/${encodeURIComponent(options.chatId)}`,
    file: options.file,
    label: '流式上传附件',
    ...(options.onProgress ? { onProgress: options.onProgress } : {})
  });
}

export function uploadWorkspaceFile(options: {
  readonly chatId: string;
  readonly file: File;
  readonly targetDir: string;
  readonly onProgress?: (progress: number) => void;
}): Promise<WorkspaceUploadResponse> {
  return streamUpload<WorkspaceUploadResponse>({
    url: `/api/peer-transfer/uploads/workspace/${encodeURIComponent(
      options.chatId
    )}?targetDir=${encodeURIComponent(options.targetDir)}`,
    file: options.file,
    label: `上传到 ${options.targetDir || '工作区'}`,
    ...(options.onProgress ? { onProgress: options.onProgress } : {})
  });
}

export function workspaceDownloadUrl(chatId: string, relativePath: string): string {
  return `/api/peer-transfer/downloads/workspace/${encodeURIComponent(
    chatId
  )}?path=${encodeURIComponent(relativePath)}`;
}

export function downloadWorkspacePath(
  chatId: string,
  relativePath: string,
  fileName?: string
): void {
  const url = workspaceDownloadUrl(chatId, relativePath);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName ?? relativePath.split('/').pop() ?? 'download';
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  const transferId = beginLocalTransfer({
    kind: 'download',
    label: '下载到当前设备',
    fileName: anchor.download,
    bytesTotal: 0
  });
  updateLocalTransfer(transferId, { progress: 0.5 });
  setTimeout(() => finishLocalTransfer(transferId, 'succeeded'), 250);
}
