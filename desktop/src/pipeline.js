'use strict';
// The optimisation pipeline. Pure orchestration: the model call is injected, so it is fully testable offline.
//   diagnose -> (ask questions) -> draft -> [critique -> refine]* -> pick best -> offline lint
const M = require('./metaprompts');
const { lint, stripWrapper } = require('./lint');

class PipelineError extends Error {
  constructor(message, step) { super(message); this.name = 'PipelineError'; this.step = step || ''; }
}

/** Pull a JSON object out of a model reply, tolerating code fences and stray prose. */
function parseJson(text) {
  const t = String(text || '').trim();
  const tries = [t];
  const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) tries.push(fence[1].trim());
  const a = t.indexOf('{');
  const b = t.lastIndexOf('}');
  if (a !== -1 && b > a) tries.push(t.slice(a, b + 1));
  for (const s of tries) {
    try { const v = JSON.parse(s); if (v && typeof v === 'object' && !Array.isArray(v)) return v; } catch { /* next */ }
  }
  return null;
}

function addUsage(total, u) {
  if (u) { total.input += u.input || 0; total.output += u.output || 0; }
  total.calls += 1;
}

function meanScore(review) {
  const s = review && review.scores;
  if (!s) return 0;
  const vals = M.RUBRIC.map(k => Number(s[k])).filter(n => Number.isFinite(n) && n >= 1 && n <= 5);
  if (!vals.length) return 0;
  const mean = vals.reduce((x, y) => x + y, 0) / vals.length;
  const bad = (Array.isArray(review.dropped_facts) ? review.dropped_facts.length : 0) + (Array.isArray(review.invented_facts) ? review.invented_facts.length : 0);
  return Math.max(0, mean - 0.5 * bad);
}

function makeCaller({ complete, usage, signal, maxTokens }) {
  return async function call(prompt, step, { json = false, tokens = maxTokens } = {}) {
    if (signal && signal.aborted) throw new PipelineError('Cancelled.', step);
    let res = await complete({ system: prompt.system, user: prompt.user, maxTokens: tokens, signal });
    addUsage(usage, res.usage);
    if (res.truncated && !json) {
      res = await complete({ system: prompt.system, user: prompt.user, maxTokens: tokens * 2, signal });
      addUsage(usage, res.usage);
      if (res.truncated) throw new PipelineError('The model ran out of room before it finished. Pick a model with a larger output limit or shorten the request.', step);
    }
    return res.text;
  };
}

async function jsonStep(call, prompt, step) {
  let text = await call(prompt, step, { json: true, tokens: 2000 });
  let obj = parseJson(text);
  if (obj) return obj;
  const retry = { system: prompt.system, user: prompt.user + '\n\nYour last reply was not valid JSON. Reply again with only the JSON object.' };
  text = await call(retry, step, { json: true, tokens: 2000 });
  obj = parseJson(text);
  if (!obj) throw new PipelineError('The model did not return usable JSON for the "' + step + '" step. Try a stronger model.', step);
  return obj;
}

function cleanQuestions(d) {
  return (Array.isArray(d.questions) ? d.questions : [])
    .filter(q => q && typeof q.q === 'string' && q.q.trim())
    .slice(0, 3)
    .map(q => ({ q: q.q.trim(), why: typeof q.why === 'string' ? q.why.trim() : '' }));
}

/** Step 1. Returns the diagnosis and up to three questions worth asking. */
async function diagnose({ input, target = 'generic', complete, signal, maxTokens = 4000 }) {
  if (!String(input || '').trim()) throw new PipelineError('Type what you want help with first.', 'diagnose');
  const usage = { input: 0, output: 0, calls: 0 };
  const call = makeCaller({ complete, usage, signal, maxTokens });
  const diagnosis = await jsonStep(call, M.diagnose({ input, target }), 'diagnose');
  return { diagnosis, questions: cleanQuestions(diagnosis), usage };
}

/**
 * Steps 2-5. Produces the optimised prompt.
 * opts: { input, answers, diagnosis, target, mode, maxRounds, complete, onProgress, signal, maxTokens }
 */
async function optimize(opts) {
  const { input, answers = [], target = 'generic', mode = 'full', maxRounds = 2, complete, onProgress = () => {}, signal, maxTokens = 4000 } = opts;
  if (!String(input || '').trim()) throw new PipelineError('Type what you want help with first.', 'draft');
  const usage = { input: 0, output: 0, calls: 0 };
  const call = makeCaller({ complete, usage, signal, maxTokens });
  const combinedInput = input; // anchors are checked against what the user actually typed
  const answerText = answers.map(a => a && a.a).filter(Boolean).join('\n');
  const checkAgainst = combinedInput + (answerText ? '\n' + answerText : '');
  const inWordCount = (checkAgainst.match(/\S+/g) || []).length;
  const maxWords = mode === 'minimal' ? Math.max(90, inWordCount * 4) : Math.max(170, inWordCount * 7);

  let diagnosis = opts.diagnosis || null;
  if (!diagnosis) {
    onProgress({ step: 'diagnose', message: 'Reading your request' });
    diagnosis = await jsonStep(call, M.diagnose({ input, target }), 'diagnose');
  }

  onProgress({ step: 'draft', message: 'Writing the first version' });
  let current = stripWrapper(await call(M.draft({ input, answers, diagnosis, target, mode }), 'draft'));
  if (!current) throw new PipelineError('The model returned an empty draft.', 'draft');

  const candidates = [];
  const rounds = [];
  for (let round = 0; round <= maxRounds; round++) {
    const l = lint({ input: checkAgainst, output: current, target, maxWords });
    onProgress({ step: 'critique', message: round === 0 ? 'Grading the first version' : 'Grading revision ' + round, round });
    let review = null;
    try {
      review = await jsonStep(call, M.critique({ input, answers, draftText: current, target }), 'critique');
    } catch (e) {
      if (e instanceof PipelineError && /Cancelled/.test(e.message)) throw e;
      review = null; // a failed grader should not lose a good draft; lint still protects it
    }
    const score = review ? meanScore(review) : 0;
    candidates.push({ text: current, lint: l, review, score });
    rounds.push({ round, score: Math.round(score * 100) / 100, verdict: review ? review.verdict || null : null, lintErrors: l.errors, lintWarnings: l.warnings, scores: review ? review.scores || null : null });
    const shipIt = review && review.verdict === 'ship' && l.ok;
    if (shipIt || round === maxRounds || !review) break;
    onProgress({ step: 'refine', message: 'Fixing the weak spots (round ' + (round + 1) + ')', round: round + 1 });
    const next = stripWrapper(await call(M.refine({ input, answers, draftText: current, review, lintErrors: l.errors, target }), 'refine'));
    if (!next) break;
    current = next;
  }

  const missingCount = c => (c.lint.stats && c.lint.stats.missing ? c.lint.stats.missing.length : 0);
  const best = candidates.slice().sort((a, b) => (b.lint.ok - a.lint.ok) || (missingCount(a) - missingCount(b)) || (b.score - a.score) || (candidates.indexOf(b) - candidates.indexOf(a)))[0];
  const warnings = [...best.lint.warnings];
  if (!best.lint.ok) warnings.unshift(...best.lint.errors.map(e => 'Unresolved: ' + e));
  if (!best.review) warnings.push('The review step failed, so this version was checked by the automatic rules only.');
  onProgress({ step: 'done', message: 'Done' });
  return { prompt: best.text, diagnosis, review: best.review, lint: best.lint, rounds, warnings, usage, changedFromFirstDraft: best !== candidates[0] };
}

/**
 * Optional evidence step: run the user's rough text and the optimised prompt, then let a judge compare the answers
 * without knowing which is which. Order is randomised (rng injectable for tests).
 */
async function abTest({ input, optimized, complete, signal, maxTokens = 3000, rng = Math.random }) {
  const usage = { input: 0, output: 0, calls: 0 };
  const call = makeCaller({ complete, usage, signal, maxTokens });
  const [rawAnswer, optAnswer] = [await call(M.run({ promptText: input }), 'test-original'), await call(M.run({ promptText: optimized }), 'test-optimized')];
  const optimizedIsA = rng() < 0.5;
  const a = optimizedIsA ? optAnswer : rawAnswer;
  const b = optimizedIsA ? rawAnswer : optAnswer;
  const verdict = await jsonStep(call, M.judge({ input, a, b }), 'judge');
  let winner = 'tie';
  if (verdict.winner === 'A') winner = optimizedIsA ? 'optimized' : 'original';
  else if (verdict.winner === 'B') winner = optimizedIsA ? 'original' : 'optimized';
  return { winner, reason: String(verdict.reason || '').slice(0, 400), originalAnswer: rawAnswer, optimizedAnswer: optAnswer, usage };
}

module.exports = { optimize, diagnose, abTest, parseJson, meanScore, PipelineError };
