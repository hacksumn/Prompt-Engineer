'use strict';
const { app, BrowserWindow, ipcMain, dialog, clipboard, shell, safeStorage, session } = require('electron');
const fs = require('fs');
const path = require('path');
const { createStore } = require('./src/store');
const providers = require('./src/providers');
const pipeline = require('./src/pipeline');
const ollama = require('./src/ollama');

if (process.env.AIM_USER_DATA) app.setPath('userData', process.env.AIM_USER_DATA);

// ---- diagnostics: a log file next to the app's data, and visible errors instead of silent failure ----
let logFile = '';
function log(msg) {
  try {
    if (!logFile) logFile = path.join(app.getPath('userData'), 'aim-studio.log');
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    fs.appendFileSync(logFile, new Date().toISOString() + ' ' + msg + '\n');
  } catch { /* logging must never crash the app */ }
}
let shownFatal = false;
function fatal(title, e) {
  const text = e && e.stack ? e.stack : String(e);
  log('FATAL ' + title + ': ' + text);
  if (!shownFatal && !process.env.AIM_SELFTEST) {
    shownFatal = true;
    try { dialog.showErrorBox('AIM Studio: ' + title, String(e && e.message ? e.message : e) + '\n\nDetails were saved to:\n' + logFile); } catch { /* ignore */ }
  }
}
process.on('uncaughtException', e => fatal('unexpected error', e));
process.on('unhandledRejection', e => fatal('unexpected error', e));
log('start ' + app.getVersion() + ' electron ' + process.versions.electron + ' ' + process.platform + ' ' + process.arch);

let store;
let win;
const jobs = new Map(); // webContents id -> AbortController

const cryptoAdapter = {
  isAvailable: () => safeStorage.isEncryptionAvailable(),
  encrypt: s => safeStorage.encryptString(s).toString('base64'),
  decrypt: s => safeStorage.decryptString(Buffer.from(s, 'base64'))
};

function activeConfig() {
  const s = store.getSettings();
  const p = s.provider;
  return {
    provider: p,
    model: (s.models[p] || '').trim(),
    baseUrl: (s.baseUrls[p] || '').trim(),
    apiKey: store.getKey(p),
    settings: s
  };
}

function makeComplete(cfg) {
  return args => providers.complete({ provider: cfg.provider, model: cfg.model, baseUrl: cfg.baseUrl, apiKey: cfg.apiKey }, args);
}

function fail(e) {
  const message = e && e.message ? String(e.message) : 'Something went wrong.';
  return { ok: false, error: message, cancelled: Boolean(e && (e.cancelled || /^Cancelled/.test(message))) };
}

function trusted(event) {
  // Only our own window, loaded from our own file, may call the main process.
  const url = event.senderFrame && event.senderFrame.url;
  return Boolean(url && url.startsWith('file://') && url.endsWith('/renderer/index.html'));
}

function handle(channel, fn) {
  ipcMain.handle(channel, async (event, ...args) => {
    if (!trusted(event)) return { ok: false, error: 'Blocked.' };
    try { return await fn(event, ...args); } catch (e) { return fail(e); }
  });
}

function startJob(event) {
  const id = event.sender.id;
  const prev = jobs.get(id);
  if (prev) prev.abort();
  const ac = new AbortController();
  jobs.set(id, ac);
  return { ac, done: () => { if (jobs.get(id) === ac) jobs.delete(id); } };
}

function registerIpc() {
  handle('settings:get', () => {
    const s = store.getSettings();
    return { ok: true, settings: s, hasKey: Object.fromEntries(Object.keys(providers.PROVIDERS).map(k => [k, store.hasKey(k)])), secureStorage: store.keysAvailable(),
      providers: Object.fromEntries(Object.entries(providers.PROVIDERS).map(([k, v]) => [k, { label: v.label, needsKey: v.needsKey, baseUrl: v.baseUrl, free: v.free || '', keyUrl: v.keyUrl || '' }])),
      suggestedModels: ollama.SUGGESTED };
  });
  handle('settings:save', (_e, patch) => {
    const allowed = ['provider', 'models', 'baseUrls', 'target', 'mode', 'maxRounds'];
    const clean = {};
    for (const k of allowed) if (patch && k in patch) clean[k] = patch[k];
    if (clean.provider && !providers.PROVIDERS[clean.provider]) throw new Error('Unknown provider.');
    return { ok: true, settings: store.saveSettings(clean) };
  });
  handle('key:set', (_e, provider, key) => {
    if (!providers.PROVIDERS[provider]) throw new Error('Unknown provider.');
    store.setKey(provider, typeof key === 'string' ? key : '');
    return { ok: true, hasKey: store.hasKey(provider) };
  });
  handle('models:list', async () => {
    const cfg = activeConfig();
    return { ok: true, models: await providers.listModels(cfg) };
  });

  handle('ollama:status', async () => ({ ok: true, ...(await ollama.status(store.getSettings().baseUrls.ollama)) }));
  handle('ollama:pull', async (event, model) => {
    const job = startJob(event);
    try {
      await ollama.pull(store.getSettings().baseUrls.ollama, model, { signal: job.ac.signal, onProgress: p => { if (!event.sender.isDestroyed()) event.sender.send('ollama:progress', p); } });
      const st = await ollama.status(store.getSettings().baseUrls.ollama);
      const cur = store.getSettings();
      if (!cur.models.ollama) store.saveSettings({ models: { ollama: String(model).trim() } });
      return { ok: true, ...st, model: String(model).trim() };
    } finally { job.done(); }
  });

  handle('optimize:diagnose', async (event, { input, target }) => {
    const cfg = activeConfig();
    const job = startJob(event);
    try {
      const out = await pipeline.diagnose({ input, target, complete: makeComplete(cfg), signal: job.ac.signal });
      return { ok: true, ...out };
    } finally { job.done(); }
  });
  handle('optimize:run', async (event, { input, answers, diagnosis, target }) => {
    const cfg = activeConfig();
    const job = startJob(event);
    try {
      const out = await pipeline.optimize({
        input, answers: Array.isArray(answers) ? answers : [], diagnosis, target,
        mode: cfg.settings.mode, maxRounds: cfg.settings.maxRounds,
        complete: makeComplete(cfg), signal: job.ac.signal,
        onProgress: p => { if (!event.sender.isDestroyed()) event.sender.send('optimize:progress', p); }
      });
      return { ok: true, ...out };
    } finally { job.done(); }
  });
  handle('optimize:test', async (event, { input, optimized }) => {
    const cfg = activeConfig();
    const job = startJob(event);
    try {
      return { ok: true, ...(await pipeline.abTest({ input, optimized, complete: makeComplete(cfg), signal: job.ac.signal })) };
    } finally { job.done(); }
  });
  handle('optimize:cancel', event => { const j = jobs.get(event.sender.id); if (j) j.abort(); return { ok: true }; });

  handle('library:list', () => ({ ok: true, items: store.readLibrary() }));
  handle('library:save', (_e, item) => ({ ok: true, item: store.saveItem(item || {}) }));
  handle('library:delete', (_e, id) => ({ ok: true, deleted: store.deleteItem(String(id)) }));
  handle('library:import', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Import prompt library', filters: [{ name: 'JSON', extensions: ['json'] }], properties: ['openFile'] });
    if (r.canceled || !r.filePaths[0]) return { ok: true, canceled: true };
    const stat = fs.statSync(r.filePaths[0]);
    if (stat.size > 20 * 1024 * 1024) throw new Error('That file is larger than 20 MB.');
    return { ok: true, ...store.importLibrary(fs.readFileSync(r.filePaths[0], 'utf8')) };
  });
  handle('library:export', async () => {
    const r = await dialog.showSaveDialog(win, { title: 'Export prompt library', defaultPath: 'aim-studio-library.json', filters: [{ name: 'JSON', extensions: ['json'] }] });
    if (r.canceled || !r.filePath) return { ok: true, canceled: true };
    fs.writeFileSync(r.filePath, store.exportLibrary(), 'utf8');
    return { ok: true, path: r.filePath };
  });
  handle('clipboard:write', (_e, text) => { clipboard.writeText(String(text || '')); return { ok: true }; });
  handle('open:external', async (_e, url) => {
    if (typeof url !== 'string' || !/^https:\/\//.test(url)) return { ok: false, error: 'Blocked link.' };
    try { await shell.openExternal(url); return { ok: true }; } catch (e) {
      clipboard.writeText(url);
      log('openExternal failed: ' + (e && e.message));
      return { ok: false, copied: true, error: 'Could not open your browser. The link was copied to your clipboard: ' + url };
    }
  });

  // One real, tiny request: proves the key, the model name and the connection all work.
  handle('provider:test', async () => {
    const cfg = activeConfig();
    const t0 = Date.now();
    const r = await providers.complete({ provider: cfg.provider, model: cfg.model, baseUrl: cfg.baseUrl, apiKey: cfg.apiKey }, { system: '', user: 'Reply with the single word OK.', maxTokens: 64, timeoutMs: 120000 });
    return { ok: true, reply: String(r.text).trim().slice(0, 80), ms: Date.now() - t0 };
  });

  // Windows: download the official Ollama installer from the ollama/ollama GitHub release and start it.
  const OLLAMA_INSTALLER = 'https://github.com/ollama/ollama/releases/latest/download/OllamaSetup.exe';
  handle('ollama:install', async event => {
    if (process.platform !== 'win32') { await shell.openExternal('https://ollama.com/download'); return { ok: true, opened: 'browser' }; }
    const job = startJob(event);
    try {
      const file = path.join(app.getPath('temp'), 'OllamaSetup.exe');
      const res = await fetch(OLLAMA_INSTALLER, { signal: job.ac.signal });
      if (!res.ok) throw new Error('The download server returned HTTP ' + res.status + '.');
      const total = Number(res.headers.get('content-length')) || 0;
      const out = fs.createWriteStream(file);
      let done = 0, last = 0;
      const reader = res.body.getReader();
      try {
        for (;;) {
          const { done: end, value } = await reader.read();
          if (end) break;
          if (!out.write(value)) await new Promise(r => out.once('drain', r));
          done += value.length;
          if (Date.now() - last > 250 && !event.sender.isDestroyed()) { last = Date.now(); event.sender.send('ollama:progress', { status: 'Downloading the Ollama installer', completed: done, total, percent: total ? Math.round(done / total * 100) : null }); }
        }
      } finally { await new Promise(r => out.end(r)); }
      if (total && done !== total) throw new Error('The download was cut short. Try again.');
      if (done < 50 * 1024 * 1024) throw new Error('The downloaded file is too small to be the installer. Try again or use ollama.com/download.');
      const err = await shell.openPath(file);
      if (err) throw new Error('Windows would not start the installer: ' + err);
      return { ok: true, opened: 'installer', bytes: done };
    } finally { job.done(); }
  });
}

function createWindow() {
  win = new BrowserWindow({
    width: 1180, height: 820, minWidth: 860, minHeight: 600,
    backgroundColor: '#0f1220', title: 'AIM Studio', autoHideMenuBar: true, show: false,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true, spellcheck: true }
  });
  let shown = false;
  const showOnce = () => { if (!shown) { shown = true; win.show(); } };
  win.once('ready-to-show', showOnce);
  setTimeout(showOnce, 4000); // never leave an invisible window if ready-to-show does not fire
  win.webContents.on('did-fail-load', (_e, code, desc, url) => { log('did-fail-load ' + code + ' ' + desc + ' ' + url); showOnce(); fatal('the window could not load', new Error(desc + ' (' + code + ')')); });
  win.webContents.on('render-process-gone', (_e, d) => fatal('the window crashed', new Error('reason: ' + d.reason)));
  win.webContents.on('preload-error', (_e, p, err) => fatal('startup script failed', err));
  win.webContents.on('console-message', (e, level, message) => {
    const lv = e && e.level !== undefined ? e.level : level, msg = e && e.message !== undefined ? e.message : message;
    if (lv === 'error' || lv >= 3) log('renderer error: ' + msg);
  });
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https:\/\//.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', e => e.preventDefault());
  win.loadFile(path.join(__dirname, 'renderer', 'index.html')).catch(e => fatal('the window could not load', e));
  if (process.env.AIM_SELFTEST) win.webContents.once('did-finish-load', () => runSelfTest().catch(e => finishSelfTest({ ok: false, error: String(e && e.stack || e) })));
}

// ---- self-test (used by the Windows build pipeline): proves the real window loads and talks to the main process ----
function finishSelfTest(result) {
  try { fs.writeFileSync(process.env.AIM_SELFTEST, JSON.stringify(result, null, 2)); } catch { /* ignore */ }
  log('selftest ' + JSON.stringify(result));
  app.exit(result.ok ? 0 : 1);
}
async function runSelfTest() {
  await new Promise(r => setTimeout(r, 1500));
  const info = await win.webContents.executeJavaScript(`(async () => {
    const out = { bridge: typeof window.aim, nav: Boolean(document.querySelector('#nav')), heading: (document.querySelector('h1') || {}).textContent || '', nodeLeak: typeof require };
    try { const r = await window.aim.getSettings(); out.settingsOk = r.ok === true; out.settingsError = r.error || ''; out.provider = r.settings && r.settings.provider; out.secureStorage = r.secureStorage; } catch (e) { out.settingsOk = false; out.settingsError = String(e); }
    try { const r = await window.aim.ollamaStatus(); out.ollamaCall = r.ok === true; } catch (e) { out.ollamaCall = false; }
    return out;
  })()`);
  const ok = info.bridge === 'object' && info.nav && info.settingsOk && info.ollamaCall && info.nodeLeak === 'undefined' && /\S/.test(info.heading);
  finishSelfTest({ ok, platform: process.platform, electron: process.versions.electron, info });
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
  app.whenReady().then(() => {
    session.defaultSession.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
    store = createStore(app.getPath('userData'), cryptoAdapter);
    try { registerIpc(); createWindow(); } catch (e) { fatal('startup failed', e); }
    app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
  });
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
}
