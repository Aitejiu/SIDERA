import * as React from 'react';
import { Quote } from 'lucide-react';
import type { Terminal as XTerm } from '@xterm/xterm';
import type { FitAddon as FitAddonType } from '@xterm/addon-fit';
import type { WorkspaceTerminalSummary } from '../../shared/types';

export interface TerminalTab extends WorkspaceTerminalSummary {
  readonly output: string;
  readonly seq: number;
  readonly exited: boolean;
  readonly exitCode: number | null;
}

export function TerminalTabView(props: {
  readonly tab: TerminalTab;
  readonly onInput: (data: string) => void;
  readonly onResize: (cols: number, rows: number) => void;
  readonly onQuote: (text: string) => void;
}): React.ReactElement {
  const { tab } = props;
  const containerRef = React.useRef<HTMLDivElement | null>(null);
  const terminalRef = React.useRef<XTerm | null>(null);
  const fitRef = React.useRef<FitAddonType | null>(null);
  const previousOutputRef = React.useRef<string>('');
  const [ready, setReady] = React.useState(false);
  const [selectedText, setSelectedText] = React.useState('');
  const [fallbackInput, setFallbackInput] = React.useState('');
  const onInputRef = React.useRef(props.onInput);
  const onResizeRef = React.useRef(props.onResize);
  const onQuoteRef = React.useRef(props.onQuote);
  onInputRef.current = props.onInput;
  onResizeRef.current = props.onResize;
  onQuoteRef.current = props.onQuote;

  React.useEffect(() => {
    let disposed = false;
    let cleanupData: { dispose(): void } | null = null;
    let cleanupSelection: { dispose(): void } | null = null;
    let resizeObserver: ResizeObserver | null = null;
    let onWindowResize: (() => void) | null = null;
    if (!containerRef.current) {
      setReady(false);
      return;
    }
    // jsdom lacks canvas measurement/ResizeObserver; safely use the readable fallback shell.
    if (typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent)) {
      setReady(false);
      return;
    }
    void (async () => {
      try {
        const [{ Terminal }, { FitAddon }] = await Promise.all([
          import('@xterm/xterm'),
          import('@xterm/addon-fit')
        ]);
        if (disposed || !containerRef.current) return;
        const terminal = new Terminal({
          cursorBlink: false,
          fontSize: 12,
          scrollback: 1000,
          theme: {
            background: '#14151a',
            foreground: '#eceef2',
            cursor: '#a7b7ff',
            selectionBackground: '#465bb3'
          }
        });
        const fit = new FitAddon();
        terminal.loadAddon(fit);
        terminal.open(containerRef.current);
        terminalRef.current = terminal;
        fitRef.current = fit;
        cleanupData = terminal.onData((data) => {
          onInputRef.current(data);
        });
        cleanupSelection = terminal.onSelectionChange(() => {
          try {
            const selection = terminal.getSelection();
            if (selection.trim().length > 0) setSelectedText(selection);
          } catch {
            // Ignore selection API errors in non-browser environments.
          }
        });
        const fitAndReport = (): void => {
          if (disposed) return;
          try {
            fit.fit();
            const cols = terminal.cols;
            const rows = terminal.rows;
            if (Number.isInteger(cols) && Number.isInteger(rows) && cols > 0 && rows > 0) {
              onResizeRef.current(cols, rows);
            }
          } catch {
            // Fitting requires measured dimensions; skip safely in headless environments.
          }
        };
        if (typeof ResizeObserver !== 'undefined') {
          resizeObserver = new ResizeObserver(() => fitAndReport());
          resizeObserver.observe(containerRef.current);
        } else if (typeof window !== 'undefined') {
          onWindowResize = () => fitAndReport();
          window.addEventListener('resize', onWindowResize);
        }
        setReady(true);
      } catch {
        setReady(false);
        terminalRef.current = null;
        fitRef.current = null;
      }
    })();
    return () => {
      disposed = true;
      cleanupData?.dispose();
      cleanupSelection?.dispose();
      resizeObserver?.disconnect();
      if (onWindowResize && typeof window !== 'undefined') {
        window.removeEventListener('resize', onWindowResize);
      }
      try {
        terminalRef.current?.dispose();
      } catch {
        // Ignore terminal disposal errors.
      }
      terminalRef.current = null;
      fitRef.current = null;
    };
  }, []);

  React.useEffect(() => {
    if (!ready) return;
    const terminal = terminalRef.current;
    if (!terminal) return;
    const previous = previousOutputRef.current;
    const output = tab.output;
    try {
      if (output === previous) return;
      if (output.startsWith(previous)) {
        terminal.write(output.slice(previous.length));
      } else {
        terminal.reset();
        terminal.write(output);
      }
      previousOutputRef.current = output;
    } catch {
      // Ignore write errors in degraded environments.
    }
  }, [ready, tab.output]);

  const quoteSelection = (): void => {
    const text = selectedText.trim();
    if (text.length === 0) return;
    props.onQuote(text);
    setSelectedText('');
    try {
      terminalRef.current?.clearSelection();
    } catch {
      // Ignore selection clearing errors.
    }
  };

  return (
    <div className="terminal-tab-view" data-testid="terminal-tab-view">
      <div
        ref={containerRef}
        className="terminal-xterm"
        style={{ display: ready ? 'block' : 'none' }}
      />
      {!ready ? (
        <div className="terminal-fallback-wrap">
          <pre
            className="terminal-fallback"
            data-testid="terminal-fallback"
            tabIndex={0}
            onMouseUp={() => {
              try {
                const selected = window.getSelection?.()?.toString().trim() ?? '';
                if (selected.length > 0) setSelectedText(selected);
              } catch {
                // Selection capture is best-effort.
              }
            }}
          >
            {tab.output || '（交互终端已就绪，等待输出…）'}
          </pre>
          <form
            className="row terminal-fallback-input"
            onSubmit={(event) => {
              event.preventDefault();
              if (tab.exited) return;
              props.onInput(`${fallbackInput}\r`);
              setFallbackInput('');
            }}
          >
            <input
              className="input grow mono"
              aria-label="终端输入"
              placeholder={tab.exited ? '终端已退出' : '输入命令并回车…'}
              disabled={tab.exited}
              value={fallbackInput}
              onChange={(event) => setFallbackInput(event.target.value)}
            />
            <button type="submit" className="btn subtle sm" disabled={tab.exited}>
              发送
            </button>
          </form>
        </div>
      ) : null}
      {selectedText.trim().length > 0 ? (
        <button
          type="button"
          className="terminal-selection-quote"
          data-testid="terminal-quote-selection"
          onClick={quoteSelection}
        >
          <Quote size={12} aria-hidden="true" />
          引用到对话
        </button>
      ) : null}
    </div>
  );
}
