const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('cievelDesktop', {
  isDesktop: true,
  platform: process.platform,
  minimize: () => ipcRenderer.invoke('window:minimize'),
  toggleMaximize: () => ipcRenderer.invoke('window:toggleMaximize'),
  close: () => ipcRenderer.invoke('window:close'),
  isMaximized: () => ipcRenderer.invoke('window:isMaximized'),
  onMaximizedChange: (cb) => {
    const handler = (_event, isMax) => cb(Boolean(isMax));
    ipcRenderer.on('window:maximized-changed', handler);
    return () => ipcRenderer.removeListener('window:maximized-changed', handler);
  },
  pickFile: (options) => ipcRenderer.invoke('dialog:pickFile', options || {}),
  pickDirectory: (options) => ipcRenderer.invoke('dialog:pickDirectory', options || {}),
  openExternal: (url) => ipcRenderer.invoke('shell:openExternal', url),
  getDesktopInfo: () => ipcRenderer.invoke('app:getDesktopInfo'),
  quit: () => ipcRenderer.invoke('app:quit'),
});
