'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { complete, listModels, PROVIDERS } = require('../src/providers');
const ollama = require('../src/ollama');

const ok = text => ({ ok: true, status: 200, headers: new Headers(), text: async () => JSON.stringify({ choices: [{ message: { content: text }, finish_reason: 'stop' }] }) });
const err = (status, headers = {}, body = { error: { message: 'slow down' } }) => ({ ok: false, status, headers: new Headers(headers), text: async () => JSON.stringify(body) });

test('free providers point at the documented OpenAI-compatible bases', () => {
  assert.equal(PROVIDERS.groq.baseUrl, 'https://api.groq.com/openai/v1');
  assert.equal(PROVIDERS.openrouter.baseUrl, 'https://openrouter.ai/api/v1');
  assert.equal(PROVIDERS.gemini.baseUrl, 'https://generativelanguage.googleapis.com/v1beta/openai');
  for (const k of ['groq', 'gemini', 'openrouter', 'ollama']) assert.ok(PROVIDERS[k].free, k + ' is marked free');
});

test('groq/gemini/openrouter requests: bearer auth, system role, max_tokens, right URL', async () => {
  for (const [p, url] of [['groq', 'https://api.groq.com/openai/v1/chat/completions'], ['gemini', 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions'], ['openrouter', 'https://openrouter.ai/api/v1/chat/completions']]) {
    const calls = [];
    const f = async (u, init) => { calls.push({ u, init, body: JSON.parse(init.body) }); return ok('hi'); };
    const r = await complete({ provider: p, apiKey: 'K', model: 'm' }, { system: 'S', user: 'U', maxTokens: 77, fetchImpl: f });
    assert.equal(calls[0].u, url);
    assert.equal(calls[0].init.headers.authorization, 'Bearer K');
    assert.equal(calls[0].body.messages[0].role, 'system');
    assert.equal(calls[0].body.max_tokens, 77);
    assert.equal(r.text, 'hi');
  }
});

test('retries 429 then succeeds, honouring Retry-After', async () => {
  const waits = [];
  let n = 0;
  const f = async () => (++n < 3 ? err(429, { 'retry-after': '2' }) : ok('done'));
  const r = await complete({ provider: 'groq', apiKey: 'K', model: 'm' }, { system: '', user: 'u', fetchImpl: f, sleepImpl: async ms => waits.push(ms) });
  assert.equal(r.text, 'done');
  assert.equal(n, 3);
  assert.deepEqual(waits, [2000, 2000]);
});

test('gives up after 2 retries with a plain-English rate-limit message', async () => {
  let n = 0;
  const f = async () => { n++; return err(429); };
  await assert.rejects(complete({ provider: 'openrouter', apiKey: 'K', model: 'm' }, { system: '', user: 'u', fetchImpl: f, sleepImpl: async () => {} }), e => /Rate limit reached/.test(e.message) && e.status === 429);
  assert.equal(n, 3);
});

test('does not retry real errors like 401', async () => {
  let n = 0;
  const f = async () => { n++; return err(401, {}, { error: { message: 'bad key' } }); };
  await assert.rejects(complete({ provider: 'groq', apiKey: 'K', model: 'm' }, { system: '', user: 'u', fetchImpl: f, sleepImpl: async () => {} }), /bad key/);
  assert.equal(n, 1);
});

test('gemini model list strips the models/ prefix; openrouter list keeps only free models', async () => {
  const mk = data => async () => ({ ok: true, status: 200, headers: new Headers(), text: async () => JSON.stringify({ data }) });
  assert.deepEqual(await listModels({ provider: 'gemini', apiKey: 'K' }, { fetchImpl: mk([{ id: 'models/gemini-b' }, { id: 'models/gemini-a' }]) }), ['gemini-a', 'gemini-b']);
  assert.deepEqual(await listModels({ provider: 'openrouter', apiKey: 'K' }, { fetchImpl: mk([{ id: 'x/paid' }, { id: 'y/cheap:free' }, { id: 'openrouter/free' }]) }), ['openrouter/free', 'y/cheap:free']);
  assert.deepEqual(await listModels({ provider: 'openrouter', apiKey: 'K' }, { fetchImpl: mk([{ id: 'x/paid' }]) }), ['x/paid']);
});

function streamOf(lines) {
  const enc = new TextEncoder();
  let i = 0;
  return { getReader: () => ({ read: async () => (i < lines.length ? { done: false, value: enc.encode(lines[i++]) } : { done: true }) }) };
}

test('ollama status: running with models, and not running', async () => {
  const f = async url => {
    if (url.endsWith('/api/version')) return { ok: true, status: 200, text: async () => '{"version":"0.12.6"}' };
    return { ok: true, status: 200, text: async () => '{"models":[{"name":"llama3.2:3b"}]}' };
  };
  assert.deepEqual(await ollama.status('http://localhost:11434/v1', { fetchImpl: f }), { running: true, version: '0.12.6', models: ['llama3.2:3b'] });
  const down = async () => { throw new Error('ECONNREFUSED'); };
  assert.deepEqual(await ollama.status('http://localhost:11434/v1', { fetchImpl: down }), { running: false, version: '', models: [] });
  assert.equal(ollama.rootOf('http://localhost:11434/v1/'), 'http://localhost:11434');
});

test('ollama pull: parses NDJSON split across chunks and reports percent', async () => {
  const seen = [];
  let sent;
  const f = async (url, init) => {
    sent = { url, body: JSON.parse(init.body) };
    return { ok: true, status: 200, body: streamOf(['{"status":"pulling manifest"}\n{"status":"downloading","total":200,"comp', 'leted":50}\n{"status":"downloading","total":200,"completed":200}\n', '{"status":"success"}']) };
  };
  await ollama.pull('http://localhost:11434/v1', 'llama3.2:3b', { fetchImpl: f, onProgress: p => seen.push(p) });
  assert.equal(sent.url, 'http://localhost:11434/api/pull');
  assert.deepEqual(sent.body, { model: 'llama3.2:3b', stream: true });
  assert.deepEqual(seen.map(p => p.percent), [null, 25, 100, null]);
  assert.equal(seen[seen.length - 1].status, 'success');
});

test('ollama pull: error line, missing success, bad name, unreachable', async () => {
  const mk = lines => async () => ({ ok: true, status: 200, body: streamOf(lines) });
  await assert.rejects(ollama.pull('http://localhost:11434/v1', 'nope', { fetchImpl: mk(['{"error":"pull model manifest: file does not exist"}\n']) }), /file does not exist/);
  await assert.rejects(ollama.pull('http://localhost:11434/v1', 'm', { fetchImpl: mk(['{"status":"downloading","total":10,"completed":5}\n']) }), /did not finish/);
  await assert.rejects(ollama.pull('http://localhost:11434/v1', 'bad name; rm', { fetchImpl: mk([]) }), /valid model name/);
  await assert.rejects(ollama.pull('http://localhost:11434/v1', 'm', { fetchImpl: async () => { throw new Error('x'); } }), /Could not reach Ollama/);
});

test('ollama refuses non-local http addresses', async () => {
  await assert.rejects(ollama.pull('http://example.com/v1', 'm', { fetchImpl: async () => { throw new Error('should not be called'); } }), /https/);
});
