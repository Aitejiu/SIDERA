// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ChatMarkdown } from '../src/features/chat/ChatMarkdown.js';

const dialogPrototype = HTMLDialogElement.prototype;
const originalShowModal = Object.getOwnPropertyDescriptor(dialogPrototype, 'showModal');
const originalClose = Object.getOwnPropertyDescriptor(dialogPrototype, 'close');

beforeEach(() => {
  Object.defineProperty(dialogPrototype, 'showModal', {
    configurable: true,
    value: vi.fn(function (this: HTMLDialogElement) {
      this.setAttribute('open', '');
    })
  });
  Object.defineProperty(dialogPrototype, 'close', {
    configurable: true,
    value: vi.fn(function (this: HTMLDialogElement) {
      if (!this.open) return;
      this.removeAttribute('open');
      this.dispatchEvent(new Event('close'));
    })
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  if (originalShowModal) Object.defineProperty(dialogPrototype, 'showModal', originalShowModal);
  else Reflect.deleteProperty(dialogPrototype, 'showModal');
  if (originalClose) Object.defineProperty(dialogPrototype, 'close', originalClose);
  else Reflect.deleteProperty(dialogPrototype, 'close');
});

describe('migrated chat table', () => {
  it('opens the selected table in a named dialog with filter and closes', () => {
    render(
      <ChatMarkdown
        source={'| 名称 | 状态 |\n| --- | --- |\n| 聊天 | **完成** |\n| 工具 | 等待 |'}
      />
    );
    const trigger = screen.getByRole('button', { name: '展开表格' });
    trigger.focus();
    fireEvent.click(trigger);
    const dialog = screen.getByRole('dialog', { name: '表格' });
    const table = within(dialog).getByRole('table');
    expect(within(table).getByRole('cell', { name: '聊天' })).toBeVisible();
    expect(within(dialog).getByText('2 / 2 行 · 2 列')).toBeVisible();
    const filter = within(dialog).getByRole('searchbox', { name: '筛选表格' });
    fireEvent.change(filter, { target: { value: '工具' } });
    expect(within(table).getByRole('cell', { name: '工具' })).toBeVisible();
    expect(within(table).queryByRole('cell', { name: '聊天' })).not.toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: '关闭表格' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });
});
