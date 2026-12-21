import * as React from 'react';
import { FileText, Folder, RefreshCw } from 'lucide-react';
import { openContextMenu } from '../../shared/context-menu';
import { formatBytes } from '../../shared/format';
import type { WorkspaceTreeEntry } from '../../shared/types';
import { Spinner } from '../../shared/ui';

export interface WorkspaceTreeViewProps {
  readonly treePath: string;
  readonly entries: readonly WorkspaceTreeEntry[];
  readonly loading: boolean;
  readonly onLoadTree: (path: string) => void;
  readonly onPreviewFile: (path: string) => void;
  readonly onQuoteFile: (path: string) => void;
  readonly onDownloadPath?: (path: string, kind: 'file' | 'dir', name: string) => void;
  readonly onSendToMachine?: (path: string, kind: 'file' | 'dir', name: string) => void;
  readonly onUploadToDir?: (path: string) => void;
  readonly hasRemoteMachines?: boolean;
}

export function WorkspaceTreeView(props: WorkspaceTreeViewProps): React.ReactElement {
  return (
    <>
            <div className="row between wrap">
              <span className="small muted mono">/{props.treePath || ''}</span>
              <div className="row">
                {props.treePath ? (
                  <button
                    type="button"
                    className="btn ghost sm"
                    onClick={() => {
                      const parent = props.treePath.includes('/')
                        ? props.treePath.slice(0, props.treePath.lastIndexOf('/'))
                        : '';
                      void props.onLoadTree(parent);
                    }}
                  >
                    上一级
                  </button>
                ) : null}
                <button
                  type="button"
                  className="btn ghost sm"
                  onClick={() => void props.onLoadTree(props.treePath)}
                >
                  <RefreshCw size={12} aria-hidden="true" />
                  刷新
                </button>
              </div>
            </div>
            {props.loading ? <Spinner label="读取目录…" /> : null}
            <div className="file-tree">
              {props.entries.map((entry) => (
                <button
                  key={entry.path}
                  type="button"
                  className={`tree-row ${entry.ignoredOrHeavy ? 'ignored' : ''}`}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    openContextMenu({
                      x: event.clientX,
                      y: event.clientY,
                      ariaLabel: '文件操作菜单',
                      items: [
                        ...(entry.kind === 'file'
                          ? [
                              {
                                id: 'preview',
                                label: '源码高亮预览',
                                onSelect: () => void props.onPreviewFile(entry.path)
                              } satisfies Parameters<typeof openContextMenu>[0]['items'][number]
                            ]
                          : []),
                        {
                          id: 'quote',
                          label: '引用到对话',
                          onSelect: () => props.onQuoteFile(entry.path)
                        },
                        ...(props.onDownloadPath
                          ? [
                              {
                                id: 'download',
                                label: '下载到当前设备',
                                onSelect: () =>
                                  props.onDownloadPath?.(
                                    entry.path,
                                    entry.kind === 'dir' ? 'dir' : 'file',
                                    entry.name
                                  )
                              } satisfies Parameters<typeof openContextMenu>[0]['items'][number]
                            ]
                          : []),
                        ...(props.onUploadToDir
                          ? [
                              {
                                id: 'upload',
                                label: '上传文件到此目录',
                                onSelect: () =>
                                  props.onUploadToDir?.(
                                    entry.kind === 'dir'
                                      ? entry.path
                                      : entry.path.includes('/')
                                        ? entry.path.slice(0, entry.path.lastIndexOf('/'))
                                        : ''
                                  )
                              } satisfies Parameters<typeof openContextMenu>[0]['items'][number]
                            ]
                          : []),
                        ...(props.hasRemoteMachines && props.onSendToMachine
                          ? [
                              {
                                id: 'send-machine',
                                label: '发送到其他机器…',
                                onSelect: () =>
                                  props.onSendToMachine?.(
                                    entry.path,
                                    entry.kind === 'dir' ? 'dir' : 'file',
                                    entry.name
                                  )
                              } satisfies Parameters<typeof openContextMenu>[0]['items'][number]
                            ]
                          : [])
                      ]
                    });
                  }}
                  onClick={() => {
                    if (entry.kind === 'dir') void props.onLoadTree(entry.path);
                    else void props.onPreviewFile(entry.path);
                  }}
                >
                  {entry.kind === 'dir' ? (
                    <Folder size={14} aria-hidden="true" />
                  ) : (
                    <FileText size={14} aria-hidden="true" />
                  )}
                  <span className="truncate">{entry.name}</span>
                  {entry.ignoredOrHeavy ? <span className="chip">重型</span> : null}
                  {entry.kind === 'file' ? (
                    <span className="small muted">{formatBytes(entry.size)}</span>
                  ) : null}
                </button>
              ))}
            </div>
    </>
  );
}
