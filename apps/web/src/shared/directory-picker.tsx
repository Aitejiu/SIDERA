import * as React from 'react';
import { Folder, GitBranch, Home, RefreshCw } from 'lucide-react';
import { apiFetch, apiRequest, errorMessage } from './api';
import type {
  AuthMode,
  PickPathResponse,
  WorkspaceDirectoriesResponse
} from './types';
import { Spinner } from './ui';

export const DIRECTORY_RECENTS_KEY = 'sidera.recentDirectories';
const MAX_RECENTS = 8;

export function readRecentDirectories(): string[] {
  try {
    const raw = window.localStorage.getItem(DIRECTORY_RECENTS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((entry): entry is string => typeof entry === 'string').slice(0, MAX_RECENTS)
      : [];
  } catch {
    return [];
  }
}

function rememberDirectory(path: string): string[] {
  const normalized = path.trim();
  if (normalized.length === 0) return readRecentDirectories();
  const next = [normalized, ...readRecentDirectories().filter((entry) => entry !== normalized)].slice(
    0,
    MAX_RECENTS
  );
  try {
    window.localStorage.setItem(DIRECTORY_RECENTS_KEY, JSON.stringify(next));
  } catch {
    // Best-effort recents persistence.
  }
  return next;
}

function splitBreadcrumbs(currentPath: string): readonly { readonly label: string; readonly path: string }[] {
  if (!currentPath) return [];
  const isAbsolute = currentPath.startsWith('/');
  const segments = currentPath.split('/').filter(Boolean);
  const crumbs: Array<{ label: string; path: string }> = [];
  if (isAbsolute) crumbs.push({ label: '/', path: '/' });
  let accumulated = isAbsolute ? '' : '';
  for (const segment of segments) {
    accumulated = `${accumulated}/${segment}`;
    crumbs.push({ label: segment, path: accumulated });
  }
  return crumbs;
}

export interface DirectoryPickerProps {
  readonly value: string;
  readonly onChange: (path: string) => void;
  readonly authMode: AuthMode;
  readonly ariaLabel?: string;
  readonly initialPath?: string;
}

export function WorkspaceDirectoryPicker(props: DirectoryPickerProps): React.ReactElement {
  return <DirectoryPicker {...props} />;
}

export function DirectoryPicker(props: DirectoryPickerProps): React.ReactElement {
  const [tab, setTab] = React.useState<'recent' | 'browse'>('browse');
  const [recents, setRecents] = React.useState<string[]>(() => readRecentDirectories());
  const [browsePath, setBrowsePath] = React.useState<string>(() => {
    if (props.initialPath && props.initialPath.trim().length > 0) return props.initialPath.trim();
    if (props.value.trim().length > 0) return props.value.trim();
    return '~';
  });
  const [pathInput, setPathInput] = React.useState<string>(browsePath);
  const [data, setData] = React.useState<WorkspaceDirectoriesResponse | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [picking, setPicking] = React.useState(false);

  const loadDirectories = React.useCallback(async (targetPath: string): Promise<void> => {
    setLoading(true);
    setError(null);
    try {
      const response = await apiFetch<WorkspaceDirectoriesResponse>(
        `/api/workspace-directories?path=${encodeURIComponent(targetPath)}`
      );
      if (!Array.isArray(response.directories)) {
        setError('目录列表响应无效');
        setData(null);
        return;
      }
      setData(response);
      if (response.currentPath) {
        setBrowsePath(response.currentPath);
        setPathInput(response.currentPath);
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }, []);

  React.useEffect(() => {
    if (tab !== 'browse') return;
    void loadDirectories(browsePath);
  }, [tab, browsePath, loadDirectories]);

  React.useEffect(() => {
    setRecents(readRecentDirectories());
  }, []);

  const selectPath = (nextPath: string): void => {
    setRecents(rememberDirectory(nextPath));
    props.onChange(nextPath);
  };

  const pickFromFinder = async (): Promise<void> => {
    setPicking(true);
    setError(null);
    try {
      const response = await apiRequest<PickPathResponse>('POST', '/api/system/pick-path', {
        mode: 'directory',
        title: '选择工作目录'
      });
      if (!response.cancelled && typeof response.path === 'string' && response.path.length > 0) {
        selectPath(response.path);
        setBrowsePath(response.path);
        setPathInput(response.path);
        setTab('browse');
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setPicking(false);
    }
  };

  const currentPath = data?.currentPath ?? null;
  const breadcrumbs = splitBreadcrumbs(currentPath ?? '');

  return (
    <div className="directory-picker" role="region" aria-label={props.ariaLabel ?? '工作区目录选择器'}>
      <div className="directory-picker-head">
        <div className="segmented" role="tablist" aria-label="目录选择方式">
          <button
            type="button"
            role="tab"
            className={`segment ${tab === 'recent' ? 'active' : ''}`}
            aria-selected={tab === 'recent'}
            onClick={() => setTab('recent')}
          >
            最近使用
          </button>
          <button
            type="button"
            role="tab"
            className={`segment ${tab === 'browse' ? 'active' : ''}`}
            aria-selected={tab === 'browse'}
            onClick={() => setTab('browse')}
          >
            浏览目录
          </button>
        </div>
        {props.authMode === 'local_loopback' ? (
          <button
            type="button"
            className="btn ghost sm"
            disabled={picking}
            onClick={() => void pickFromFinder()}
          >
            <Folder size={13} aria-hidden="true" />
            {picking ? '正在打开访达…' : '从访达选择'}
          </button>
        ) : null}
      </div>

      {error ? <div className="error-text">{error}</div> : null}

      {tab === 'recent' ? (
        <div className="directory-recent-list" role="list" aria-label="最近使用的目录">
          {recents.length === 0 ? (
            <span className="small muted">暂无最近使用的目录。</span>
          ) : (
            recents.map((entry) => (
              <button
                key={entry}
                type="button"
                role="listitem"
                className={`directory-row ${props.value === entry ? 'active' : ''}`}
                onClick={() => {
                  selectPath(entry);
                  setBrowsePath(entry);
                }}
              >
                <Folder size={14} aria-hidden="true" />
                <span className="mono truncate">{entry}</span>
              </button>
            ))
          )}
        </div>
      ) : (
        <>
          <div className="directory-picker-nav">
            <div className="row wrap">
              <button
                type="button"
                className="btn ghost sm"
                onClick={() => setBrowsePath('~')}
                aria-label="跳到主目录"
              >
                <Home size={13} aria-hidden="true" />~
              </button>
              <button
                type="button"
                className="btn ghost sm"
                disabled={!data?.parentPath}
                onClick={() => {
                  if (data?.parentPath) setBrowsePath(data.parentPath);
                }}
              >
                上一级
              </button>
              <button
                type="button"
                className="btn ghost sm"
                onClick={() => void loadDirectories(browsePath)}
                aria-label="刷新目录"
              >
                <RefreshCw size={12} aria-hidden="true" />
              </button>
            </div>
            <div className="directory-breadcrumbs" aria-label="路径面包屑">
              {breadcrumbs.map((crumb, index) => (
                <React.Fragment key={`${crumb.path}-${index}`}>
                  {index > 0 ? <span className="muted">/</span> : null}
                  <button
                    type="button"
                    className="crumb-btn"
                    onClick={() => setBrowsePath(crumb.path)}
                  >
                    {crumb.label}
                  </button>
                </React.Fragment>
              ))}
            </div>
          </div>
          <form
            className="row wrap"
            onSubmit={(event) => {
              event.preventDefault();
              setBrowsePath(pathInput.trim().length > 0 ? pathInput.trim() : '~');
            }}
          >
            <input
              className="input grow mono"
              aria-label="目录路径"
              value={pathInput}
              placeholder="输入绝对路径或 ~/ 路径"
              onChange={(event) => setPathInput(event.target.value)}
            />
            <button type="submit" className="btn subtle sm">
              前往
            </button>
          </form>
          {loading ? <Spinner label="读取目录…" /> : null}
          <div className="directory-list" role="list" aria-label="子目录">
            {(data?.directories ?? []).map((entry) => (
              <div
                key={entry.path}
                role="listitem"
                className={`directory-row ${props.value === entry.path ? 'active' : ''}`}
              >
                <button
                  type="button"
                  className="directory-row-main"
                  onClick={() => {
                    selectPath(entry.path);
                    setBrowsePath(entry.path);
                  }}
                >
                  <Folder size={14} aria-hidden="true" />
                  <span className="truncate">{entry.name}</span>
                </button>
                {entry.isGitRepo || entry.gitBranch ? (
                  <span className="chip directory-git-badge" title={entry.gitBranch ?? 'Git 仓库'}>
                    <GitBranch size={11} aria-hidden="true" />
                    {entry.gitBranch ?? 'Git'}
                  </span>
                ) : null}
              </div>
            ))}
            {!loading && data && data.directories.length === 0 ? (
              <span className="small muted">当前目录下没有可浏览的子目录。</span>
            ) : null}
          </div>
          {currentPath ? (
            <div className="row between wrap directory-picker-foot">
              <span className="small muted mono truncate">{currentPath}</span>
              <button
                type="button"
                className="btn primary sm"
                onClick={() => selectPath(currentPath)}
              >
                使用当前目录
              </button>
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}
