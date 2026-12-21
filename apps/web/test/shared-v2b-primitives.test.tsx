// @vitest-environment jsdom
import * as React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ContextMenuHost,
  useContextMenuTarget,
  type ContextMenuItem
} from '../src/shared/context-menu';
import { DirectoryPicker } from '../src/shared/directory-picker';
import {
  clearHighlightCache,
  detectLanguage,
  highlightCacheSize,
  highlightCode,
  isHighlightCached
} from '../src/shared/code-highlight';
import { parseFileReference, resolveWorkspaceFile } from '../src/shared/file-links';
import { MermaidBlock, parseMermaid } from '../src/shared/mermaid-block';
import {
  PaneResizer,
  readStoredPaneSize
} from '../src/shared/pane-resizer';
import {
  filterByPinyin,
  matchPinyin,
  toPinyinFull,
  toPinyinInitials
} from '../src/shared/pinyin-match';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('L4-V2-B shared primitives: pinyin, file links, code highlight, Mermaid, pane resizer', () => {
  it('matches Chinese literal, full pinyin, initials and mixed queries with filter helper', () => {
    expect(toPinyinInitials('新建对话')).toBe('xjdh');
    expect(toPinyinFull('对话')).toBe('duihua');
    expect(matchPinyin('新建对话', '对话')).toBe(true);
    expect(matchPinyin('新建对话', 'xjdh')).toBe(true);
    expect(matchPinyin('新建对话', 'duihua')).toBe(true);
    expect(matchPinyin('任务空间', 'renwukongjian')).toBe(true);
    expect(matchPinyin('任务空间', 'rwkj')).toBe(true);
    expect(matchPinyin('跨 CLI 对话', 'kuacli')).toBe(true);
    expect(matchPinyin('新建对话', 'zzz')).toBe(false);
    expect(matchPinyin('任何文本', '')).toBe(true);
    const items = ['新建对话', '任务空间', '运行时'];
    expect(filterByPinyin(items, 'rwkj', (item) => item)).toEqual(['任务空间']);
  });

  it('parses file references and resolves only real workspace files with line ranges', () => {
    expect(parseFileReference('App.tsx:42')).toMatchObject({
      rawPath: 'App.tsx',
      lineStart: 42,
      lineEnd: 42,
      isFileUri: false
    });
    expect(parseFileReference('file:///tmp/proj/src/App.tsx#L10-L20')).toMatchObject({
      rawPath: '/tmp/proj/src/App.tsx',
      lineStart: 10,
      lineEnd: 20,
      isFileUri: true
    });
    expect(parseFileReference('')).toBeNull();
    const files = ['src/App.tsx', 'src/components/Card.tsx', 'README.md'];
    expect(resolveWorkspaceFile('`App.tsx:42`', files)).toBeNull();
    expect(resolveWorkspaceFile('App.tsx:42', files)).toEqual({
      path: 'src/App.tsx',
      lineStart: 42,
      lineEnd: 42
    });
    expect(
      resolveWorkspaceFile('file:///tmp/proj/src/App.tsx#L10-L20', files, '/tmp/proj')
    ).toEqual({
      path: 'src/App.tsx',
      lineStart: 10,
      lineEnd: 20
    });
    expect(resolveWorkspaceFile('Missing.tsx:10', files)).toBeNull();
    expect(resolveWorkspaceFile('src/App.tsx', files)).toEqual({ path: 'src/App.tsx' });
  });

  it('highlights code with LRU 500-entry cache and detects languages', () => {
    clearHighlightCache();
    expect(detectLanguage('src/App.tsx')).toBe('tsx');
    expect(detectLanguage('script.py')).toBe('python');
    expect(detectLanguage('run.sh')).toBe('shell');
    expect(detectLanguage('style.css')).toBe('css');
    expect(detectLanguage('README.md')).toBe('markdown');
    expect(detectLanguage('unknown')).toBe('text');
    const html = highlightCode('const x = "<tag>"; // note', 'ts');
    expect(html).toContain('hl-keyword');
    expect(html).toContain('hl-string');
    expect(html).toContain('hl-comment');
    expect(html).not.toContain('<tag>');
    expect(isHighlightCached('const x = "<tag>"; // note', 'ts')).toBe(true);
    expect(highlightCode('const x = "<tag>"; // note', 'ts')).toBe(html);
    expect(highlightCode('plain text', 'text')).toBe('plain text');
    for (let index = 0; index < 510; index += 1) {
      highlightCode(`const value${index} = ${index};`, 'ts');
    }
    expect(highlightCacheSize()).toBeLessThanOrEqual(500);
    expect(isHighlightCached('const value0 = 0;', 'ts')).toBe(false);
    expect(isHighlightCached('const value509 = 509;', 'ts')).toBe(true);
    clearHighlightCache();
    expect(highlightCacheSize()).toBe(0);
  });

  it('parses and renders Mermaid flowchart/sequence with diagram/source switch and crash-safe fallback', () => {
    const flow = parseMermaid('graph TD\nA[开始] --> B[结束]\nB -.-> C{判断}');
    expect(flow).toMatchObject({ kind: 'flowchart', direction: 'TD' });
    expect(flow?.kind).toBe('flowchart');
    if (flow?.kind === 'flowchart') {
      expect(flow.nodes.map((node) => node.label)).toEqual(['开始', '结束', '判断']);
      expect(flow.edges).toHaveLength(2);
    }
    const seq = parseMermaid('sequenceDiagram\nparticipant A as 用户\nparticipant B as 系统\nA->>B: 你好\nB-->>A: 收到');
    expect(seq?.kind).toBe('sequence');
    expect(parseMermaid('not a diagram')).toBeNull();

    const { rerender } = render(
      <MermaidBlock code={'graph TD\nA[开始] --> B[结束]'} />
    );
    expect(screen.getByRole('img', { name: 'Mermaid 流程图' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '源码' }));
    expect(screen.getByText(/graph TD/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '图表' }));
    expect(screen.getByTestId('mermaid-diagram').getAttribute('data-kind')).toBe('flowchart');

    rerender(
      <MermaidBlock code={'sequenceDiagram\nA->>B: ping\nB-->>A: pong'} />
    );
    expect(screen.getByRole('img', { name: 'Mermaid 时序图' })).toBeTruthy();
    rerender(<MermaidBlock code={'unknown diagram syntax'} />);
    expect(screen.getByTestId('mermaid-diagram').getAttribute('data-kind')).toBe('fallback');
    expect(screen.getByText(/暂不支持预览此图表/)).toBeTruthy();
  });

  it('remembers pane sizes through storage and supports drag, keyboard and double-click reset', () => {
    window.localStorage.clear();
    const changes: number[] = [];
    const { rerender } = render(
      <PaneResizer
        orientation="vertical"
        value={280}
        min={200}
        max={400}
        defaultValue={260}
        storageKey="test-pane-size"
        ariaLabel="调整测试栏宽度"
        onChange={(next) => changes.push(next)}
      />
    );
    const separator = screen.getByRole('separator', { name: '调整测试栏宽度' });
    expect(separator.getAttribute('aria-valuenow')).toBe('280');
    fireEvent.mouseDown(separator, { clientX: 280, clientY: 10 });
    fireEvent.mouseMove(document, { clientX: 330, clientY: 10 });
    fireEvent.mouseUp(document);
    expect(changes).toContain(330);
    expect(window.localStorage.getItem('test-pane-size')).toBe('330');

    fireEvent.keyDown(separator, { key: 'ArrowLeft' });
    expect(changes[changes.length - 1]).toBeLessThan(330);
    fireEvent.keyDown(separator, { key: 'End' });
    expect(changes[changes.length - 1]).toBe(400);
    fireEvent.doubleClick(separator);
    expect(window.localStorage.getItem('test-pane-size')).toBe('260');
    expect(readStoredPaneSize('test-pane-size', 280, 200, 400)).toBe(260);
    rerender(
      <PaneResizer
        orientation="horizontal"
        invert
        value={240}
        min={180}
        max={400}
        ariaLabel="调整测试高度"
        onChange={(next) => changes.push(next)}
      />
    );
    const horizontal = screen.getByRole('separator', { name: '调整测试高度' });
    fireEvent.keyDown(horizontal, { key: 'ArrowUp' });
    expect(changes[changes.length - 1]).toBeGreaterThan(240);
  });
});

function ContextMenuDemo(props: {
  readonly items: readonly ContextMenuItem[];
  readonly onSelect?: (id: string) => void;
}): React.ReactElement {
  const handlers = useContextMenuTarget(props.items, '演示菜单');
  return (
    <>
      <button type="button" data-testid="menu-target" {...handlers}>
        右键目标
      </button>
      <ContextMenuHost />
    </>
  );
}

describe('L4-V2-B ContextMenu and DirectoryPicker', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('opens via mouse/touch/keyboard, navigates with arrows, closes on Escape and restores focus', () => {
    const selected: string[] = [];
    render(
      <ContextMenuDemo
        items={[
          { id: 'one', label: '置顶', onSelect: () => selected.push('one') },
          { id: 'two', label: '删除', danger: true, onSelect: () => selected.push('two') },
          { id: 'disabled', label: '不可用', disabled: true }
        ]}
        onSelect={(id) => selected.push(id)}
      />
    );
    const target = screen.getByTestId('menu-target');
    target.focus();
    fireEvent.contextMenu(target, { clientX: 40, clientY: 50 });
    expect(screen.getByRole('menu', { name: '演示菜单' })).toBeTruthy();
    fireEvent.keyDown(document, { key: 'ArrowDown' });
    fireEvent.keyDown(document, { key: 'Enter' });
    expect(selected).toEqual(['two']);
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(target);

    fireEvent.keyDown(target, { key: 'F10', shiftKey: true });
    expect(screen.getByRole('menu')).toBeTruthy();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();

    vi.useFakeTimers();
    fireEvent.touchStart(target, { touches: [{ clientX: 10, clientY: 12 }] });
    act(() => {
      vi.advanceTimersByTime(499);
    });
    expect(screen.queryByRole('menu')).toBeNull();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(screen.getByRole('menu')).toBeTruthy();
    fireEvent.touchEnd(target);
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('switches recent/browse tabs, renders git badges, expands ~ and only shows Finder picker on local_loopback', async () => {
    const calls: Array<{ method: string; path: string; body: unknown }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const url = new URL(rawUrl, 'http://localhost');
        const method = (init?.method ?? 'GET').toUpperCase();
        let body: unknown;
        if (typeof init?.body === 'string' && init.body.length > 0) body = JSON.parse(init.body);
        calls.push({ method, path: url.pathname, body });
        let payload: unknown = {};
        if (url.pathname === '/api/workspace-directories') {
          payload = {
            homeDirectory: '/Users/tester',
            currentPath: '/Users/tester/project',
            parentPath: '/Users/tester',
            directories: [
              {
                name: 'app',
                path: '/Users/tester/project/app',
                gitBranch: 'feat/terminal',
                isGitRepo: true
              }
            ]
          };
        } else if (url.pathname === '/api/system/pick-path') {
          payload = {
            cancelled: false,
            path: '/Users/tester/picked',
            registeredRoot: '/Users/tester/picked',
            isDirectory: true
          };
        }
        return {
          ok: true,
          status: 200,
          async text() {
            return JSON.stringify(payload);
          }
        } as unknown as Response;
      })
    );
    const onChange = vi.fn();
    const { rerender } = render(
      <DirectoryPicker
        authMode="local_loopback"
        value="~/project"
        onChange={onChange}
      />
    );
    expect(screen.getByRole('tab', { name: '最近使用' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: '浏览目录' })).toBeTruthy();
    expect(await screen.findByText('app')).toBeTruthy();
    expect(screen.getByText('feat/terminal')).toBeTruthy();
    expect(calls.some((call) => call.path === '/api/workspace-directories')).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: '从访达选择' }));
    await waitFor(() => expect(onChange).toHaveBeenCalledWith('/Users/tester/picked'));
    expect(
      calls.some(
        (call) => call.method === 'POST' && call.path === '/api/system/pick-path'
      )
    ).toBe(true);
    const recent = JSON.parse(window.localStorage.getItem('sidera.recentDirectories') ?? '[]');
    expect(recent).toContain('/Users/tester/picked');

    fireEvent.click(screen.getByRole('tab', { name: '最近使用' }));
    expect(screen.getByText('/Users/tester/picked')).toBeTruthy();

    rerender(
      <DirectoryPicker authMode="remote_device" value="~/project" onChange={onChange} />
    );
    expect(screen.queryByRole('button', { name: '从访达选择' })).toBeNull();
  });
});
