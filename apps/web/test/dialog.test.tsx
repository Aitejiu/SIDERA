// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import { useState } from 'react';

import { Dialog } from '../src/shared/ui/Dialog.js';

afterEach(() => cleanup());

function Harness() {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>打开对话框</button>
      {open ? (
        <Dialog
          title="测试对话框"
          onClose={() => setOpen(false)}
          busy={busy}
          footer={
            <>
              <button type="button" onClick={() => setBusy((value) => !value)}>
                切换忙碌
              </button>
              <button type="button" onClick={() => setOpen(false)}>关闭</button>
            </>
          }
        >
          <input aria-label="字段" autoFocus />
        </Dialog>
      ) : null}
    </>
  );
}

describe('shared dialog focus lifecycle', () => {
  it('records the trigger before autoFocus and restores it on Escape', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    const trigger = screen.getByRole('button', { name: '打开对话框' });
    await user.click(trigger);
    expect(screen.getByLabelText('字段')).toHaveFocus();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it('keeps Tab and Shift+Tab inside the dialog', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(screen.getByRole('button', { name: '打开对话框' }));
    await user.tab();
    await user.tab();
    await user.tab();
    expect(screen.getByRole('dialog')).toContainElement(document.activeElement as HTMLElement);
    await user.tab({ shift: true });
    expect(screen.getByRole('dialog')).toContainElement(document.activeElement as HTMLElement);
  });

  it('moves focus to the container while busy and traps Shift+Tab from the container', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(screen.getByRole('button', { name: '打开对话框' }));
    await user.click(screen.getByRole('button', { name: '切换忙碌' }));
    expect(screen.getByRole('dialog')).toHaveFocus();
    await user.tab({ shift: true });
    expect(screen.getByRole('dialog')).toContainElement(document.activeElement as HTMLElement);
    await user.keyboard('{Escape}');
    expect(screen.getByRole('dialog')).toBeVisible();
  });
});
