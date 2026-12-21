import * as React from 'react';
import { FileText, Plus, X } from 'lucide-react';
import type { UploadedFileDto } from '../../shared/types';
import { formatBytes } from '../../shared/format';
import { uploadChatFile } from '../../shared/peer-transfer/uploads';
import { notice } from '../../shared/ui';

export interface ComposerUploadsHandle {
  uploadFiles(files: readonly File[]): Promise<void>;
}

export interface ComposerUploadsProps {
  readonly chatId: string | null;
  readonly uploadedFiles: readonly UploadedFileDto[];
  readonly onUploadedFilesChange: (files: UploadedFileDto[]) => void;
}

export const ComposerUploads = React.forwardRef<ComposerUploadsHandle, ComposerUploadsProps>(
  function ComposerUploads(props, ref): React.ReactElement {
    const [uploading, setUploading] = React.useState<
      readonly { readonly id: string; readonly name: string; readonly progress: number; readonly error?: string }[]
    >([]);
    const fileInputRef = React.useRef<HTMLInputElement | null>(null);
    const uploadedFilesRef = React.useRef<readonly UploadedFileDto[]>(props.uploadedFiles);
    uploadedFilesRef.current = props.uploadedFiles;

    const handleFiles = React.useCallback(
      async (files: readonly File[]): Promise<void> => {
        if (files.length === 0) return;
        if (!props.chatId) {
          notice('发送第一条消息后即可上传附件', 'info');
          return;
        }
        const chatId = props.chatId;
        const uploadOne = async (file: File): Promise<void> => {
          const uploadId = `up-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
          setUploading((previous) => [...previous, { id: uploadId, name: file.name, progress: 0 }]);
          try {
            const uploaded = await uploadChatFile({
              chatId,
              file,
              onProgress: (progress) =>
                setUploading((previous) =>
                  previous.map((entry) =>
                    entry.id === uploadId
                      ? { ...entry, progress: Math.round(progress * 100) }
                      : entry
                  )
                )
            });
            const next = [...uploadedFilesRef.current, uploaded];
            uploadedFilesRef.current = next;
            props.onUploadedFilesChange(next);
            setUploading((previous) => previous.filter((entry) => entry.id !== uploadId));
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            setUploading((previous) =>
              previous.map((entry) =>
                entry.id === uploadId ? { ...entry, error: message } : entry
              )
            );
            notice(`附件「${file.name}」上传失败：${message}`, 'bad');
          }
        };
        await Promise.all(files.map((file) => uploadOne(file)));
      },
      [props.chatId, props.onUploadedFilesChange]
    );

    React.useImperativeHandle(ref, () => ({ uploadFiles: handleFiles }), [handleFiles]);

    return (
      <div className="composer-uploads-bar row wrap">
        <button
          type="button"
          className="btn subtle sm"
          aria-label="添加附件 · 上传附件"
          title="上传任意格式图片 / PDF / 文档 / 压缩包 / 大文件"
          disabled={!props.chatId}
          onClick={() => fileInputRef.current?.click()}
        >
          <Plus size={12} aria-hidden="true" />
          添加附件
        </button>
        <input
          ref={fileInputRef}
          type="file"
          multiple
          aria-label="选择附件文件"
          className="visually-hidden"
          style={{ display: 'none' }}
          onChange={(event) => {
            const files = event.target.files ? Array.from(event.target.files) : [];
            event.target.value = '';
            void handleFiles(files);
          }}
        />
        {uploading.map((entry) => (
          <span className="composer-upload-item" key={entry.id}>
            <span className="small truncate">{entry.name}</span>
            {entry.error ? (
              <span className="small error-text">{entry.error}</span>
            ) : (
              <span
                className="progress-bar upload-progress"
                role="progressbar"
                aria-label={`上传进度 ${entry.name}`}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={entry.progress}
              >
                <span style={{ width: `${entry.progress}%` }} />
              </span>
            )}
          </span>
        ))}
        {props.uploadedFiles.map((file, index) => (
          <span className="attachment-chip uploaded-chip" key={`${file.absolutePath}-${index}`}>
            <FileText size={12} aria-hidden="true" />
            {file.fileName ?? file.relativePath ?? file.absolutePath}
            <span className="small muted">{formatBytes(file.sizeBytes)}</span>
            <button
              type="button"
              className="icon-btn"
              aria-label={`移除附件 ${file.fileName ?? file.relativePath ?? file.absolutePath}`}
              style={{ width: 20, height: 20 }}
              onClick={() =>
                props.onUploadedFilesChange(
                  props.uploadedFiles.filter((_, itemIndex) => itemIndex !== index)
                )
              }
            >
              <X size={11} aria-hidden="true" />
            </button>
          </span>
        ))}
      </div>
    );
  }
);
