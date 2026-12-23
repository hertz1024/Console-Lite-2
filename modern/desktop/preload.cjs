const { contextBridge, ipcRenderer } = require('electron');

function listen(channel, callback) {
  ipcRenderer.on(channel, (_event, ...args) => callback(...args));
}

if (process.argv.includes('--console-lite-projector')) {
  contextBridge.exposeInMainWorld('consoleLite', {
    onFrame: (callback) => listen('projection:frame', callback),
    ready: () => ipcRenderer.send('projection:ready'),
    fullscreen: () => ipcRenderer.send('projection:fullscreen'),
    onFullscreen: (callback) => listen('projection:fullscreen-state', callback),
  });
} else {
  contextBridge.exposeInMainWorld('consoleLite', {
    restore: () => ipcRenderer.invoke('document:restore'),
    recover: (snapshot, dirty) => ipcRenderer.invoke('document:recover', snapshot, dirty),
    save: (snapshot, saveAs) => ipcRenderer.invoke('document:save', snapshot, saveAs),
    open: (path) => ipcRenderer.invoke('document:open', path),
    clear: () => ipcRenderer.invoke('document:clear'),
    confirmReplace: () => ipcRenderer.invoke('document:confirm-replace'),
    putAttachment: (data) => ipcRenderer.invoke('document:put-attachment', data),
    readAttachment: (id) => ipcRenderer.invoke('document:read-attachment', id),
    exportAttachment: (id, name) => ipcRenderer.invoke('document:export-attachment', id, name),
    exportText: (name, contents, kind) => ipcRenderer.invoke('document:export-text', name, contents, kind),
    importLegacy: (kind) => ipcRenderer.invoke('document:import-legacy', kind),
    onCommand: (callback) => listen('controller:command', callback),
    ready: () => ipcRenderer.send('controller:ready'),
    closeReady: (success) => ipcRenderer.send('controller:close-ready', success),
    projection: (show) => ipcRenderer.send('projection:open', show),
    publish: (scene) => ipcRenderer.send('projection:publish', scene),
    onConnection: (callback) => listen('controller:projection-state', callback),
  });
}
