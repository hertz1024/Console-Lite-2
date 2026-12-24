const { contextBridge, ipcRenderer } = require('electron');

if (location.protocol === 'file:') {
  contextBridge.exposeInMainWorld('cloudConnection', {
    current: () => ipcRenderer.invoke('cloud:current'),
    connect: (address) => ipcRenderer.invoke('cloud:connect', address),
  });
} else if ((location.protocol === 'https:' || location.protocol === 'http:') && location.pathname === '/') {
  contextBridge.exposeInMainWorld('consoleLiteCloud', true);
  if (!process.argv.includes('--console-lite-projector')) {
    contextBridge.exposeInMainWorld('consoleLiteSaveRecord', (path, name, contents) => ipcRenderer.invoke('cloud:save-record', path, name, contents));
  }
}
