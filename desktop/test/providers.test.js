'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { complete, listModels, assertBase, ProviderError } = require('../src/providers');

function fakeFetch(responses, calls = []) {
  let i = 0;
  const fn = async (url, init) => {
    calls.push({ url, init, body: init && init.body ? JSON.parse(init.body) : null });
    const r = responses[Math.min(i++, responses.length - 1)];
    return { ok: r.status >= 200 && r.status < 300, status: r.status, text: async () => JSON.stringify(r.json) };
  };
  fn.calls = calls;
  return fn;
}

test('anthropic: correct endpoint, headers, body and parsing', async () => {
  const f = fakeFetch([{ status: 200, json: { content: [{ type: 'text', text: 'hi ' }, { type: 'text', text: 'there' }], stop_reason: 'end_turn', usage: { input_tokens: 5, output_tokens: 2 } } }]);
  const r = await complete({ provider: 'anthropic', apiKey: 'sk-ant-x', model: 'm1' }, { system: 'S', user: 'U', maxTokens: 123, fetchImpl: f });
  const c = f.calls[0];
  assert.equal(c.url, 'https://api.anthropic.com/v1/messages');
  assert.equal(c.init.headers['x-api-key'], 'sk-ant-x');
  assert.equal(c.init.headers['anthropic-version'], '2023-06-01');
  assert.deepEqual(c.body, { model: 'm1', max_tokens: 123, system: 'S', messages: [{ role: 'user', content: 'U' }] });
  assert.equal(r.text, 'hi there');
  assert.deepEqual(r.usage, { input: 5, output: 2 });
  assert.equal(r.truncated, false);
});

test('anthropic: max_tokens stop reason is reported as truncated', async () => {
  const f = fakeFetch([{ status: 200, json: { content: [{ type: 'text', text: 'cut' }], stop_reason: 'max_tokens' } }]);
  const r = await complete({ provider: 'anthropic', apiKey: 'k', model: 'm' }, { system: 's', user: 'u', fetchImpl: f });
  assert.equal(r.truncated, true);
});

test('openai: developer role and max_completion_tokens, bearer auth', async () => {
  const f = fakeFetch([{ status: 200, json: { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 1 } } }]);
  const r = await complete({ provider: 'openai', apiKey: 'sk-o', model: 'gpt-x' }, { system: 'S', user: 'U', maxTokens: 50, fetchImpl: f });
  const c = f.calls[0];
  assert.equal(c.url, 'https://api.openai.com/v1/chat/completions');
  assert.equal(c.init.headers.authorization, 'Bearer sk-o');
  assert.equal(c.body.messages[0].role, 'developer');
  assert.equal(c.body.max_completion_tokens, 50);
  assert.equal('max_tokens' in c.body, false);
  assert.equal(r.text, 'ok');
  assert.deepEqual(r.usage, { input: 3, output: 1 });
});

test('openai: retries with system role when developer is rejected', async () => {
  const f = fakeFetch([
    { status: 400, json: { error: { message: "Unsupported value: 'developer' is not supported with this model." } } },
    { status: 200, json: { choices: [{ message: { content: 'fine' }, finish_reason: 'stop' }] } }
  ]);
  const r = await complete({ provider: 'openai', apiKey: 'k', model: 'm' }, { system: 'S', user: 'U', fetchImpl: f });
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[1].body.messages[0].role, 'system');
  assert.equal(r.text, 'fine');
});

test('xai and ollama use system role and max_tokens; ollama needs no key', async () => {
  const f = fakeFetch([{ status: 200, json: { choices: [{ message: { content: 'a' }, finish_reason: 'length' }] } }]);
  const r = await complete({ provider: 'ollama', model: 'llama3' }, { system: 'S', user: 'U', maxTokens: 9, fetchImpl: f });
  const c = f.calls[0];
  assert.equal(c.url, 'http://localhost:11434/v1/chat/completions');
  assert.equal(c.init.headers.authorization, undefined);
  assert.equal(c.body.messages[0].role, 'system');
  assert.equal(c.body.max_tokens, 9);
  assert.equal(r.truncated, true);
  const f2 = fakeFetch([{ status: 200, json: { choices: [{ message: { content: 'b' } }] } }]);
  await complete({ provider: 'xai', apiKey: 'xk', model: 'grok' }, { system: 'S', user: 'U', fetchImpl: f2 });
  assert.equal(f2.calls[0].url, 'https://api.x.ai/v1/chat/completions');
});

test('errors: missing key, missing model, http error message, bad url', async () => {
  const f = fakeFetch([{ status: 401, json: { error: { message: 'invalid x-api-key' } } }]);
  await assert.rejects(complete({ provider: 'anthropic', model: 'm' }, { system: '', user: 'u', fetchImpl: f }), /API key/);
  await assert.rejects(complete({ provider: 'anthropic', apiKey: 'k' }, { system: '', user: 'u', fetchImpl: f }), /model/);
  await assert.rejects(complete({ provider: 'anthropic', apiKey: 'k', model: 'm' }, { system: '', user: 'u', fetchImpl: f }), err => err instanceof ProviderError && err.status === 401 && /invalid x-api-key/.test(err.message));
  await assert.rejects(complete({ provider: 'custom', baseUrl: 'http://example.com/v1', model: 'm' }, { system: '', user: 'u', fetchImpl: f }), /https/);
});

test('assertBase allows http only for localhost', () => {
  assert.doesNotThrow(() => assertBase('http://localhost:1234/v1'));
  assert.doesNotThrow(() => assertBase('http://127.0.0.1:11434/v1'));
  assert.doesNotThrow(() => assertBase('https://example.com/v1'));
  assert.throws(() => assertBase('http://example.com'), /https/);
  assert.throws(() => assertBase('not a url'), /valid URL/);
});

test('network failure becomes a readable error', async () => {
  const f = async () => { throw new Error('ECONNREFUSED'); };
  await assert.rejects(complete({ provider: 'ollama', model: 'm' }, { system: '', user: 'u', fetchImpl: f }), /Could not reach the provider: ECONNREFUSED/);
});

test('listModels: anthropic and compat shapes, sorted and de-duplicated', async () => {
  const f = fakeFetch([{ status: 200, json: { data: [{ id: 'b' }, { id: 'a' }, { id: 'b' }] } }]);
  assert.deepEqual(await listModels({ provider: 'anthropic', apiKey: 'k' }, { fetchImpl: f }), ['a', 'b']);
  assert.match(f.calls[0].url, /^https:\/\/api\.anthropic\.com\/v1\/models/);
  assert.equal(f.calls[0].init.headers['x-api-key'], 'k');
  const f2 = fakeFetch([{ status: 200, json: { data: [{ id: 'llama3' }] } }]);
  assert.deepEqual(await listModels({ provider: 'ollama' }, { fetchImpl: f2 }), ['llama3']);
  assert.equal(f2.calls[0].url, 'http://localhost:11434/v1/models');
});
