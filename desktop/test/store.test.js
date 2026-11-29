'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createStore } = require('../src/store');

const fakeCrypto = { isAvailable: () => true, encrypt: s => 'enc:' + Buffer.from(s).toString('base64'), decrypt: s => Buffer.from(s.slice(4), 'base64').toString() };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'aim-store-'));

test('settings: defaults, merge and clamping', () => {
  const s = createStore(tmp(), fakeCrypto);
  assert.equal(s.getSettings().provider, 'anthropic');
  const n = s.saveSettings({ provider: 'openai', models: { openai: 'gpt-x' }, maxRounds: 99, mode: 'weird' });
  assert.equal(n.models.openai, 'gpt-x');
  assert.equal(n.models.anthropic, '');
  assert.equal(n.maxRounds, 4);
  assert.equal(n.mode, 'full');
  assert.equal(s.getSettings().provider, 'openai');
});

test('keys: stored encrypted, never in plain text on disk, removable', () => {
  const dir = tmp();
  const s = createStore(dir, fakeCrypto);
  s.setKey('anthropic', 'sk-ant-SECRET');
  assert.equal(s.getKey('anthropic'), 'sk-ant-SECRET');
  assert.equal(s.hasKey('anthropic'), true);
  assert.ok(!fs.readFileSync(path.join(dir, 'keys.json'), 'utf8').includes('SECRET'));
  s.setKey('anthropic', '');
  assert.equal(s.hasKey('anthropic'), false);
  assert.equal(s.getKey('anthropic'), '');
});

test('keys: refuses to save when secure storage is unavailable', () => {
  const s = createStore(tmp(), { isAvailable: () => false });
  assert.throws(() => s.setKey('openai', 'k'), /Secure storage/);
});

test('library: save, update in place, delete, newest first', () => {
  const s = createStore(tmp(), fakeCrypto);
  const a = s.saveItem({ title: 'A', input: 'i', prompt: 'p', target: 'claude' });
  const b = s.saveItem({ title: 'B', prompt: 'p2' });
  assert.equal(s.readLibrary()[0].id, b.id);
  const a2 = s.saveItem({ id: a.id, title: 'A2', prompt: 'pp' });
  assert.equal(a2.id, a.id);
  assert.equal(a2.created, a.created);
  assert.equal(s.readLibrary().length, 2);
  assert.equal(s.deleteItem(a.id), true);
  assert.equal(s.deleteItem('nope'), false);
  assert.equal(s.readLibrary().length, 1);
});

test('library: imports the web app export format and skips duplicates and empties', () => {
  const s = createStore(tmp(), fakeCrypto);
  const webExport = JSON.stringify({ version: 1, prompts: [
    { id: 'x1', title: 'Truck', data: { mission: 'Fix my truck', role: 'mechanic' }, prompt: 'PROMPT ONE', variant: 'claude', created: '2026-11-01T00:00:00Z', updated: '2026-11-01T00:00:00Z' },
    { id: 'x2', title: 'Empty', prompt: '   ' },
    { id: 'x3', title: 'Other', prompt: 'PROMPT TWO' }
  ] });
  assert.deepEqual(s.importLibrary(webExport), { added: 2, skipped: 1 });
  assert.deepEqual(s.importLibrary(webExport), { added: 0, skipped: 3 });
  const lib = s.readLibrary();
  assert.equal(lib.find(x => x.title === 'Truck').input, 'Fix my truck');
  assert.equal(lib.find(x => x.title === 'Truck').target, 'claude');
  assert.throws(() => s.importLibrary('{bad'), /not valid JSON/);
  assert.throws(() => s.importLibrary({ nope: 1 }), /prompt library/);
});

test('library: export round-trips through import', () => {
  const a = createStore(tmp(), fakeCrypto);
  a.saveItem({ title: 'T', input: 'in', prompt: 'out', target: 'grok' });
  const b = createStore(tmp(), fakeCrypto);
  assert.deepEqual(b.importLibrary(a.exportLibrary()), { added: 1, skipped: 0 });
  assert.equal(b.readLibrary()[0].input, 'in');
});

test('corrupt files fall back to defaults instead of crashing', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'settings.json'), '{{{');
  fs.writeFileSync(path.join(dir, 'library.json'), '{"not":"array"}');
  const s = createStore(dir, fakeCrypto);
  assert.equal(s.getSettings().provider, 'anthropic');
  assert.deepEqual(s.readLibrary(), []);
});
