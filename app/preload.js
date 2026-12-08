const { contextBridge, ipcRenderer } = require('electron');

const ALLOWED_EVENTS = [
  'capture:state',
  'llm:start',
  'llm:token',
  'llm:done',
  'llm:error',
  'auto:mode',
  'status',
  'transcript',
  'stt:interim',
  'stt:final',
  'stt:status',
  'stt:metrics',
  'vad:state',
  'hide:toggle',
  'listening:toggle',
  'recent-audio:trigger',
  'audio:flush',
];

contextBridge.exposeInMainWorld('cue', {
  platform: process.platform,
  settingsGet: () => ipcRenderer.invoke('settings:get'),
  settingsSet: (patch) => ipcRenderer.invoke('settings:set', patch),
  setAutoMode: (mode) => ipcRenderer.invoke('auto:set-mode', mode),
  platformInfo: () => ipcRenderer.invoke('platform:info'),
  cheatsheetGet: () => ipcRenderer.invoke('cheatsheet:get'),
  cheatsheetSet: (text) => ipcRenderer.invoke('cheatsheet:set', text),
  ask: (payload) => ipcRenderer.send('ask', payload),
  captureToggle: () => ipcRenderer.invoke('capture:toggle').catch((err) => {
    console.error('[cue] captureToggle error', err);
    return false;
  }),
  captureStart: () => ipcRenderer.invoke('capture:start').catch((err) => {
    console.error('[cue] captureStart error', err);
    return false;
  }),
  notifyAutoCaptureReady: () => ipcRenderer.send('app:auto-capture-ready'),
  captureState: () => ipcRenderer.invoke('capture:state'),
  micPcm: (arrayBuffer) => ipcRenderer.send('mic:pcm', arrayBuffer),
  systemPcm: (arrayBuffer) => ipcRenderer.send('system:pcm', arrayBuffer),
  audioFlushed: (id) => ipcRenderer.send('audio:flushed', id),
  setIgnoreMouse: (v) => ipcRenderer.send('mouse:ignore', v),
  dragWindow: (payload) => ipcRenderer.send('window:drag', payload),
  resizeWindow: (payload) => ipcRenderer.send('window:resize', payload),
  clearTranscript: () => ipcRenderer.invoke('transcript:clear'),
  openPane: (url) => ipcRenderer.send('open-pane', url),
  quit: () => ipcRenderer.send('app:quit'),
  permissionsCheck: () => ipcRenderer.invoke('permissions:check'),
  permissionsRequest: () => ipcRenderer.invoke('permissions:request'),
  permissionsContinue: () => ipcRenderer.send('permissions:continue'),
  log: (msg) => ipcRenderer.send('log', msg),
  on: (channel, cb) => {
    if (!ALLOWED_EVENTS.includes(channel)) return;
    ipcRenderer.on(channel, (_e, data) => cb(data));
  },
});
