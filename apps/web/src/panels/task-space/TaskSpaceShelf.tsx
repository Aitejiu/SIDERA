import * as React from 'react';
import { Plus } from 'lucide-react';
import { shortPath } from '../../shared/format';
import type { TaskSpaceSummary } from '../../shared/types';
import { EmptyState, SearchBox, Spinner } from '../../shared/ui';

export interface TaskSpaceShelfProps {
  readonly spaces: readonly TaskSpaceSummary[];
  readonly loadingSpaces: boolean;
  readonly query: string;
  readonly onQueryChange: (value: string) => void;
  readonly selectedSpaceId: string | null;
  readonly onSelectSpace: (space: TaskSpaceSummary) => void;
  readonly onOpenNewSpace: () => void;
}

export function TaskSpaceShelf(props: TaskSpaceShelfProps): React.ReactElement {
  return (
    <aside className="panel-shelf">
      <div className="shelf-head">
        <div className="shelf-title-row">
          <h1>任务空间</h1>
          <button
            type="button"
            className="btn primary sm"
            onClick={props.onOpenNewSpace}
          >
            <Plus size={13} aria-hidden="true" />
            新建任务空间
          </button>
        </div>
        <SearchBox
          value={props.query}
          onChange={props.onQueryChange}
          placeholder="搜索任务空间 / 项目目录"
          ariaLabel="搜索任务空间"
        />
      </div>
      <div className="shelf-list">
        {props.loadingSpaces ? (
          <Spinner label="读取任务空间…" />
        ) : props.spaces.length === 0 ? (
          <EmptyState
            title="暂无任务空间"
            hint="点击「新建任务空间」，绑定项目 Git 目录并由项目总管统筹需求。"
          />
        ) : (
          props.spaces.map((space) => (
            <div
              key={space.spaceId}
              className={`shelf-item ${props.selectedSpaceId === space.spaceId ? 'active' : ''}`}
            >
              <button
                type="button"
                className="shelf-item-main shelf-item-button"
                onClick={() => props.onSelectSpace(space)}
              >
                <span className="shelf-item-title">
                  <span>{space.title}</span>
                  {space.running ? <span className="badge-dot ok" /> : null}
                </span>
                <span className="small muted mono truncate">
                  {shortPath(space.projectPath, 34)}
                </span>
                <span className="shelf-item-meta">
                  <span className="chip">需求 {space.demandCount ?? 0}</span>
                  {(space.awaitingDecisions ?? 0) > 0 ? (
                    <span className="chip warn">待拍板 {space.awaitingDecisions}</span>
                  ) : null}
                  {space.managerChatRunning ? (
                    <span className="chip ok">总管运行中</span>
                  ) : null}
                </span>
              </button>
            </div>
          ))
        )}
      </div>
    </aside>
  );
}

export default TaskSpaceShelf;
