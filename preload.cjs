// The only bridge between the app window and the rest of Agent Hub. The page gets exactly two functions:
// send a message to the hub, and receive messages from it. No Node, no files, no network.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('hub', {
  send: msg => ipcRenderer.send('hub:send', msg),
  onMessage: cb => { ipcRenderer.removeAllListeners('hub:msg'); ipcRenderer.on('hub:msg', (_e, m) => cb(m)); },
  // The sandbox's Claude sign-in: the page can set or clear it and ask whether one is set, never read it back.
  setSecret: (name, value) => ipcRenderer.invoke('secret:set', name, value),
  secretStatus: () => ipcRenderer.invoke('secret:status'),
});
