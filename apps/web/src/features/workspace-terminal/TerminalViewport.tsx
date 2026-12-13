import { FitAddon } from '@xterm/addon-fit';
import { Terminal, type ITheme } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { useEffect, useRef } from 'react';

import { workspaceTerminalApi, type WorkspaceTerminalStreamEvent } from './api.js';
import {
  appendTerminalClientBuffer,
  getTerminalClientBuffer,
  markWorkspaceTerminalExited,
  resetTerminalClientBuffer
} from './store.js';

const LIGHT_XTERM_THEME: ITheme = {
  background: '#ffffff',
  foreground: '#18181b',
  cursor: '#18181b',
  cursorAccent: '#ffffff',
  selectionBackground: 'rgba(37, 99, 235, 0.22)',
  selectionForeground: '#18181b',
  black: '#18181b',
  red: '#b91c1c',
  green: '#15803d',
  yellow: '#a16207',
  blue: '#1d4ed8',
  magenta: '#7e22ce',
  cyan: '#0e7490',
  white: '#52525b',
  brightBlack: '#52525b',
  brightRed: '#dc2626',
  brightGreen: '#16a34a',
  brightYellow: '#ca8a04',
  brightBlue: '#2563eb',
  brightMagenta: '#9333ea',
  brightCyan: '#0891b2',
  brightWhite: '#18181b'
};

const DARK_XTERM_THEME: ITheme = {
  background: '#16171b',
  foreground: '#f4f4f5',
  cursor: '#f4f4f5',
  cursorAccent: '#16171b',
  selectionBackground: 'rgba(96, 165, 250, 0.30)',
  selectionForeground: '#f4f4f5',
  black: '#18181b',
  red: '#f87171',
  green: '#4ade80',
  yellow: '#fbbf24',
  blue: '#60a5fa',
  magenta: '#c084fc',
  cyan: '#22d3ee',
  white: '#d4d4d8',
  brightBlack: '#71717a',
  brightRed: '#fca5a5',
  brightGreen: '#86efac',
  brightYellow: '#fde047',
  brightBlue: '#93c5fd',
  brightMagenta: '#d8b4fe',
  brightCyan: '#67e8f9',
  brightWhite: '#fafafa'
};

function readCurrentTheme(): ITheme {
  if (typeof document === 'undefined') return LIGHT_XTERM_THEME;
  return document.documentElement.getAttribute('data-theme') === 'dark'
    ? DARK_XTERM_THEME
    : LIGHT_XTERM_THEME;
}

function clampCols(cols: number): number {
  return Math.max(20, Math.min(500, Math.round(cols)));
}

function clampRows(rows: number): number {
  return Math.max(5, Math.min(200, Math.round(rows)));
}

export interface TerminalViewportProps {
  readonly chatId: string;
  readonly terminalId: string;
  readonly initialCols: number;
  readonly initialRows: number;
  readonly status: 'running' | 'exited';
  readonly clearSelectionSignal: number;
  readonly onSelectionChange: (selectedText: string) => void;
  readonly onError?: (message: string) => void;
}

export function TerminalViewport({
  chatId,
  terminalId,
  initialCols,
  initialRows,
  status,
  clearSelectionSignal,
  onSelectionChange,
  onError
}: TerminalViewportProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const initialSizeRef = useRef({ cols: initialCols, rows: initialRows });
  initialSizeRef.current = { cols: initialCols, rows: initialRows };
  const statusRef = useRef(status);
  statusRef.current = status;
  const onSelectionChangeRef = useRef(onSelectionChange);
  onSelectionChangeRef.current = onSelectionChange;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  useEffect(() => {
    if (clearSelectionSignal === 0) return;
    terminalRef.current?.clearSelection();
  }, [clearSelectionSignal]);

  useEffect(() => {
    const host = hostRef.current;
    if (host === null) return;

    const serverCols = clampCols(initialSizeRef.current.cols);
    const serverRows = clampRows(initialSizeRef.current.rows);

    const term = new Terminal({
      cols: serverCols,
      rows: serverRows,
      cursorBlink: true,
      fontSize: 12.5,
      lineHeight: 1.35,
      fontFamily:
        'ui-monospace, "SF Mono", "SFMono-Regular", Menlo, Consolas, "Liberation Mono", monospace',
      scrollback: 5000,
      theme: readCurrentTheme()
    });
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(host);
    terminalRef.current = term;

    // Restore any retained client-side scrollback before resuming via afterSeq.
    const initialBuffer = getTerminalClientBuffer(terminalId);
    if (initialBuffer.text.length > 0) {
      term.write(initialBuffer.text);
    }

    let lastCols = serverCols;
    let lastRows = serverRows;
    let fitRafId = 0;
    let disposed = false;

    const syncFitAndResize = () => {
      if (disposed) return;
      try {
        fitAddon.fit();
      } catch {
        // Container may have zero dimensions during initial layout or jsdom.
        return;
      }
      const nextCols = clampCols(term.cols);
      const nextRows = clampRows(term.rows);
      if (nextCols === lastCols && nextRows === lastRows) return;
      lastCols = nextCols;
      lastRows = nextRows;
      if (statusRef.current === 'running') {
        void workspaceTerminalApi.resize(terminalId, { cols: nextCols, rows: nextRows }).catch(() => undefined);
      }
    };

    const scheduleFit = () => {
      if (fitRafId !== 0) window.cancelAnimationFrame(fitRafId);
      fitRafId = window.requestAnimationFrame(() => {
        fitRafId = 0;
        syncFitAndResize();
      });
    };

    scheduleFit();
    if (statusRef.current === 'running') {
      window.requestAnimationFrame(() => {
        if (!disposed) term.focus();
      });
    }

    let resizeObserver: ResizeObserver | undefined;
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => {
        scheduleFit();
      });
      resizeObserver.observe(host);
    }

    // Live-sync xterm palette when SIDERA theme switches between light and dark.
    let themeObserver: MutationObserver | undefined;
    if (typeof MutationObserver !== 'undefined' && typeof document !== 'undefined') {
      themeObserver = new MutationObserver(() => {
        if (!disposed) {
          term.options.theme = readCurrentTheme();
        }
      });
      themeObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['data-theme']
      });
    }

    let inputChain = Promise.resolve();
    let needsPasteRepair = false;

    const dataSub = term.onData((data) => {
      if (disposed || statusRef.current !== 'running' || data.length === 0) return;
      const repairBracketedPaste = needsPasteRepair;
      needsPasteRepair = false;
      inputChain = inputChain
        .then(() =>
          workspaceTerminalApi.writeInput(terminalId, {
            data,
            ...(repairBracketedPaste ? { repairBracketedPaste: true } : {})
          })
        )
        .then(() => undefined)
        .catch((error: unknown) => {
          if (!disposed) {
            onErrorRef.current?.(error instanceof Error ? error.message : String(error));
          }
        });
    });

    const selectionSub = term.onSelectionChange(() => {
      if (disposed) return;
      onSelectionChangeRef.current(term.getSelection());
    });

    let hadStreamError = false;
    const subscription = workspaceTerminalApi.subscribe(terminalId, initialBuffer.latestSeq, {
      onOpen: () => {
        if (hadStreamError) {
          hadStreamError = false;
          needsPasteRepair = true;
        }
      },
      onError: () => {
        hadStreamError = true;
      },
      onEvent: (event: WorkspaceTerminalStreamEvent) => {
        if (disposed) return;
        if (event.type === 'snapshot' || event.type === 'resync') {
          term.reset();
          if (event.data.length > 0) {
            term.write(event.data);
          }
          resetTerminalClientBuffer(terminalId, event.seq, event.data);
          if (event.status === 'exited') {
            markWorkspaceTerminalExited(chatId, terminalId, {
              exitCode: event.exitCode,
              signal: event.signal,
              exitedAt: new Date().toISOString()
            });
          }
          return;
        }
        if (event.type === 'output') {
          const currentLatest = getTerminalClientBuffer(terminalId).latestSeq;
          if (event.seq <= currentLatest) return;
          if (event.data.length > 0) {
            term.write(event.data);
          }
          appendTerminalClientBuffer(terminalId, event.seq, event.data);
          return;
        }
        if (event.type === 'exit') {
          markWorkspaceTerminalExited(chatId, terminalId, {
            exitCode: event.exitCode,
            signal: event.signal,
            exitedAt: event.exitedAt
          });
        }
      }
    });

    return () => {
      disposed = true;
      if (fitRafId !== 0) window.cancelAnimationFrame(fitRafId);
      subscription.close();
      resizeObserver?.disconnect();
      themeObserver?.disconnect();
      dataSub.dispose();
      selectionSub.dispose();
      onSelectionChangeRef.current('');
      terminalRef.current = null;
      term.dispose();
    };
  }, [chatId, terminalId]);

  return (
    <div
      ref={hostRef}
      className="wt-viewport"
      data-terminal-id={terminalId}
    />
  );
}
