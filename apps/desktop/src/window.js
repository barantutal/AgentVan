/** @param {() => Electron.BrowserWindow} createWindow */
export function createWindowController(createWindow) {
  /** @type {Electron.BrowserWindow | null} */
  let win = null;
  // The daemon address is known before authentication. Only reopen a page
  // that startup has explicitly selected (setup or the authenticated panel).
  let page = '';

  function current() {
    return win && !win.isDestroyed() ? win : null;
  }

  /** @param {string} url */
  function load(url) {
    page = url;
    win = current() ?? createWindow();
    void win.loadURL(url);
  }

  function show() {
    const existing = current();
    if (!existing) {
      if (page) load(page);
      return;
    }
    if (existing.isMinimized()) existing.restore();
    existing.show();
    existing.focus();
  }

  return { current, load, show };
}
