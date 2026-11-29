'use strict';
// Talks to a local Ollama server: detect it, list installed models, download a model with progress.
// Endpoints (docs.ollama.com): GET /api/version, GET /api/tags, POST /api/pull (streams NDJSON; fields status, total, completed).
const { assertBase, cleanBase } = require('./providers');

// Names are Ollama library tags; if one is not available the pull returns an error that is shown to the user.
const SUGGESTED = [
  { model: 'llama3.2:3b', note: 'Smallest. Runs on almost any PC (about 2 GB). Weakest rewrites.' },
  { model: 'qwen2.5:7b', note: 'Good balance. Needs about 8 GB of RAM (about 5 GB download).' },
  { model: 'llama3.1:8b', note: 'Good balance. Needs about 8 GB of RAM (about 5 GB download).' }
];

/** Ollama's OpenAI-compatible base ends in /v1; its own API lives one level up. */
function rootOf(baseUrl) {
  return cleanBase(baseUrl || 'http://localhost:11434/v1').replace(/\/v1$/, '');
}

async function getJson(url, fetchImpl, signal) {
  const res = await fetchImpl(url, { method: 'GET', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(4000)]) : AbortSignal.timeout(4000) });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return JSON.parse(await res.text());
}

async function status(baseUrl, { fetchImpl = fetch, signal } = {}) {
  const root = rootOf(baseUrl);
  assertBase(root);
  try {
    const v = await getJson(root + '/api/version', fetchImpl, signal);
    let models = [];
    try { models = ((await getJson(root + '/api/tags', fetchImpl, signal)).models || []).map(m => m.name || m.model).filter(Boolean); } catch { /* version worked, tags optional */ }
    return { running: true, version: String(v.version || ''), models };
  } catch {
    return { running: false, version: '', models: [] };
  }
}

/** Pull a model. onProgress({status, percent|null, completed, total}). Resolves when Ollama reports success. */
async function pull(baseUrl, model, { onProgress = () => {}, fetchImpl = fetch, signal } = {}) {
  const name = String(model || '').trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,100}$/.test(name)) throw new Error('That is not a valid model name.');
  const root = rootOf(baseUrl);
  assertBase(root);
  let res;
  try {
    res = await fetchImpl(root + '/api/pull', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: name, stream: true }), signal });
  } catch (e) {
    if (e && e.name === 'AbortError') { const err = new Error('Cancelled.'); err.cancelled = true; throw err; }
    throw new Error('Could not reach Ollama. Is it installed and running?');
  }
  if (!res.ok) {
    let msg = 'Ollama returned HTTP ' + res.status + '.';
    try { const j = JSON.parse(await res.text()); if (j.error) msg = String(j.error); } catch { /* keep default */ }
    throw new Error(msg);
  }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let ok = false;
  const handle = line => {
    if (!line.trim()) return;
    let j;
    try { j = JSON.parse(line); } catch { return; }
    if (j.error) throw new Error(String(j.error));
    if (j.status === 'success') ok = true;
    const total = Number(j.total) || 0, completed = Number(j.completed) || 0;
    onProgress({ status: String(j.status || ''), completed, total, percent: total ? Math.min(100, Math.round(completed / total * 100)) : null });
  };
  for (;;) {
    let chunk;
    try { chunk = await reader.read(); } catch (e) {
      if (e && e.name === 'AbortError') { const err = new Error('Cancelled.'); err.cancelled = true; throw err; }
      throw new Error('The download was interrupted. Press Download again to resume; finished parts are kept.');
    }
    if (chunk.done) break;
    buf += dec.decode(chunk.value, { stream: true });
    const lines = buf.split('\n');
    buf = lines.pop();
    lines.forEach(handle);
  }
  handle(buf);
  if (!ok) throw new Error('The download did not finish. Press Download again to resume; finished parts are kept.');
  return { ok: true };
}

module.exports = { status, pull, rootOf, SUGGESTED };
