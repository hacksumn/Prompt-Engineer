'use strict';
// Offline checks on a candidate prompt. No network, no model. Deterministic and unit-tested.

const STOP = new Set(('the a an and or but of to in on for with at by from as is are was were be been it this that these those i you we they my your our their me us them ' +
  'can could should would will shall do does did have has had not no yes if then than so such very just about into over under up down out more most some any each every also what which who whom how why when where').split(' '));

/** Facts that must survive optimisation: numbers, quoted strings, code-ish tokens, URLs, Capitalised names. */
function extractAnchors(text) {
  const t = String(text || '');
  const anchors = new Set();
  for (const m of t.matchAll(/https?:\/\/[^\s)>\]]+/g)) anchors.add(m[0].replace(/[.,;]+$/, ''));
  for (const m of t.matchAll(/"([^"\n]{2,80})"|“([^”\n]{2,80})”/g)) anchors.add((m[1] || m[2]).trim());
  for (const m of t.matchAll(/`([^`\n]{1,80})`/g)) anchors.add(m[1].trim());
  for (const m of t.matchAll(/\b\d[\d,]*(?:\.\d+)?\s?(?:%|[kKmMbB]\b|ms|s|sec|seconds|minutes|min|hours|hrs|days|weeks|months|years|mb|gb|tb|kb|usd|\$)?/g)) {
    const v = m[0].trim();
    if (v) anchors.add(v);
  }
  for (const m of t.matchAll(/\b[\w.-]+\.(?:js|ts|py|json|md|yml|yaml|html|css|csv|xlsx|docx|pdf|exe|sh|ps1|sql)\b/gi)) anchors.add(m[0]);
  for (const m of t.matchAll(/\b[A-Z]{1,5}-?\d{2,}[A-Z0-9-]*\b/g)) anchors.add(m[0]); // codes like P0171, F-150, RTX4090
  for (const m of t.matchAll(/\b[A-Za-z]+(?:[A-Z][a-z]+)+\b|\b[a-z]+_[a-z_]+\b/g)) anchors.add(m[0]); // camelCase / snake_case
  return [...anchors].filter(a => a.length > 0);
}

function norm(s) { return String(s).toLowerCase().replace(/[,\s]+/g, ' ').trim(); }

/** Which input anchors are missing from the output? */
function missingAnchors(input, output) {
  const out = norm(output);
  const outCompact = out.replace(/\s+/g, '');
  return extractAnchors(input).filter(a => {
    const n = norm(a);
    return !(out.includes(n) || outCompact.includes(n.replace(/\s+/g, '')));
  });
}

function keywords(text) {
  return new Set(String(text || '').toLowerCase().match(/[a-z][a-z0-9'-]{3,}/g)?.filter(w => !STOP.has(w)) || []);
}

/** Share of the input's content words that reappear in the output (0..1). */
function keywordCoverage(input, output) {
  const a = keywords(input);
  if (!a.size) return 1;
  const b = keywords(output);
  let hit = 0;
  for (const w of a) if (b.has(w) || [...b].some(x => x.startsWith(w.slice(0, Math.max(4, w.length - 2))))) hit++;
  return hit / a.size;
}

const PLACEHOLDER = /\[(?:insert|your|add|fill|todo|tbd|name|topic|describe|specify|paste)[^\]\n]{0,60}\]|\{\{[^}\n]{1,60}\}\}|<(?:insert|your|todo|tbd)[^>\n]{0,60}>|\bTODO\b|\bTBD\b|lorem ipsum/i;
const META_LEAK = /^(?:sure|certainly|of course|absolutely|here(?:'s| is| are)\b|below is|i(?:'ve| have| will| would)\b)[^\n]{0,120}(?:prompt|version|rewrite|improved|optimi[sz]ed)/i;
const TRAILING_META = /\n+(?:let me know|i hope this|feel free to|would you like me to|note:?\s+i (?:added|changed|kept))[^\n]*$/i;

function stripWrapper(text) {
  let t = String(text || '').replace(/\r\n/g, '\n').trim();
  for (let i = 0; i < 3; i++) {
    const before = t;
    t = t.replace(TRAILING_META, '').trim();
    const lines = t.split('\n');
    if (lines.length > 1 && META_LEAK.test(lines[0]) && lines[0].length < 200) t = lines.slice(1).join('\n').trim();
    const fence = t.match(/^```[a-zA-Z]*\n([\s\S]*?)\n```$/);
    if (fence) t = fence[1].trim();
    const tag = t.match(/^<(?:optimized_prompt|prompt|final)>\n?([\s\S]*?)\n?<\/(?:optimized_prompt|prompt|final)>$/i);
    if (tag) t = tag[1].trim();
    if (t === before) break;
  }
  return t;
}

function balancedTags(text) {
  const open = [];
  const issues = [];
  for (const m of String(text).matchAll(/<(\/?)([a-z][a-z0-9_-]*)\s*>/gi)) {
    const [, close, name] = m;
    const n = name.toLowerCase();
    if (!close) open.push(n);
    else if (open[open.length - 1] === n) open.pop();
    else issues.push('closing </' + n + '> has no matching opening tag');
  }
  for (const n of open) issues.push('<' + n + '> is never closed');
  return issues;
}

/**
 * lint({input, output, target}) -> { ok, errors[], warnings[], stats }
 * errors  = defects that justify another refinement pass
 * warnings = worth showing the user
 */
function lint({ input, output, target = 'generic', maxWords = 0 }) {
  const errors = [];
  const warnings = [];
  const text = String(output || '');
  if (!text.trim()) return { ok: false, errors: ['The result is empty.'], warnings, stats: { chars: 0, words: 0, coverage: 0, missing: [] } };

  if (PLACEHOLDER.test(text) && !PLACEHOLDER.test(String(input || ''))) errors.push('Unfilled placeholder text such as [insert …], {{…}} or TODO remains.');
  const first = text.trim().split('\n')[0];
  if (META_LEAK.test(first)) errors.push('Starts with chatty commentary instead of the prompt itself.');
  if (TRAILING_META.test(text)) errors.push('Ends with chatty commentary after the prompt.');
  if (/^```/.test(text.trim()) && /```\s*$/.test(text.trim())) warnings.push('The whole prompt is wrapped in a code fence.');

  const missing = missingAnchors(input, text);
  if (missing.length) errors.push('Facts from your input are missing from the result: ' + missing.slice(0, 8).join(', ') + (missing.length > 8 ? ', …' : '') + '.');

  const coverage = keywordCoverage(input, text);
  if (coverage < 0.5) warnings.push('Only ' + Math.round(coverage * 100) + '% of the key words from your input appear in the result. Check that its meaning is intact.');

  const words = (text.match(/\S+/g) || []).length;
  const inWords = (String(input || '').match(/\S+/g) || []).length;
  if (inWords >= 8 && words < inWords * 0.8) warnings.push('The result is shorter than your input. Something may have been dropped.');
  if (maxWords && words > maxWords) errors.push('Too long: ' + words + ' words. Cut it to about ' + maxWords + ' words or fewer by removing anything that does not change the answer.');
  if (words > Math.max(1200, inWords * 25)) warnings.push('The result is very long. Long prompts can bury the real request.');

  if (target === 'claude') {
    const tagIssues = balancedTags(text);
    if (tagIssues.length) errors.push('XML tags are not balanced: ' + tagIssues.slice(0, 3).join('; ') + '.');
    if (!/<[a-z][a-z0-9_-]*>/i.test(text) && words > 60) warnings.push('Claude follows long prompts best when sections are wrapped in XML tags.');
  }
  if (target === 'chatgpt' && words > 80 && !/^#{1,3}\s|^\*\*[^*\n]+\*\*\s*$/m.test(text)) warnings.push('ChatGPT follows long prompts best with clearly labelled sections.');

  return { ok: errors.length === 0, errors, warnings, stats: { chars: text.length, words, coverage: Math.round(coverage * 100) / 100, missing, anchors: extractAnchors(input) } };
}

module.exports = { lint, stripWrapper, extractAnchors, missingAnchors, keywordCoverage, balancedTags };
