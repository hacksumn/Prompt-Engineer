// File-based "model" bridge: runs the REAL pipeline, but each model call is written to <dir>/req-N.json and answered by
// whatever is on the other side (a human, or a live Claude agent) in <dir>/resp-N.json {"text": "..."}.
// Usage: node scripts/bridge.mjs <outDir> <taskIndexStart> <count>
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const pipeline = require('../src/pipeline');
const [outDir, start, count] = [process.argv[2], +process.argv[3] || 0, +process.argv[4] || 1];
const tasks = JSON.parse(fs.readFileSync(path.join(here, '..', 'bench', 'tasks.json'), 'utf8')).slice(start, start + count);

function bridge(dir) {
  let n = 0;
  return async ({ system, user, maxTokens }) => {
    const k = ++n;
    fs.writeFileSync(path.join(dir, `req-${k}.json.tmp`), JSON.stringify({ system, user, maxTokens }, null, 2));
    fs.renameSync(path.join(dir, `req-${k}.json.tmp`), path.join(dir, `req-${k}.json`));
    const resp = path.join(dir, `resp-${k}.json`);
    for (let i = 0; i < 900; i++) {
      if (fs.existsSync(resp)) { try { const j = JSON.parse(fs.readFileSync(resp, 'utf8')); return { text: String(j.text), usage: {}, truncated: false }; } catch { /* partial write, retry */ } }
      await new Promise(r => setTimeout(r, 1000));
    }
    throw new Error('no response for request ' + k);
  };
}

await Promise.all(tasks.map(async t => {
  const dir = path.join(outDir, t.id);
  fs.mkdirSync(dir, { recursive: true });
  try {
    const out = await pipeline.optimize({ input: t.input, target: 'claude', complete: bridge(dir), maxRounds: 2, onProgress: p => fs.writeFileSync(path.join(dir, 'progress.txt'), p.message) });
    fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify({ id: t.id, input: t.input, prompt: out.prompt, lintOk: out.lint.ok, lintErrors: out.lint.errors, warnings: out.warnings, rounds: out.rounds, changed: out.changedFromFirstDraft }, null, 2));
  } catch (e) { fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify({ id: t.id, error: e.message })); }
  fs.writeFileSync(path.join(dir, 'DONE'), '1');
}));
