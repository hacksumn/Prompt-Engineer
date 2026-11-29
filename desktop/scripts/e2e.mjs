// End-to-end check of the real Electron app against a local fake model server (no internet, no API key).
// Run: xvfb-run -a node scripts/e2e.mjs   (needs playwright: set PLAYWRIGHT_PATH or NODE_PATH-less absolute import below)
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url));
const { _electron } = await import(process.env.PLAYWRIGHT_PATH || '/opt/npm-tools/node_modules/playwright/index.mjs');

const GOOD = '<context>\nMy 2019 F-150 has a P0171 code and runs rough at idle. I replaced the MAF sensor for $240 and nothing changed.\n</context>\n<task>\nHelp me find the cause. Rank likely causes and state assumptions.\n</task>';
const seen = [];
const pulled = ['fake-1'];
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', c => body += c);
  req.on('end', () => {
    const j = body ? JSON.parse(body) : {};
    const sys = (j.messages && j.messages[0] && j.messages[0].content) || '';
    const user = (j.messages && j.messages[1] && j.messages[1].content) || '';
    let text;
    if (req.url === '/api/version') { res.setHeader('content-type', 'application/json'); return res.end('{"version":"0.12.6"}'); }
    if (req.url === '/api/tags') { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ models: pulled.map(name => ({ name })) })); }
    if (req.url === '/api/pull') {
      res.setHeader('content-type', 'application/x-ndjson');
      res.write('{"status":"pulling manifest"}\n{"status":"downloading","total":100,"completed":40}\n');
      return setTimeout(() => { pulled.push(j.model); res.end('{"status":"downloading","total":100,"completed":100}\n{"status":"success"}\n'); }, 300);
    }
    if (req.url.endsWith('/models')) { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ data: [{ id: 'fake-1' }] })); }
    if (sys.includes('decide what a strong model would need')) { seen.push('diagnose'); text = JSON.stringify({ goal: 'g', stated_facts: ['P0171'], questions: [{ q: 'Is the engine the 5.0L V8 or the 3.5L EcoBoost?', why: 'Different known causes' }] }); }
    else if (sys.includes('rewrite a rough request')) { seen.push('draft:' + (user.includes('EcoBoost') ? 'with-answer' : 'no-answer')); text = user.includes('EcoBoost') ? GOOD + '\nEngine: 3.5L EcoBoost.' : GOOD; }
    else if (sys.includes('revising a draft')) { seen.push('refine'); text = GOOD; }
    else if (sys.includes('strict reviewer')) { seen.push('critique'); text = JSON.stringify({ scores: { fidelity: 5, specificity: 4, structure: 5, output_spec: 4, restraint: 4, concision: 5 }, problems: [], dropped_facts: [], invented_facts: [], verdict: 'ship' }); }
    else if (sys.includes('compare two answers')) { seen.push('judge'); text = JSON.stringify({ winner: 'A', reason: 'More specific.' }); }
    else { seen.push('run'); text = 'An answer.'; }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message: { content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
  });
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const port = server.address().port;

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-e2e-'));
fs.writeFileSync(path.join(data, 'settings.json'), JSON.stringify({ provider: 'ollama', models: { ollama: 'fake-1' }, baseUrls: { ollama: `http://127.0.0.1:${port}/v1` }, target: 'claude' }));

const exe = process.env.AIM_EXE || path.join(here, '..', 'node_modules', 'electron', 'dist', 'electron');
const app = await _electron.launch({ executablePath: exe, args: [...(process.env.AIM_EXE ? [] : [path.join(here, '..')]), '--no-sandbox', '--disable-gpu'], env: { ...process.env, AIM_USER_DATA: data } });
const page = await app.firstWindow();
const errors = [];
page.on('pageerror', e => errors.push(String(e)));
page.on('console', m => { if (m.type() === 'error' && !/example\.com/.test(m.text())) errors.push(m.text()); });
const results = [];
const check = (name, ok, extra = '') => { results.push({ name, ok: Boolean(ok) }); console.log((ok ? 'PASS ' : 'FAIL ') + name + (ok ? '' : ' ' + extra)); };

await page.waitForSelector('#in');
check('opens on Optimize (provider is ready)', await page.locator('h1').first().innerText() === 'Optimize a prompt');
await page.screenshot({ path: path.join(data, '1-optimize.png') });

await page.fill('#in', 'My 2019 F-150 has a P0171 code and runs rough at idle. I replaced the MAF sensor for $240 and nothing changed. Help me find the cause.');
await page.click('#main button.btn:text-is("Optimize")');
await page.waitForSelector('text=A few quick questions', { timeout: 15000 });
check('asks a clarifying question from the model', true);
await page.fill('#qa0', '3.5L EcoBoost');
await page.click('button:has-text("Continue")');
await page.waitForSelector('#out', { timeout: 20000 });
const out = await page.inputValue('#out');
check('shows the optimized prompt, including the answer I gave', out === GOOD + '\nEngine: 3.5L EcoBoost.', out);
check('answer was sent to the draft step', seen.includes('draft:with-answer'), JSON.stringify(seen));
check('review ran', seen.includes('critique'));
check('facts ledger lists the protected facts', await page.locator('.ledger .chip:text-is("P0171")').count() === 1 && await page.locator('.ledger .chip.miss').count() === 0);
check('grade bars are drawn', await page.locator('.grade').count() === 6);
await page.screenshot({ path: path.join(data, '2-result.png') });

await page.click('button:has-text("Save to library")');
await page.waitForSelector('button:has-text("Update saved copy")');
await page.click('button:has-text("Test it against my original")');
await page.waitForSelector('.verdict', { timeout: 15000 });
check('blind test result is shown', await page.locator('.verdict .big').count() === 1);

await page.click('.tab[data-view=library]');
await page.waitForSelector('.lib-row');
check('saved prompt appears in library', (await page.locator('.lib-row .preview').first().innerText()).includes('P0171'));
await page.screenshot({ path: path.join(data, '3-library.png') });

await page.click('.tab[data-view=settings]');
await page.waitForSelector('#model');
await page.click('button:has-text("Find my models")');
await page.waitForFunction(() => document.querySelectorAll('#model-list option').length === 1);
check('lists models from the server', true);
await page.screenshot({ path: path.join(data, '4-settings.png') });

await page.waitForSelector('#ollama-card .chip');
check('settings detects the running Ollama', (await page.locator('#ollama-card .chip').first().innerText()).includes('0.12.6'));
await page.click('#test-conn');
await page.waitForSelector('.testline.ok');
check('test connection makes a real request and reports success', true);
await page.fill('#pull-name', 'llama3.2:3b');
await page.click('button:has-text("Download model")');
await page.waitForFunction(() => /Installed: [^\n]*llama3\.2:3b/.test(document.querySelector('#ollama-card')?.innerText || ''), null, { timeout: 15000 });
check('one-click model download installs it and refreshes the list', pulled.includes('llama3.2:3b'));
await page.screenshot({ path: path.join(data, '5-ollama.png') });
await page.setViewportSize({ width: 1280, height: 860 }).catch(() => {});

await page.click('.route:has-text("Groq")');
await page.waitForSelector('button:has-text("Get a free key")');
check('free providers show a key link', true);
await page.click('button:has-text("Get a free key")');
await page.waitForFunction(() => document.querySelector('#toast').classList.contains('on'));
check('link buttons always give visible feedback', (await page.locator('#toast').innerText()).length > 0);
await page.click('.route:has-text("Ollama")');
await page.waitForSelector('#ollama-card');
check('status pill shows the connected model', (await page.locator('#status').innerText()).includes('fake-1'));

// Ollama not running: the Install button must be present and its fallback link must respond.
await page.fill('#url', 'http://127.0.0.1:1/v1');
await page.dispatchEvent('#url', 'change');
await page.click('.tab[data-view=optimize]');
await page.click('.tab[data-view=settings]');
await page.waitForSelector('#install-ollama');
check('when Ollama is missing, Install Ollama is offered', true);
await page.click('button:has-text("Open ollama.com instead")');
await page.waitForFunction(() => document.querySelector('#toast').textContent.length > 0);
check('open ollama.com button responds', true);

const isolated = await page.evaluate(() => ({ req: typeof require, proc: typeof process, aim: typeof window.aim }));
check('renderer has no Node access, only the aim bridge', isolated.req === 'undefined' && isolated.proc === 'undefined' && isolated.aim === 'object', JSON.stringify(isolated));
const blocked = await page.evaluate(async () => { try { await fetch('https://example.com'); return false; } catch { return true; } });
check('CSP blocks the renderer from making network requests', blocked);
check('no page errors', errors.length === 0, errors.join(' | '));

fs.writeFileSync(path.join(data, 'screens.txt'), 'ok');
await Promise.race([app.close().catch(() => {}), new Promise(r => setTimeout(r, 5000))]);
server.close();
console.log('seen:', JSON.stringify(seen)); console.log('screenshots:', data);
process.exit(results.every(r => r.ok) ? 0 : 1);
