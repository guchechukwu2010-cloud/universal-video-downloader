'use strict';
const { contextBridge, ipcRenderer } = require('electron');

const call = (channel) => (...args) => ipcRenderer.invoke(channel, ...args);

contextBridge.exposeInMainWorld('vidpull', {
  info: call('app:info'),
  analyze: call('video:analyze'),
  download: call('video:download'),
  cancel: call('download:cancel'),
  chooseFolder: call('folder:choose'),
  showItem: call('shell:showItem'),
  openExternal: call('shell:openExternal'),
  onProgress(cb) {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('download:progress', handler);
    return () => ipcRenderer.removeListener('download:progress', handler);
  },
});
