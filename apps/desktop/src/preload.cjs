// What the panel needs from the desktop app:
// - bring the window to the front when a notification is clicked (window.focus() is enough in a browser, but doesn't raise the app in Electron)
// - find the path of a file dropped onto the terminal (File.path is gone since Electron 32; webUtils is needed)
// - choose the project directory in the launcher with the native folder picker
// - the setup screen (setup.html): dependency report, re-check, continue, copy a command
// - desktop auto-update status, preferences, and actions (strictly scoped IPC; never exposes electron-updater)
const { contextBridge, ipcRenderer, webUtils } = require('electron');

/**
 * Subscribes to a main-process event channel and returns a cleanup callback.
 * @param {string} channel
 * @param {(payload: any) => void} listener
 */
function subscribe(channel, listener) {
  if (typeof listener !== 'function') return () => {};
  const wrapped = (_event, payload) => listener(payload);
  ipcRenderer.on(channel, wrapped);
  return () => {
    ipcRenderer.removeListener(channel, wrapped);
  };
}

contextBridge.exposeInMainWorld('agentvanDesktop', {
  menuBar: process.platform === 'darwin' ? {
    update: (rows, details) => ipcRenderer.send('agentvan:menuBar:update', rows, details),
    onOpen: (listener) => subscribe('agentvan:menuBar:open', listener),
  } : undefined,
  machines: (input) => ipcRenderer.invoke('agentvan:machines', input),
  focus: () => ipcRenderer.send('agentvan:focus'),
  pathForFile: (file) => webUtils.getPathForFile(file),
  pickDirectory: (defaultPath) => ipcRenderer.invoke('agentvan:pickDirectory', defaultPath),
  copy: (text) => ipcRenderer.invoke('agentvan:copy', text),
  openFile: (projectPath, relPath, line) => ipcRenderer.invoke('agentvan:openFile', { projectPath, relPath, line }),
  setup: {
    state: () => ipcRenderer.invoke('agentvan:setup:state'),
    recheck: () => ipcRenderer.invoke('agentvan:setup:recheck'),
    continue: () => ipcRenderer.invoke('agentvan:setup:continue'),
  },
  updates: {
    getStatus: () => ipcRenderer.invoke('agentvan:updates:getStatus'),
    checkForUpdates: () => ipcRenderer.invoke('agentvan:updates:check'),
    notifyOnline: () => ipcRenderer.invoke('agentvan:updates:notifyOnline'),
    downloadUpdate: () => ipcRenderer.invoke('agentvan:updates:download'),
    installUpdate: () => ipcRenderer.invoke('agentvan:updates:install'),
    postponeUpdate: () => ipcRenderer.invoke('agentvan:updates:postpone'),
    getPreferences: () => ipcRenderer.invoke('agentvan:updates:getPreferences'),
    setPreferences: (patch) => ipcRenderer.invoke('agentvan:updates:setPreferences', patch),
    openReleasePage: () => ipcRenderer.invoke('agentvan:updates:openReleasePage'),
    onStatusChanged: (listener) => subscribe('agentvan:updates:status', listener),
    onOpenSettings: (listener) => subscribe('agentvan:openSettings', listener),
  },
});
