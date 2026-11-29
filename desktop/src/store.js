'use strict';
// Local persistence: settings, encrypted API keys, and the prompt library. Plain files in the app's data folder.
// `crypto` is injected (Electron safeStorage in the app, a fake in tests) so this module never touches Electron itself.
const fs = require('fs');
const path = require('path');

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

const DEFAULTS = {
  provider: 'ollama',
  models: { ollama: '', groq: '', gemini: '', openrouter: '', anthropic: '', openai: '', xai: '', custom: '' },
  baseUrls: { custom: '', ollama: 'http://localhost:11434/v1' },
  target: 'claude',
  mode: 'full',
  maxRounds: 2
};

function createStore(dir, crypto) {
  const settingsFile = path.join(dir, 'settings.json');
  const keysFile = path.join(dir, 'keys.json');
  const libFile = path.join(dir, 'library.json');

  function getSettings() {
    const s = readJson(settingsFile, {});
    return { ...DEFAULTS, ...s, models: { ...DEFAULTS.models, ...(s.models || {}) }, baseUrls: { ...DEFAULTS.baseUrls, ...(s.baseUrls || {}) } };
  }
  function saveSettings(patch) {
    const cur = getSettings();
    const next = { ...cur, ...patch, models: { ...cur.models, ...(patch.models || {}) }, baseUrls: { ...cur.baseUrls, ...(patch.baseUrls || {}) } };
    if (!['full', 'minimal'].includes(next.mode)) next.mode = 'full';
    next.maxRounds = Math.min(4, Math.max(0, Number.isFinite(+next.maxRounds) ? Math.round(+next.maxRounds) : 2));
    writeJsonAtomic(settingsFile, next);
    return next;
  }

  function keysAvailable() { return Boolean(crypto && crypto.isAvailable()); }
  function setKey(provider, key) {
    const all = readJson(keysFile, {});
    if (!key) delete all[provider];
    else {
      if (!keysAvailable()) throw new Error('Secure storage is not available on this computer, so the key was not saved.');
      all[provider] = crypto.encrypt(String(key).trim());
    }
    writeJsonAtomic(keysFile, all);
  }
  function getKey(provider) {
    const all = readJson(keysFile, {});
    if (!all[provider] || !keysAvailable()) return '';
    try { return crypto.decrypt(all[provider]); } catch { return ''; }
  }
  function hasKey(provider) { return Boolean(readJson(keysFile, {})[provider]); }

  function readLibrary() {
    const v = readJson(libFile, []);
    return Array.isArray(v) ? v : [];
  }
  function newId() { return 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }

  function saveItem(item) {
    const lib = readLibrary();
    const now = new Date().toISOString();
    const idx = item.id ? lib.findIndex(x => x.id === item.id) : -1;
    const rec = {
      id: idx >= 0 ? lib[idx].id : newId(),
      title: String(item.title || '').trim().slice(0, 120) || 'Untitled prompt',
      input: String(item.input || ''),
      prompt: String(item.prompt || ''),
      target: String(item.target || 'generic'),
      notes: String(item.notes || ''),
      created: idx >= 0 ? lib[idx].created : now,
      updated: now
    };
    if (idx >= 0) lib[idx] = rec; else lib.unshift(rec);
    writeJsonAtomic(libFile, lib);
    return rec;
  }
  function deleteItem(id) {
    const lib = readLibrary();
    const next = lib.filter(x => x.id !== id);
    writeJsonAtomic(libFile, next);
    return next.length !== lib.length;
  }

  /** Accepts the web app's export {version:1, prompts:[{id,title,data:{mission,...},prompt,variant,created,updated}]} or a bare array. */
  function importLibrary(raw) {
    let data = raw;
    if (typeof raw === 'string') { try { data = JSON.parse(raw); } catch { throw new Error('That file is not valid JSON.'); } }
    const list = Array.isArray(data) ? data : data && Array.isArray(data.prompts) ? data.prompts : null;
    if (!list) throw new Error('This does not look like a prompt library export.');
    const lib = readLibrary();
    const known = new Set(lib.map(x => x.prompt + '\u0000' + x.title));
    let added = 0;
    for (const r of list) {
      if (!r || typeof r !== 'object' || !String(r.prompt || '').trim()) continue;
      const title = String(r.title || '').trim().slice(0, 120) || 'Imported prompt';
      const prompt = String(r.prompt);
      if (known.has(prompt + '\u0000' + title)) continue;
      const input = r.input != null ? String(r.input) : r.data && (r.data.mission || r.data.input) ? String(r.data.mission || r.data.input) : '';
      lib.push({
        id: newId(), title, input, prompt,
        target: String(r.target || r.variant || 'generic'),
        notes: 'Imported from the web app',
        created: r.created || new Date().toISOString(),
        updated: r.updated || r.created || new Date().toISOString()
      });
      known.add(prompt + '\u0000' + title);
      added++;
    }
    writeJsonAtomic(libFile, lib);
    return { added, skipped: list.length - added };
  }
  function exportLibrary() { return JSON.stringify({ version: 1, prompts: readLibrary() }, null, 2); }

  return { getSettings, saveSettings, setKey, getKey, hasKey, keysAvailable, readLibrary, saveItem, deleteItem, importLibrary, exportLibrary };
}

module.exports = { createStore, DEFAULTS };
