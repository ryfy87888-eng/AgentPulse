'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('agentPulse', {
  getUsage: () => ipcRenderer.invoke('usage:get'),
  refreshUsage: () => ipcRenderer.invoke('usage:refresh'),
  setIslandState: (state) => ipcRenderer.invoke('island:set-state', state),
  dragMove: (deltaX) => ipcRenderer.send('island:drag-x', deltaX),
  hideToTray: () => ipcRenderer.send('island:hide'),
  quitApp: () => ipcRenderer.send('island:quit'),
  onUsageUpdate: (cb) => {
    const handler = (_event, payload) => cb(payload);
    ipcRenderer.on('usage:update', handler);
    return () => ipcRenderer.removeListener('usage:update', handler);
  },
  onStateSync: (cb) => {
    const handler = (_event, state) => cb(state);
    ipcRenderer.on('island:state-sync', handler);
    return () => ipcRenderer.removeListener('island:state-sync', handler);
  },
});
