const { contextBridge, ipcRenderer } = require('electron');

if (location.protocol === 'file:') {
  contextBridge.exposeInMainWorld('cloudConnection', {
    current: () => ipcRenderer.invoke('cloud:current'),
    connect: (address) => ipcRenderer.invoke('cloud:connect', address),
  });
} else {
  contextBridge.exposeInMainWorld('consoleLiteCloud', true);
  contextBridge.exposeInMainWorld('consoleLiteSaveRecord', (path, name, contents) => ipcRenderer.invoke('cloud:save-record', path, name, contents));
}
