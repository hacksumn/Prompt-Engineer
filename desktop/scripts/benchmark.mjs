// Real-model benchmark: does the optimized prompt beat the user's original text?
// Usage (PowerShell):  $env:AIM_PROVIDER="anthropic"; $env:AIM_API_KEY="sk-..."; $env:AIM_MODEL="<model id>"; node scripts/benchmark.mjs [repeats]
// Providers: anthropic | openai | xai | ollama | custom (set AIM_BASE_URL). Each task: optimize, then blind A/B (random order, judge not told which is which).
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const providers = require('../src/providers');
const pipeline = require('../src/pipeline');

const cfg = { provider: process.env.AIM_PROVIDER, apiKey: process.env.AIM_API_KEY || '', model: process.env.AIM_MODEL, baseUrl: process.env.AIM_BASE_URL || '' };
if (!cfg.provider || !cfg.model) { console.error('Set AIM_PROVIDER, AIM_MODEL and (except for ollama) AIM_API_KEY.'); process.exit(2); }
const repeats = Math.max(1, parseInt(process.argv[2] || '1', 10));
const tasks = JSON.parse(fs.readFileSync(path.join(here, '..', 'bench', 'tasks.json'), 'utf8'));
const complete = args => providers.complete(cfg, args);

function wilson(w, n) { if (!n) return [0, 1]; const z = 1.96, p = w / n, d = 1 + z * z / n, c = p + z * z / (2 * n), m = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)); return [(c - m) / d, (c + m) / d]; }

const rows = [];
for (const t of tasks) for (let r = 0; r < repeats; r++) {
  try {
    const opt = await pipeline.optimize({ input: t.input, target: 'claude', complete, maxRounds: 2 });
    const ab = await pipeline.abTest({ input: t.input, optimized: opt.prompt, complete });
    rows.push({ id: t.id, winner: ab.winner, reason: ab.reason, factsOk: opt.lint.ok, optimized: opt.prompt });
    console.log(t.id.padEnd(10), ab.winner.padEnd(10), 'facts:' + (opt.lint.ok ? 'ok' : 'FAIL'), '-', ab.reason);
  } catch (e) { console.log(t.id.padEnd(10), 'ERROR', e.message); }
}
const wins = rows.filter(r => r.winner === 'optimized').length, losses = rows.filter(r => r.winner === 'original').length, ties = rows.length - wins - losses;
const decisive = wins + losses, [lo, hi] = wilson(wins, decisive);
console.log(`\noptimized wins ${wins}, original wins ${losses}, ties ${ties}  (n=${rows.length})`);
if (decisive) console.log(`win rate among decisive: ${(100 * wins / decisive).toFixed(0)}%  95% CI ${(100 * lo).toFixed(0)}-${(100 * hi).toFixed(0)}%`);
fs.writeFileSync(path.join(here, '..', 'bench', 'last-run.json'), JSON.stringify({ when: new Date().toISOString(), model: cfg.model, provider: cfg.provider, rows }, null, 2));
