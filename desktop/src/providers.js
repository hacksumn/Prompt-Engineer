'use strict';
// Provider layer. Runs only in the Electron main process, so API keys never reach the renderer.
// Endpoint shapes were checked against each vendor's published API reference:
//  - Anthropic: POST {base}/v1/messages with x-api-key and anthropic-version headers
//  - OpenAI: POST {base}/chat/completions, instruction role "developer", max_completion_tokens
//  - xAI: OpenAI-compatible at https://api.x.ai/v1 with a Bearer key
//  - Ollama: OpenAI-compatible at http://localhost:11434/v1, key ignored

const ANTHROPIC_VERSION = '2023-06-01';

const PROVIDERS = {
  ollama: { label: 'Ollama (free, runs on this PC)', baseUrl: 'http://localhost:11434/v1', needsKey: false, kind: 'compat', free: 'Runs on your computer. No account, no cost, nothing leaves your PC.' },
  groq: { label: 'Groq (free tier)', baseUrl: 'https://api.groq.com/openai/v1', needsKey: true, kind: 'compat', free: 'Free plan with a free key. Daily and per-minute limits apply.', keyUrl: 'https://console.groq.com/keys' },
  gemini: { label: 'Google Gemini (free tier)', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', needsKey: true, kind: 'compat', stripModelPrefix: 'models/', free: 'Free tier with a free key from Google AI Studio. Limits apply and can change.', keyUrl: 'https://aistudio.google.com/apikey' },
  openrouter: { label: 'OpenRouter (free models)', baseUrl: 'https://openrouter.ai/api/v1', needsKey: true, kind: 'compat', freeOnly: true, free: 'Models ending in :free cost $0. Limit: 20 requests a minute and 50 a day (1,000 a day after buying $10 of credit). One optimization uses 3 to 7 requests.', keyUrl: 'https://openrouter.ai/keys' },
  anthropic: { label: 'Anthropic (Claude, paid)', baseUrl: 'https://api.anthropic.com', needsKey: true, kind: 'anthropic' },
  openai: { label: 'OpenAI (paid)', baseUrl: 'https://api.openai.com/v1', needsKey: true, kind: 'openai' },
  xai: { label: 'xAI (Grok, paid)', baseUrl: 'https://api.x.ai/v1', needsKey: true, kind: 'compat' },
  custom: { label: 'Other OpenAI-compatible', baseUrl: '', needsKey: false, kind: 'compat' }
};

class ProviderError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'ProviderError';
    this.status = status || 0;
  }
}

function cleanBase(url) {
  return String(url || '').trim().replace(/\/+$/, '');
}

function assertBase(url) {
  let u;
  try { u = new URL(url); } catch { throw new ProviderError('The server address is not a valid URL.'); }
  const local = ['localhost', '127.0.0.1', '[::1]', '::1'].includes(u.hostname);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) {
    throw new ProviderError('Use an https:// address. Plain http:// is only allowed for this computer (localhost).');
  }
}

function errorMessage(body, status) {
  const m = body && body.error && (body.error.message || body.error.type);
  if (status === 429) return 'Rate limit reached' + (m ? ': ' + String(m).slice(0, 300) : '') + '. Free tiers allow only so many requests; wait a minute, lower the fix-it rounds in Settings, or switch provider.';
  if (m) return String(m).slice(0, 600);
  return 'The provider returned HTTP ' + status + '.';
}

async function readJson(res) {
  const raw = await res.text();
  try { return raw ? JSON.parse(raw) : {}; } catch { return { _raw: raw.slice(0, 400) }; }
}

function withTimeout(signal, ms) {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function describeFetchError(e) {
  if (e && (e.name === 'AbortError' || e.name === 'TimeoutError')) {
    return e.name === 'TimeoutError' ? 'The provider took too long to answer.' : 'Cancelled.';
  }
  return 'Could not reach the provider: ' + (e && e.message ? e.message : 'network error');
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

function retryDelayMs(res, attempt) {
  const h = res && res.headers && typeof res.headers.get === 'function' ? res.headers.get('retry-after') : null;
  const secs = h ? Number(h) : NaN;
  if (Number.isFinite(secs) && secs >= 0) return Math.min(secs, 30) * 1000;
  return Math.min(2000 * 2 ** attempt, 15000);
}

/** POST with up to 2 retries on 429 / 502 / 503 / 529, honouring Retry-After. Free tiers rate-limit often. */
async function post(url, headers, body, { signal, fetchImpl, timeoutMs, sleepImpl = sleep, retries = 2 }) {
  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      res = await fetchImpl(url, { method: 'POST', headers, body: JSON.stringify(body), signal: withTimeout(signal, timeoutMs) });
    } catch (e) {
      const err = new ProviderError(describeFetchError(e));
      err.cancelled = e && e.name === 'AbortError';
      throw err;
    }
    if ([429, 502, 503, 529].includes(res.status) && attempt < retries) {
      await sleepImpl(retryDelayMs(res, attempt));
      continue;
    }
    const json = await readJson(res);
    return { res, json };
  }
}

function usageOf(kind, json) {
  const u = (json && json.usage) || {};
  if (kind === 'anthropic') return { input: u.input_tokens || 0, output: u.output_tokens || 0 };
  return { input: u.prompt_tokens || 0, output: u.completion_tokens || 0 };
}

/**
 * Send one system+user request and return { text, usage, truncated }.
 * cfg: { provider, baseUrl, apiKey, model }
 */
async function complete(cfg, { system, user, maxTokens = 4000, signal, fetchImpl = fetch, timeoutMs = 180000, sleepImpl }) {
  const spec = PROVIDERS[cfg.provider];
  if (!spec) throw new ProviderError('Unknown provider.');
  if (!cfg.model) throw new ProviderError('Choose a model in Settings first.');
  if (spec.needsKey && !cfg.apiKey) throw new ProviderError('Add your ' + spec.label + ' API key in Settings first.');
  const base = cleanBase(cfg.baseUrl || spec.baseUrl);
  if (!base) throw new ProviderError('Enter the server address in Settings first.');
  assertBase(base);
  const opts = { signal, fetchImpl, timeoutMs, sleepImpl };

  if (spec.kind === 'anthropic') {
    const { res, json } = await post(base + '/v1/messages', {
      'content-type': 'application/json',
      'x-api-key': cfg.apiKey,
      'anthropic-version': ANTHROPIC_VERSION
    }, { model: cfg.model, max_tokens: maxTokens, system, messages: [{ role: 'user', content: user }] }, opts);
    if (!res.ok) throw new ProviderError(errorMessage(json, res.status), res.status);
    const blocks = Array.isArray(json.content) ? json.content : [];
    const text = blocks.filter(b => b && b.type === 'text').map(b => b.text).join('');
    if (!text.trim()) throw new ProviderError('The model returned no text.');
    return { text, usage: usageOf('anthropic', json), truncated: json.stop_reason === 'max_tokens' };
  }

  const headers = { 'content-type': 'application/json' };
  if (cfg.apiKey) headers.authorization = 'Bearer ' + cfg.apiKey;
  const limitKey = cfg.provider === 'openai' ? 'max_completion_tokens' : 'max_tokens';
  const build = role => ({
    model: cfg.model,
    messages: [{ role, content: system }, { role: 'user', content: user }],
    [limitKey]: maxTokens
  });
  let role = cfg.provider === 'openai' ? 'developer' : 'system';
  let { res, json } = await post(base + '/chat/completions', headers, build(role), opts);
  if (!res.ok && role === 'developer' && res.status === 400 && /developer/i.test(errorMessage(json, res.status))) {
    role = 'system';
    ({ res, json } = await post(base + '/chat/completions', headers, build(role), opts));
  }
  if (!res.ok) throw new ProviderError(errorMessage(json, res.status), res.status);
  const choice = Array.isArray(json.choices) ? json.choices[0] : null;
  const content = choice && choice.message ? choice.message.content : '';
  const text = Array.isArray(content) ? content.map(p => (p && p.text) || '').join('') : String(content || '');
  if (!text.trim()) throw new ProviderError('The model returned no text.');
  return { text, usage: usageOf('compat', json), truncated: Boolean(choice && choice.finish_reason === 'length') };
}

async function getJson(url, headers, { signal, fetchImpl }) {
  let res;
  try {
    res = await fetchImpl(url, { method: 'GET', headers, signal: withTimeout(signal, 20000) });
  } catch (e) {
    throw new ProviderError(describeFetchError(e));
  }
  return { res, json: await readJson(res) };
}

/** List model ids the account can use. Returns a sorted array of strings. */
async function listModels(cfg, { signal, fetchImpl = fetch } = {}) {
  const spec = PROVIDERS[cfg.provider];
  if (!spec) throw new ProviderError('Unknown provider.');
  if (spec.needsKey && !cfg.apiKey) throw new ProviderError('Add your ' + spec.label + ' API key first.');
  const base = cleanBase(cfg.baseUrl || spec.baseUrl);
  if (!base) throw new ProviderError('Enter the server address first.');
  assertBase(base);
  const opts = { signal, fetchImpl };
  let out;
  if (spec.kind === 'anthropic') {
    const headers = { 'x-api-key': cfg.apiKey, 'anthropic-version': ANTHROPIC_VERSION };
    out = await getJson(base + '/v1/models?limit=1000', headers, opts);
    if (!out.res.ok && out.res.status === 400) out = await getJson(base + '/v1/models', headers, opts);
  } else {
    const headers = cfg.apiKey ? { authorization: 'Bearer ' + cfg.apiKey } : {};
    out = await getJson(base + '/models', headers, opts);
  }
  if (!out.res.ok) throw new ProviderError(errorMessage(out.json, out.res.status), out.res.status);
  const list = Array.isArray(out.json.data) ? out.json.data : Array.isArray(out.json.models) ? out.json.models : [];
  let ids = list.map(m => (typeof m === 'string' ? m : m && (m.id || m.name))).filter(Boolean).map(String);
  if (spec.stripModelPrefix) ids = ids.map(id => (id.startsWith(spec.stripModelPrefix) ? id.slice(spec.stripModelPrefix.length) : id));
  if (spec.freeOnly) { const free = ids.filter(id => id.endsWith(':free') || id === 'openrouter/free'); if (free.length) ids = free; }
  return [...new Set(ids)].sort((a, b) => a.localeCompare(b));
}

module.exports = { PROVIDERS, ProviderError, complete, listModels, ANTHROPIC_VERSION, cleanBase, assertBase };
