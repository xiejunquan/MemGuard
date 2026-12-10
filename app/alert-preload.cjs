'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('memoryAlert', {
  read: () => ipcRenderer.invoke('memory-alert:read'),
  ready: () => ipcRenderer.invoke('memory-alert:ready'),
  choose: (choice) => ipcRenderer.send('memory-alert:choose', choice),
});
