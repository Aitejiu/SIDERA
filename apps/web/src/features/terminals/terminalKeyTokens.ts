export interface QuickTerminalKey {
  readonly label: string;
  readonly token: string;
  readonly ariaLabel: string;
}

export const QUICK_TERMINAL_KEYS: readonly QuickTerminalKey[] = [
  { label: 'Esc', token: 'esc', ariaLabel: '发送 Esc 键' },
  { label: 'Tab', token: 'tab', ariaLabel: '发送 Tab 键' },
  { label: '↑', token: 'up', ariaLabel: '发送上方向键' },
  { label: '↓', token: 'down', ariaLabel: '发送下方向键' },
  { label: 'Backspace', token: 'backspace', ariaLabel: '发送 Backspace 键' },
  { label: 'Enter', token: 'enter', ariaLabel: '发送 Enter 键' }
];

export type TextToKeyTokensResult =
  | { readonly ok: true; readonly keys: readonly string[] }
  | { readonly ok: false; readonly message: string };

/**
 * Converts single-line user text into explicit `herdr-core` `terminal.keys`
 * tokens without appending Enter, enabling zero-turn typing into Codex TUI.
 */
export function textToKeyTokens(text: string): TextToKeyTokensResult {
  if (text.length === 0) {
    return { ok: false, message: '请输入要发送的按键文本。' };
  }
  if (text.includes('\n') || text.includes('\r')) {
    return {
      ok: false,
      message: '「发送按键文本（不回车）」不支持换行符；如需提交整行请使用「发送并回车」。'
    };
  }
  const keys: string[] = [];
  for (const ch of Array.from(text)) {
    if (ch === ' ') {
      keys.push('space');
      continue;
    }
    if (ch === '\t') {
      keys.push('tab');
      continue;
    }
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) {
      return {
        ok: false,
        message: '按键文本包含不可发送的控制字符，请改用上方快捷控制键。'
      };
    }
    keys.push(ch);
  }
  return { ok: true, keys };
}
