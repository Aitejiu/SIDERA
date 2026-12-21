// @vitest-environment jsdom
import * as React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { encodeQr, qrToPath, qrToSvg } from '../src/shared/qr';
import {
  Avatar,
  ConfirmHost,
  Modal,
  NoticeHost,
  Pick,
  RuntimeBadge,
  Tabs,
  askConfirm,
  notice,
  type PickOption
} from '../src/shared/ui';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('L4-B pure QR encoder', () => {
  it('encodes short ASCII and long UTF-8 pairing URLs into valid SVG without network calls', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const shortMatrix = encodeQr('http://192.168.1.20:4520/?pair=abc123');
    expect(shortMatrix.version).toBeGreaterThanOrEqual(1);
    expect(shortMatrix.version).toBeLessThanOrEqual(10);
    expect(shortMatrix.size).toBe(17 + 4 * shortMatrix.version);
    expect(shortMatrix.modules).toHaveLength(shortMatrix.size);
    expect(shortMatrix.modules[0]).toHaveLength(shortMatrix.size);
    expect(shortMatrix.mask).toBeGreaterThanOrEqual(0);
    expect(shortMatrix.mask).toBeLessThanOrEqual(7);
    expect(qrToPath(shortMatrix, 4)).toContain('M');

    const utf8Url = `http://100.101.102.103:4520/?pair=${'t'.repeat(80)}&label=${encodeURIComponent('我的 iPhone 工作台')}`;
    const utf8Matrix = encodeQr(utf8Url);
    expect(utf8Matrix.version).toBeGreaterThanOrEqual(2);
    expect(utf8Matrix.version).toBeLessThanOrEqual(10);
    const svg = qrToSvg(utf8Url, {
      quietZone: 3,
      label: '手机远程配对二维码',
      dark: '#111215',
      light: '#ffffff'
    });
    expect(svg).toContain('<svg');
    expect(svg).toContain('shape-rendering="crispEdges"');
    expect(svg).toContain('aria-label="手机远程配对二维码"');
    expect(svg).toContain('fill="#111215"');

    const directSvg = qrToSvg(shortMatrix, { quietZone: 4 });
    expect(directSvg).toContain('viewBox="0 0 ' + String(shortMatrix.size + 8) + ' ' + String(shortMatrix.size + 8) + '"');
    expect(fetchSpy).not.toHaveBeenCalled();

    expect(() => encodeQr('')).toThrow(RangeError);
    expect(() => encodeQr('x'.repeat(300))).toThrow(RangeError);
  });
});

describe('L4-B accessible UI primitives', () => {
  it('Pick renders zero native select elements and supports mouse and Escape keyboard close', () => {
    const onChange = vi.fn();
    const options: readonly PickOption<string>[] = [
      { value: 'alpha', label: 'Alpha 选项' },
      { value: 'beta', label: 'Beta 选项' }
    ];
    const { container, rerender } = render(
      <Pick
        ariaLabel="测试选择器"
        value="alpha"
        options={options}
        onChange={onChange}
      />
    );
    expect(container.querySelectorAll('select')).toHaveLength(0);
    expect(screen.queryByRole('listbox')).toBeNull();

    const trigger = screen.getByRole('combobox', { name: '测试选择器' });
    fireEvent.click(trigger);
    expect(screen.getByRole('listbox', { name: '测试选择器' })).toBeTruthy();
    fireEvent.click(screen.getByRole('option', { name: /Beta/ }));
    expect(onChange).toHaveBeenCalledWith('beta');

    fireEvent.click(trigger);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('listbox')).toBeNull();

    // Keyboard open + ArrowDown + Enter selection.
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    expect(screen.getByRole('listbox')).toBeTruthy();
    fireEvent.keyDown(document, { key: 'ArrowDown' });
    fireEvent.keyDown(document, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledTimes(2);
    rerender(
      <Pick ariaLabel="测试选择器" value="beta" options={options} onChange={onChange} />
    );
    expect(screen.getByRole('combobox', { name: '测试选择器' }).textContent).toContain('Beta');
  });

  it('Modal closes on Escape and ConfirmHost exposes an accessible alertdialog resolving true/false', async () => {
    const onClose = vi.fn();
    const { rerender } = render(
      <Modal open title="测试模态框" onClose={onClose}>
        <div>模态内容</div>
      </Modal>
    );
    expect(screen.getByRole('dialog', { name: '测试模态框' })).toBeTruthy();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
    rerender(
      <Modal open={false} title="测试模态框" onClose={onClose}>
        <div>模态内容</div>
      </Modal>
    );
    expect(screen.queryByRole('dialog')).toBeNull();

    render(<ConfirmHost />);
    let firstPromise!: Promise<boolean>;
    act(() => {
      firstPromise = askConfirm({
        title: '删除确认',
        message: '确认执行危险操作？',
        confirmLabel: '确认删除',
        danger: true
      });
    });
    const dialog = await screen.findByRole('alertdialog', { name: '删除确认' });
    expect(dialog.textContent).toContain('确认执行危险操作？');
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    await expect(firstPromise).resolves.toBe(false);

    let secondPromise!: Promise<boolean>;
    act(() => {
      secondPromise = askConfirm({
        title: '再次确认',
        message: '确认继续？',
        confirmLabel: '继续'
      });
    });
    await screen.findByRole('alertdialog', { name: '再次确认' });
    fireEvent.click(screen.getByRole('button', { name: '继续' }));
    await expect(secondPromise).resolves.toBe(true);

    let thirdPromise!: Promise<boolean>;
    act(() => {
      thirdPromise = askConfirm({ title: 'Esc 取消', message: '按 Esc' });
    });
    await screen.findByRole('alertdialog', { name: 'Esc 取消' });
    fireEvent.keyDown(document, { key: 'Escape' });
    await expect(thirdPromise).resolves.toBe(false);
  });

  it('Avatar renders pixel PNG paths, RuntimeBadge labels runtimes, and Tabs/Notice work', async () => {
    render(
      <div>
        <Avatar avatar="pixel:coder" name="全栈开发" />
        <Avatar name="张三" />
        <RuntimeBadge runtimeId="codex" model="gpt-5-codex" />
        <RuntimeBadge runtimeId="antigravity" />
        <NoticeHost />
      </div>
    );
    const img = screen.getByRole('img', { name: '全栈开发 头像' }) as HTMLImageElement;
    expect(img.getAttribute('src')).toBe('/avatars/coder.png');
    expect(screen.getByLabelText('张三 头像').textContent).toBe('张');
    expect(document.querySelector('[data-runtime="codex"]')?.textContent).toContain('gpt-5-codex');
    expect(document.querySelector('[data-runtime="antigravity"]')?.textContent).toContain(
      'Antigravity'
    );

    act(() => {
      notice('测试提示', 'ok');
    });
    await waitFor(() => expect(screen.getByText('测试提示')).toBeTruthy());

    const onChange = vi.fn();
    render(
      <Tabs
        ariaLabel="测试标签"
        active="one"
        onChange={onChange}
        tabs={[
          { id: 'one', label: '标签一' },
          { id: 'two', label: '标签二' }
        ]}
      />
    );
    fireEvent.click(screen.getByRole('tab', { name: '标签二' }));
    expect(onChange).toHaveBeenCalledWith('two');
    expect(screen.getByRole('tab', { name: '标签一' }).getAttribute('aria-selected')).toBe('true');
  });

  it('resets Avatar failed state when the avatar prop changes', async () => {
    const { rerender } = render(<Avatar avatar="pixel:coder" name="全栈开发" />);
    const initialImage = screen.getByRole('img', { name: '全栈开发 头像' });
    fireEvent.error(initialImage);
    await waitFor(() => {
      expect(screen.queryByRole('img', { name: '全栈开发 头像' })).toBeNull();
    });
    expect(screen.getByLabelText('全栈开发 头像').textContent).toBe('全');

    rerender(<Avatar avatar="pixel:manager" name="项目总管" />);
    const recoveredImage = await screen.findByRole('img', { name: '项目总管 头像' });
    expect(recoveredImage.getAttribute('src')).toBe('/avatars/manager.png');
  });
});
