// What the panel needs from the desktop app:
// - bring the window to the front when a notification is clicked (window.focus() is enough in a browser, but doesn't raise the app in Electron)
// - find the path of a file dropped onto the terminal (File.path is gone since Electron 32; webUtils is needed)
// - choose the project directory in the launcher with the native folder picker
// - the setup screen (setup.html): dependency report, re-check, continue, copy a command
const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('agentvanDesktop', {
  focus: () => ipcRenderer.send('agentvan:focus'),
  pathForFile: (file) => webUtils.getPathForFile(file),
  pickDirectory: (defaultPath) => ipcRenderer.invoke('agentvan:pickDirectory', defaultPath),
  copy: (text) => ipcRenderer.invoke('agentvan:copy', text),
  setup: {
    state: () => ipcRenderer.invoke('agentvan:setup:state'),
    recheck: () => ipcRenderer.invoke('agentvan:setup:recheck'),
    continue: () => ipcRenderer.invoke('agentvan:setup:continue'),
  },
});
