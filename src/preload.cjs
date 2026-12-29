const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('coreSync', {
  refresh: () => ipcRenderer.invoke('catalog:refresh'),
  chooseCard: () => ipcRenderer.invoke('card:choose'),
  scanCard: () => ipcRenderer.invoke('card:scan'),
  recover: () => ipcRenderer.invoke('card:recover'),
  openRelease: key => ipcRenderer.invoke('catalog:release', key),
  listFirmware: () => ipcRenderer.invoke('firmware:list'),
  openFirmware: id => ipcRenderer.invoke('firmware:open', id),
  markFirstSelection: () => ipcRenderer.invoke('selection:initialized'),
  setTheme: theme => ipcRenderer.invoke('preference:theme', theme),
  setUnknownUpdates: enabled => ipcRenderer.invoke('preference:update-unknown', enabled),
  sync: (keys, target, options) => ipcRenderer.invoke('sync:start', keys, target, options),
  cancel: () => ipcRenderer.invoke('sync:cancel'),
  onProgress: callback => {
    ipcRenderer.on('sync:progress', (_event, data) => callback(data));
  },
});
