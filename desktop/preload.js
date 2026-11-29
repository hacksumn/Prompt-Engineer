'use strict';
const { contextBridge, ipcRenderer } = require('electron');

const call = (channel, ...args) => ipcRenderer.invoke(channel, ...args);

contextBridge.exposeInMainWorld('aim', {
  getSettings: () => call('settings:get'),
  saveSettings: patch => call('settings:save', patch),
  setKey: (provider, key) => call('key:set', provider, key),
  listModels: () => call('models:list'),
  diagnose: payload => call('optimize:diagnose', payload),
  optimize: payload => call('optimize:run', payload),
  test: payload => call('optimize:test', payload),
  cancel: () => call('optimize:cancel'),
  onProgress: cb => {
    const fn = (_e, p) => cb(p);
    ipcRenderer.on('optimize:progress', fn);
    return () => ipcRenderer.removeListener('optimize:progress', fn);
  },
  ollamaStatus: () => call('ollama:status'),
  ollamaInstall: () => call('ollama:install'),
  testConnection: () => call('provider:test'),
  ollamaPull: model => call('ollama:pull', model),
  onPullProgress: cb => {
    const fn = (_e, p) => cb(p);
    ipcRenderer.on('ollama:progress', fn);
    return () => ipcRenderer.removeListener('ollama:progress', fn);
  },
  library: {
    list: () => call('library:list'),
    save: item => call('library:save', item),
    remove: id => call('library:delete', id),
    import: () => call('library:import'),
    export: () => call('library:export')
  },
  copy: text => call('clipboard:write', text),
  openExternal: url => call('open:external', url)
});
