'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('memguard', {
  getState: () => ipcRenderer.invoke('memguard:state'),
  refresh: () => ipcRenderer.invoke('memguard:refresh'),
  setPaused: (paused) => ipcRenderer.invoke('memguard:pause', paused),
  saveSettings: (settings) => ipcRenderer.invoke('memguard:save', settings),
  requestRestart: (target) => ipcRenderer.invoke('memguard:restart', target),
  subscribe: (callback) => {
    const listener = (_event, update) => callback(update);
    ipcRenderer.on('memguard:update', listener);
    return () => ipcRenderer.removeListener('memguard:update', listener);
  },
});
