import type { TermClientMessage } from '@agentvan/shared';
import { ClipboardAddon, type IClipboardProvider } from '@xterm/addon-clipboard';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { type ITheme, Terminal } from '@xterm/xterm';
import { type RefObject, useEffect, useRef, useState } from 'react';
import { api, wsUrl } from '../api.ts';
import { IS_MAC } from '../format.ts';

const SELECTION_TIP_KEY = 'agentvan.dismissedSelectionTip';
function isSelectionTipDismissed(): boolean {
  try {
    return localStorage.getItem(SELECTION_TIP_KEY) === '1';
  } catch {
    return false;
  }
}

// macOS Terminal's "Clear Dark" profile (minus transparency) and Terminal's standard ANSI colors.
// Stays dark even with the light page theme: Claude Code's default colors assume a dark background.
const CLEAR_DARK: ITheme = {
  background: '#191d27',
  foreground: '#e0e0e0',
  cursor: '#8b8b8b',
  cursorAccent: '#191d27',
  selectionBackground: '#3a4a6b',
  black: '#000000',
  red: '#990000',
  green: '#00a600',
  yellow: '#999900',
  blue: '#0000b2',
  magenta: '#b200b2',
  cyan: '#00a6b2',
  white: '#bfbfbf',
  brightBlack: '#666666',
  brightRed: '#e50000',
  brightGreen: '#00d900',
  brightYellow: '#e5e500',
  brightBlue: '#0000ff',
  brightMagenta: '#e500e5',
  brightCyan: '#00e5e5',
  brightWhite: '#e5e5e5',
};

/** Makes a path pasteable into a shell; like macOS Terminal, prefixes special characters with \. */
function shellEscape(path: string): string {
  return path.replace(/[^\w\-./,:+@%=\u0080-￿]/g, '\\$&');
}

/**
 * Paths the agent can't rely on: macOS temporary items, e.g. the screenshot thumbnail dragged
 * from the corner of the screen. That file is only readable by the app receiving the drop and
 * is deleted right after it, so the agent would only see a dead path.
 */
function isTransientPath(path: string): boolean {
  return /\/TemporaryItems\/|^(\/private)?\/var\/folders\//.test(path);
}

/**
 * Gives each dropped file a path the agent can read. Stable local paths are used as-is (like
 * macOS Terminal); transient ones, and files without a path (browser), are copied to the daemon.
 * Reading starts immediately, before the drag source can delete a temporary file.
 */
async function droppedPaths(files: File[]): Promise<string[]> {
  const pathForFile = window.agentvanDesktop?.pathForFile;
  const results = files.map(async (file) => {
    const path = pathForFile?.(file) ?? '';
    if (path && !isTransientPath(path)) return path;
    try {
      return await api.saveTerminalFile(file.name, await file.arrayBuffer());
    } catch (err) {
      console.warn('[terminal] could not copy dropped file:', err);
      return path;
    }
  });
  return (await Promise.all(results)).filter(Boolean);
}

/** Writes text to the system clipboard, preferring Electron's native API over navigator.clipboard. */
async function copyToClipboard(text: string): Promise<void> {
  if (!text) return;
  try {
    if (window.agentvanDesktop?.copy) {
      await window.agentvanDesktop.copy(text);
      return;
    }
    await navigator.clipboard?.writeText(text);
  } catch {
    // clipboard write may be denied in unfocused browser tabs
  }
}

/**
 * OSC 52 provider that accepts standard clipboard targets ("c", empty, "pc", "p") and routes
 * writes through Electron's native clipboard when available (avoiding Chromium's user-gesture
 * restrictions on async PTY responses).
 */
const clipboardProvider: IClipboardProvider = {
  async readText(selection) {
    const target = String(selection ?? '');
    if (target !== 'c' && target !== '' && !target.includes('c')) return '';
    try {
      return (await navigator.clipboard?.readText()) ?? '';
    } catch {
      return '';
    }
  },
  async writeText(selection, text) {
    const target = String(selection ?? '');
    if (target !== '' && !target.includes('c') && !target.includes('p')) return;
    await copyToClipboard(text);
  },
};

/** Max reports sent per wheel event, so a very fast fling doesn't flood. */
const MAX_WHEEL_REPORTS = 12;

interface Props {
  terminalId: string;
  /** Whether it's visible and focused; focus and sizing depend on this */
  focused: boolean;
  onFocus?(): void;
  /** For typing text into the terminal from outside; sent as a paste, not submitted. */
  inputRef?: RefObject<((text: string) => void) | null>;
}

/**
 * Terminal in the browser. Attaches to the server's tmux session as a separate client;
 * when the component unmounts only this client detaches and the session keeps running.
 * On reconnect tmux redraws the screen, so history isn't lost.
 */
export function TerminalView({ terminalId, focused, onFocus, inputRef }: Props) {
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const onFocusRef = useRef(onFocus);
  onFocusRef.current = onFocus;
  const [state, setState] = useState<'connecting' | 'open' | 'closed'>('connecting');
  const [showSelectionTip, setShowSelectionTip] = useState(() => !isSelectionTipDismissed());

  const dismissSelectionTip = () => {
    setShowSelectionTip(false);
    try {
      localStorage.setItem(SELECTION_TIP_KEY, '1');
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const term = new Terminal({
      fontFamily: "'SF Mono', ui-monospace, Menlo, Monaco, 'Cascadia Code', monospace",
      fontSize: 13,
      lineHeight: 1.2,
      cursorBlink: true,
      allowProposedApi: true,
      // tmux captures the mouse, so text is selected while holding Option.
      macOptionClickForcesSelection: true,
      // Off: on some keyboard layouts (e.g. Turkish) characters like @, #, $, {, [ are typed with Option.
      // Shift+Enter for a newline in Claude Code is defined separately below.
      macOptionIsMeta: false,
      scrollback: 0, // history is kept in tmux
      theme: CLEAR_DARK,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.loadAddon(new WebLinksAddon());
    term.loadAddon(new ClipboardAddon(undefined, clipboardProvider));
    term.open(host);
    termRef.current = term;
    if (inputRef) {
      inputRef.current = (text) => {
        term.paste(text);
        term.focus();
      };
    }

    let socket: WebSocket | null = null;
    let disposed = false;
    let retry: ReturnType<typeof setTimeout> | null = null;

    const send = (message: TermClientMessage) => {
      if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
    };

    const refit = () => {
      if (host.clientWidth < 40 || host.clientHeight < 40) return; // don't measure while hidden
      try {
        fit.fit();
      } catch {
        return;
      }
      send({ t: 'r', cols: term.cols, rows: term.rows });
    };

    const connect = () => {
      if (disposed) return;
      refit();
      setState('connecting');
      const ws = new WebSocket(wsUrl(`/ws/term/${terminalId}?cols=${term.cols}&rows=${term.rows}`));
      socket = ws;
      ws.onopen = () => {
        setState('open');
        refit();
      };
      ws.onmessage = (event) => term.write(typeof event.data === 'string' ? event.data : '');
      ws.onclose = (event) => {
        if (disposed) return;
        // 1000 and 4404: the terminal really closed. Anything else is a dropped connection; retry.
        if (event.code === 1000 || event.code === 4404) {
          setState('closed');
          return;
        }
        setState('connecting');
        retry = setTimeout(connect, 1500);
      };
    };

    const input = term.onData((data) => send({ t: 'i', d: data }));

    term.attachCustomKeyEventHandler((event) => {
      // Shift+Enter: newline instead of submit in Claude Code (sent as Meta+Enter).
      if (event.key === 'Enter' && event.shiftKey && !event.ctrlKey && !event.metaKey) {
        if (event.type === 'keydown') send({ t: 'i', d: '\x1b\r' });
        return false;
      }
      return true;
    });

    // Scrolling. xterm.js sends a single wheel report per event no matter how many lines
    // the motion spans, and additionally slows down trackpads; one notch of a mouse wheel
    // scrolls one line. Here we send as many reports as the motion's pixel distance:
    // content moves as far as the finger does. Claude Code scrolls one line per report
    // and speeds up by itself when reports come quickly.
    let sgrMouse = false; // whether tmux wants mouse reports in SGR (1006) format
    const trackSgr = (on: boolean) => (params: (number | number[])[]) => {
      if (params.includes(1006)) sgrMouse = on;
      return false; // xterm.js continues its own handling
    };
    const sgrOn = term.parser.registerCsiHandler({ prefix: '?', final: 'h' }, trackSgr(true));
    const sgrOff = term.parser.registerCsiHandler({ prefix: '?', final: 'l' }, trackSgr(false));
    let wheelRemainder = 0;
    term.attachCustomWheelEventHandler((event) => {
      // Leave it to xterm.js when mouse tracking is off or a modifier is held (including pinch zoom).
      if (!sgrMouse || term.modes.mouseTrackingMode === 'none') return true;
      if (event.deltaY === 0 || event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return true;
      const screen = host.querySelector('.xterm-screen');
      if (!screen) return true;
      const rect = screen.getBoundingClientRect();
      const cellHeight = rect.height / term.rows;
      const cellWidth = rect.width / term.cols;
      if (!(cellHeight > 0) || !(cellWidth > 0)) return true;

      const lines =
        event.deltaMode === WheelEvent.DOM_DELTA_PIXEL
          ? event.deltaY / cellHeight
          : event.deltaMode === WheelEvent.DOM_DELTA_PAGE
            ? event.deltaY * term.rows
            : event.deltaY;
      // Reset the accumulated fraction when the direction changes.
      if (wheelRemainder !== 0 && Math.sign(wheelRemainder) !== Math.sign(lines)) wheelRemainder = 0;
      wheelRemainder += lines;
      const whole = Math.trunc(wheelRemainder);
      wheelRemainder -= whole;
      if (whole !== 0) {
        const col = Math.min(term.cols, Math.max(1, Math.floor((event.clientX - rect.left) / cellWidth) + 1));
        const row = Math.min(term.rows, Math.max(1, Math.floor((event.clientY - rect.top) / cellHeight) + 1));
        const report = `\x1b[<${whole < 0 ? 64 : 65};${col};${row}M`;
        send({ t: 'i', d: report.repeat(Math.min(Math.abs(whole), MAX_WHEEL_REPORTS)) });
      }
      return false; // xterm.js doesn't send its single report; still prevents the page from scrolling
    });

    const observer = new ResizeObserver(() => refit());
    observer.observe(host);

    const onFocusIn = () => onFocusRef.current?.();
    host.addEventListener('focusin', onFocusIn);

    // Copy local xterm.js selections (e.g. Option+drag when tmux captures the mouse) on release.
    const onMouseUp = () => {
      if (!term.hasSelection()) return;
      const selected = term.getSelection();
      if (selected) void copyToClipboard(selected);
    };
    host.addEventListener('mouseup', onMouseUp);

    // File drag and drop: types the files' paths, like macOS Terminal. Sent as a paste
    // so Claude Code can recognize image paths and take them as attachments.
    // Files without a usable path (screenshot thumbnails, browser drops) are copied first.
    const hasFiles = (event: DragEvent) => event.dataTransfer?.types.includes('Files') ?? false;
    const onDragOver = (event: DragEvent) => {
      if (!hasFiles(event)) return;
      event.preventDefault(); // otherwise the window tries to open the file
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
    };
    const onDrop = (event: DragEvent) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      // The file list is emptied once the event returns, so take it now.
      const files = Array.from(event.dataTransfer?.files ?? []);
      if (files.length === 0) return;
      void droppedPaths(files).then((paths) => {
        if (disposed || paths.length === 0) return;
        term.paste(`${paths.map(shellEscape).join(' ')} `);
        term.focus();
      });
    };
    host.addEventListener('dragover', onDragOver);
    host.addEventListener('drop', onDrop);

    connect();

    return () => {
      disposed = true;
      if (retry) clearTimeout(retry);
      observer.disconnect();
      host.removeEventListener('focusin', onFocusIn);
      host.removeEventListener('mouseup', onMouseUp);
      host.removeEventListener('dragover', onDragOver);
      host.removeEventListener('drop', onDrop);
      input.dispose();
      sgrOn.dispose();
      sgrOff.dispose();
      socket?.close();
      term.dispose();
      termRef.current = null;
      if (inputRef) inputRef.current = null;
    };
    // `inputRef` is a stable ref object.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [terminalId]);

  useEffect(() => {
    if (focused) termRef.current?.focus();
  }, [focused, terminalId]);

  return (
    <div className="relative h-full w-full" style={{ background: CLEAR_DARK.background }}>
      <div ref={hostRef} className="h-full w-full" />
      {state !== 'open' && (
        <div className="pointer-events-none absolute inset-x-0 top-2 flex justify-center">
          <span className="rounded-md border border-border bg-raised px-2.5 py-1 text-xs text-muted">
            {state === 'connecting' ? 'Connecting…' : 'Terminal closed'}
          </span>
        </div>
      )}
      {state === 'open' && showSelectionTip && (
        <div className="pointer-events-none absolute right-2.5 bottom-2 flex justify-end">
          <div className="pointer-events-auto flex items-center gap-2 rounded-md border border-border/80 bg-panel/90 px-2.5 py-1 text-[11px] text-muted shadow-sm backdrop-blur-xs">
            <span>Tip: Hold <kbd className="rounded border border-border px-1 font-mono text-[10px] text-text">{IS_MAC ? 'Option' : 'Alt'}</kbd> + drag to select text</span>
            <button
              type="button"
              onClick={dismissSelectionTip}
              aria-label="Dismiss tip"
              className="text-faint hover:text-text"
            >
              ×
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
