import * as React from 'react';
import { formatBytes } from '../../shared/format';
import type { SlashMenuItem } from './useComposerBackend';

export interface LargePasteState {
  readonly content: string;
  readonly lines: number;
  readonly bytes: number;
  readonly expanded: boolean;
}

export interface ComposerPopoversProps {
  readonly largePaste: LargePasteState | null;
  readonly onTogglePaste: () => void;
  readonly onRemovePaste: () => void;
  readonly slashOpen: boolean;
  readonly slashItems: readonly SlashMenuItem[];
  readonly onSelectSlash: (item: SlashMenuItem) => void;
  readonly mentionOpen: boolean;
  readonly mentionFiles: readonly string[];
  readonly fileIndexLoaded: boolean;
  readonly onApplyMention: (file: string) => void;
  readonly isShellMode: boolean;
}

export function ComposerPopovers(props: ComposerPopoversProps): React.ReactElement {
  return (
    <>
      {props.largePaste ? (
        <div className="large-paste-chip">
          <button
            type="button"
            className="chip chip-button"
            aria-expanded={props.largePaste.expanded}
            onClick={props.onTogglePaste}
          >
            大段粘贴已折叠 · {props.largePaste.lines} 行 / {formatBytes(props.largePaste.bytes)}
            {props.largePaste.expanded ? '（点击收起）' : '（点击展开）'}
          </button>
          {props.largePaste.expanded ? (
            <pre className="large-paste-preview">{props.largePaste.content}</pre>
          ) : null}
          <button type="button" className="btn ghost sm" onClick={props.onRemovePaste}>
            移除大段粘贴
          </button>
        </div>
      ) : null}
      {props.slashOpen && props.slashItems.length > 0 ? (
        <div className="slash-menu" role="listbox" aria-label="斜杠命令菜单">
          {props.slashItems.map((item) => (
            <button
              key={item.id}
              type="button"
              role="option"
              aria-selected={false}
              className="slash-menu-item"
              onClick={() => props.onSelectSlash(item)}
            >
              <span className="mono">{item.label}</span>
              <span className="small muted">{item.description}</span>
            </button>
          ))}
        </div>
      ) : null}
      {props.mentionOpen ? (
        <div className="mention-menu" role="listbox" aria-label="工作区文件补全">
          {props.mentionFiles.length === 0 ? (
            <div className="small muted" style={{ padding: 8 }}>
              {props.fileIndexLoaded ? '没有匹配的工作区文件' : '读取工作区文件索引…'}
            </div>
          ) : (
            props.mentionFiles.map((file) => (
              <button
                key={file}
                type="button"
                role="option"
                aria-selected={false}
                className="slash-menu-item"
                onClick={() => props.onApplyMention(file)}
              >
                <span className="mono truncate">@{file}</span>
                <span className="small muted">点击引用（可继续输入 :行号）</span>
              </button>
            ))
          )}
        </div>
      ) : null}
      {props.isShellMode ? (
        <div className="shell-mode-hint small" role="status">
          ! 本地工作区 Shell 直跑模式 · 零 Token · 直接在已绑定目录执行命令
        </div>
      ) : null}
    </>
  );
}
