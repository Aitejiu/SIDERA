// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ChatMarkdown } from '../src/features/chat/ChatMarkdown.js';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('migrated chat markdown', () => {
  it('renders semantic headings, lists and inline code', () => {
    render(<ChatMarkdown source={'## 结果\n\n**完成** 与 `inline()`\n\n- 条目'} />);
    expect(screen.getByRole('heading', { name: '结果', level: 2 })).toBeVisible();
    expect(screen.getByText('完成').tagName).toBe('STRONG');
    expect(screen.getByRole('listitem')).toHaveTextContent('条目');
    expect(screen.getByText('inline()').tagName).toBe('CODE');
  });

  it('renders GFM tables in a keyboard accessible scroll region', () => {
    render(<ChatMarkdown source={'| 名称 | 状态 |\n| --- | --- |\n| 聊天 | **完成** |'} />);
    const table = screen.getByRole('table');
    expect(within(table).getByRole('columnheader', { name: '名称' })).toBeVisible();
    expect(within(table).getByRole('cell', { name: '聊天' })).toBeVisible();
    const region = screen.getByRole('region', { name: '表格' });
    expect(region).toContainElement(table);
    expect(region).toHaveAttribute('tabindex', '0');
  });

  it('omits raw HTML/images and does not create a loadable image', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const { container } = render(
      <ChatMarkdown source={'<script>bad()</script>\n\n![x](https://outside.example/x.png)\n\n安全 **内容**'} />
    );
    expect(container.querySelector('script, img, iframe')).toBeNull();
    expect(container.textContent).not.toContain('<script>');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('keeps code block whitespace and copies the exact block source', async () => {
    const writeText = vi.fn<Clipboard['writeText']>().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    const { container } = render(
      <ChatMarkdown source={'```ts\n  const value = "<tag>";\n\n  next();\n\n```'} />
    );
    const pre = container.querySelector('pre');
    expect(pre?.textContent).toBe('  const value = "<tag>";\n\n  next();\n\n');
    expect(pre).toHaveAttribute('tabindex', '0');
    fireEvent.click(screen.getByRole('button', { name: '复制代码' }));
    expect(writeText).toHaveBeenCalledWith('  const value = "<tag>";\n\n  next();\n\n');
  });
});
