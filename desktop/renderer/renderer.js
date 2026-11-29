'use strict';
// All user and model text is inserted with textContent, never innerHTML.
(() => {
  const $ = sel => document.querySelector(sel);
  const main = $('#main');

  function h(tag, props, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (['checked', 'disabled', 'selected', 'open', 'readOnly'].includes(k)) el[k] = Boolean(v);
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat()) {
      if (kid == null || kid === false) continue;
      el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    }
    return el;
  }

  let toastTimer;
  function toast(msg) {
    const t = $('#toast');
    t.textContent = msg;
    t.classList.add('on');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('on'), 4200);
  }

  async function openLink(url) {
    const r = await window.aim.openExternal(url);
    toast(r && r.ok ? 'Opening in your browser' : (r && r.error) || 'Could not open the link.');
  }

  const TARGETS = [['claude', 'Claude'], ['chatgpt', 'ChatGPT'], ['grok', 'Grok'], ['generic', 'Any model']];
  const TARGET_LABEL = Object.fromEntries(TARGETS);
  const GRADES = [['fidelity', 'Keeps your facts'], ['specificity', 'Specific'], ['structure', 'Structure'], ['output_spec', 'Says what to return'], ['restraint', 'Adds nothing extra'], ['concision', 'Concise']];
  const STEPS = [
    ['Read your request', 'A model finds the facts you gave and what is missing.'],
    ['Ask what is missing', 'Up to three short questions, only if the answers change the result.'],
    ['Write the prompt', 'Laid out the way your chosen model follows best.'],
    ['Grade it', 'A second pass scores the draft and lists fixes.'],
    ['Fix the weak spots', 'Repeats up to the number of rounds you set.'],
    ['Check your facts', 'Plain code confirms every number, name and quote survived.']
  ];
  const PROGRESS_STAGE = { diagnose: 0, draft: 2, critique: 3, refine: 4, done: 5 };
  const FREE_ORDER = ['ollama', 'groq', 'gemini', 'openrouter'];
  const PAID_ORDER = ['anthropic', 'openai', 'xai', 'custom'];
  const short = label => label.replace(/ \([^)]*\)/, '');

  const state = {
    view: 'optimize', settings: null, hasKey: {}, providers: {}, secureStorage: true, suggested: [],
    ollama: null, pull: null, install: null, polling: false, conn: null,
    opt: { phase: 'idle', input: '', target: 'claude', questions: [], answers: [], diagnosis: null, result: null, error: '', progress: '', stage: 0, test: null, testing: false, savedId: null, title: '', showOrig: false }
  };

  async function loadSettings() {
    const r = await window.aim.getSettings();
    if (!r.ok) { toast(r.error); return; }
    Object.assign(state, { settings: r.settings, hasKey: r.hasKey, providers: r.providers, secureStorage: r.secureStorage, suggested: r.suggestedModels || [] });
    if (r.settings.target) state.opt.target = r.settings.target;
  }

  function ready() {
    const s = state.settings;
    if (!s) return { ok: false, why: 'Loading.' };
    const p = state.providers[s.provider];
    if (!s.models[s.provider]) return { ok: false, why: 'Choose a model in Setup.' };
    if (p && p.needsKey && !state.hasKey[s.provider]) return { ok: false, why: 'Add your ' + short(p.label) + ' key in Setup.' };
    return { ok: true };
  }

  function updateChrome() {
    document.querySelectorAll('.tab').forEach(b => { if (b.dataset.view === state.view) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current'); });
    const pill = $('#status');
    const r = ready();
    const s = state.settings;
    pill.classList.toggle('ready', r.ok);
    pill.replaceChildren(h('span', { class: 'dot' }), r.ok ? s.models[s.provider] + (state.providers[s.provider].free ? ' (free)' : '') : 'No model connected');
  }

  function setView(v) { state.view = v; render(); }

  function estimateCalls() {
    const rounds = state.settings ? state.settings.maxRounds : 2;
    return { min: 3, max: 2 + (rounds + 1) + rounds };
  }

  function seg(items, current, onPick, label) {
    return h('div', { class: 'seg', role: 'radiogroup', 'aria-label': label },
      items.map(([k, t]) => h('button', { type: 'button', role: 'radio', 'aria-checked': String(k === current), onclick: () => onPick(k) }, t)));
  }

  // ---------------- Optimize ----------------
  function viewOptimize() {
    const o = state.opt;
    const r = ready();
    const busy = o.phase === 'diagnosing' || o.phase === 'running';
    const wrap = h('div', { class: 'wrap' });
    if (!r.ok) wrap.append(h('div', { class: 'banner' }, h('span', { text: 'No model is connected yet. ' + r.why }), h('button', { class: 'btn', onclick: () => setView('settings') }, 'Open setup')));
    if (o.error) wrap.append(h('div', { class: 'banner bad', role: 'alert', text: o.error }));

    const ta = h('textarea', { id: 'in', placeholder: 'Example: my 2019 F-150 has a P0171 code and runs rough at idle. I already replaced the MAF sensor for $240. Help me find the cause.', disabled: busy || o.phase === 'questions', oninput: e => { o.input = e.target.value; } });
    ta.value = o.input;
    const calls = estimateCalls();
    const left = h('section', { class: 'sheet' },
      h('h1', { text: 'Optimize a prompt' }),
      h('label', { for: 'in', text: 'What do you want help with?' }), ta,
      h('div', { class: 'field' }, h('div', { class: 'lab', text: 'You will paste the result into' }), seg(TARGETS, o.target, k => { o.target = k; window.aim.saveSettings({ target: k }); render(); }, 'Target model')),
      h('div', { class: 'actions' },
        h('button', { class: 'btn wide', id: 'go', disabled: busy || !r.ok || o.phase === 'questions', onclick: startDiagnose }, busy ? 'Working' : 'Optimize'),
        busy ? h('button', { class: 'btn quiet', onclick: () => window.aim.cancel() }, 'Cancel') : null),
      h('div', { class: 'hint', text: 'Uses ' + calls.min + ' to ' + calls.max + ' model calls. Your text goes only to the model you chose.' }));
    const right = h('section', { class: 'sheet', id: 'right', 'aria-live': 'polite' });
    right.replaceChildren(...buildRight());
    wrap.append(h('div', { class: 'bench' }, left, right));
    return wrap;
  }

  function refreshRight() { const el = $('#right'); if (el) { el.replaceChildren(...buildRight()); paintBars(); } }

  function buildRight() {
    const o = state.opt;
    if (o.phase === 'diagnosing' || o.phase === 'running') return [h('h2', { text: 'Working on it' }), rail()];
    if (o.phase === 'questions') return questionsView();
    if (o.phase === 'done' && o.result) return resultView();
    return [h('div', { class: 'empty' }, h('h2', { text: 'Your prompt appears here' }),
      h('p', { text: 'A model rewrites your request, then plain code checks that nothing you typed was lost.' }),
      h('ol', {}, STEPS.map(([t, d]) => h('li', {}, h('b', { text: t + '. ' }), d))))];
  }

  function rail() {
    const o = state.opt;
    return h('ol', { class: 'rail' }, STEPS.map(([t], i) => {
      const cls = i < o.stage ? 'done' : i === o.stage ? 'active' : '';
      return h('li', { class: cls }, h('span', { class: 'node', text: cls === 'done' ? '✓' : '' }), h('div', { class: 't', text: t }), cls === 'active' && o.progress ? h('div', { class: 'sub', text: o.progress }) : null);
    }));
  }

  function questionsView() {
    const o = state.opt;
    const out = [h('h2', { text: 'A few quick questions' }), h('p', { class: 'hint', text: 'These change what a good answer looks like. Skip any you cannot answer.' })];
    o.questions.forEach((q, i) => {
      const inp = h('input', { type: 'text', id: 'qa' + i, 'aria-label': q.q, oninput: e => { o.answers[i] = { q: q.q, a: e.target.value }; } });
      inp.value = (o.answers[i] && o.answers[i].a) || '';
      out.push(h('div', { class: 'q' }, h('div', { class: 'qt', text: q.q }), q.why ? h('div', { class: 'why', text: q.why }) : null, inp));
    });
    out.push(h('div', { class: 'actions' }, h('button', { class: 'btn', onclick: () => startRun() }, 'Continue'), h('button', { class: 'btn quiet', onclick: () => { o.answers = []; startRun(); } }, 'Skip questions')));
    return out;
  }

  function resultView() {
    const o = state.opt;
    const res = o.result;
    const ta = h('textarea', { id: 'out', class: 'mono', 'aria-label': o.showOrig ? 'Your original request' : 'Optimized prompt', readOnly: o.showOrig, oninput: e => { if (!o.showOrig) res.prompt = e.target.value; } });
    ta.value = o.showOrig ? o.input : res.prompt;
    const out = [
      h('div', { class: 'out-head' }, h('h2', { text: 'Optimized prompt' }),
        seg([['opt', 'Optimized'], ['orig', 'Your original']], o.showOrig ? 'orig' : 'opt', k => { o.showOrig = k === 'orig'; refreshRight(); }, 'Show')),
      ta,
      h('div', { class: 'actions' },
        h('button', { class: 'btn', onclick: async () => { await window.aim.copy(res.prompt); toast('Copied'); } }, 'Copy prompt'),
        h('button', { class: 'btn quiet', onclick: saveToLibrary }, o.savedId ? 'Update saved copy' : 'Save to library'),
        h('button', { class: 'btn quiet', disabled: o.testing, onclick: runTest }, o.testing ? 'Testing' : 'Test it against my original'),
        h('button', { class: 'btn quiet', onclick: () => { Object.assign(o, { phase: 'idle', result: null, test: null, savedId: null, showOrig: false }); render(); } }, 'Start over'))
    ];
    if (res.warnings && res.warnings.length) out.push(h('div', { class: 'note' }, h('b', { text: 'Worth a look' }), h('ul', {}, res.warnings.map(w => h('li', { text: w })))));
    const st = res.lint && res.lint.stats;
    if (st) {
      const missing = st.missing || [];
      const kept = (st.anchors || []).filter(a => !missing.includes(a));
      out.push(h('div', { class: 'ledger' }, h('h3', { text: 'Facts kept' }),
        h('div', { class: 'chips' },
          kept.slice(0, 30).map(a => h('span', { class: 'chip', text: a })),
          missing.map(a => h('span', { class: 'chip miss', text: 'missing: ' + a })),
          !kept.length && !missing.length ? h('span', { class: 'chip plain', text: 'Nothing in your request needed protecting' }) : null),
        h('div', { class: 'hint', text: 'Numbers, names, quotes and file names you typed, checked by code and not by the model.' })));
    }
    const sc = res.review && res.review.scores;
    if (sc) {
      out.push(h('div', { class: 'grades' }, h('h3', { text: 'How the model graded its own draft' }),
        GRADES.map(([k, t]) => { const v = Number(sc[k]) || 0; return h('div', { class: 'grade' }, h('span', { text: t }), h('div', { class: 'bar' }, h('i', { 'data-w': String(v) })), h('b', { text: v + '/5' })); }),
        h('div', { class: 'hint', text: res.rounds.length + (res.rounds.length === 1 ? ' review' : ' reviews') + ', ' + res.usage.calls + ' model calls, ' + (res.usage.input + res.usage.output).toLocaleString() + ' tokens. A model grading itself is a guide, not proof.' })));
    }
    if (o.test) {
      const t = o.test;
      const msg = t.winner === 'optimized' ? 'The optimized prompt gave the better answer.' : t.winner === 'original' ? 'Your original gave the better answer this time.' : 'The two answers were about equal.';
      out.push(h('div', { class: 'verdict' }, h('div', { class: 'big', text: msg }), h('p', { text: t.reason }),
        h('div', { class: 'hint', text: 'One test is one sample, so run it a few times. The judge did not know which answer came from which prompt.' }),
        h('details', {}, h('summary', { text: 'Answer to your original text' }), h('pre', { class: 'mono', text: t.originalAnswer })),
        h('details', {}, h('summary', { text: 'Answer to the optimized prompt' }), h('pre', { class: 'mono', text: t.optimizedAnswer }))));
    }
    return out;
  }

  function paintBars() { document.querySelectorAll('.bar>i[data-w]').forEach(i => { i.style.width = (Number(i.dataset.w) / 5 * 100) + '%'; }); }

  async function startDiagnose() {
    const o = state.opt;
    const ta = $('#in');
    if (ta) o.input = ta.value;
    if (!o.input.trim()) { o.error = 'Type what you want help with first.'; render(); return; }
    Object.assign(o, { error: '', result: null, test: null, savedId: null, answers: [], phase: 'diagnosing', progress: 'Reading your request', stage: 0, showOrig: false });
    render();
    const r = await window.aim.diagnose({ input: o.input, target: o.target });
    if (!r.ok) { o.phase = 'idle'; o.error = r.cancelled ? '' : r.error; render(); return; }
    o.diagnosis = r.diagnosis;
    if (r.questions.length) { o.questions = r.questions; o.phase = 'questions'; render(); } else startRun();
  }

  async function startRun() {
    const o = state.opt;
    Object.assign(o, { phase: 'running', error: '', progress: 'Starting', stage: 2 });
    render();
    const answers = o.answers.filter(a => a && a.a && a.a.trim());
    const off = window.aim.onProgress(p => { o.progress = p.message; if (p.step in PROGRESS_STAGE) o.stage = PROGRESS_STAGE[p.step]; refreshRight(); });
    const r = await window.aim.optimize({ input: o.input, answers, diagnosis: o.diagnosis, target: o.target });
    off();
    if (!r.ok) { o.phase = 'idle'; o.error = r.cancelled ? '' : r.error; render(); return; }
    o.result = r; o.phase = 'done'; render();
  }

  async function saveToLibrary() {
    const o = state.opt;
    const title = (o.title || o.input.split('\n')[0].slice(0, 70)).trim() || 'Untitled prompt';
    const r = await window.aim.library.save({ id: o.savedId, title, input: o.input, prompt: o.result.prompt, target: o.target });
    if (!r.ok) { toast(r.error); return; }
    o.savedId = r.item.id; toast('Saved to library'); refreshRight();
  }

  async function runTest() {
    const o = state.opt;
    o.testing = true; o.error = ''; refreshRight();
    const r = await window.aim.test({ input: o.input, optimized: o.result.prompt });
    o.testing = false;
    if (!r.ok) { if (!r.cancelled) { o.error = r.error; render(); return; } refreshRight(); return; }
    o.test = r; refreshRight();
  }

  // ---------------- Library ----------------
  async function viewLibrary() {
    const r = await window.aim.library.list();
    const items = r.ok ? r.items : [];
    const wrap = h('div', { class: 'wrap' });
    const sheet = h('section', { class: 'sheet' }, h('h1', { text: 'Library' }),
      h('p', { class: 'hint', text: 'Saved on this computer only.' }),
      h('div', { class: 'actions' },
        h('button', { class: 'btn quiet', onclick: async () => { const x = await window.aim.library.import(); if (!x.ok) toast(x.error); else if (!x.canceled) { toast('Imported ' + x.added + ', skipped ' + x.skipped); render(); } } }, 'Import from the web app'),
        h('button', { class: 'btn quiet', onclick: async () => { const x = await window.aim.library.export(); if (!x.ok) toast(x.error); else if (!x.canceled) toast('Exported'); } }, 'Export all')));
    if (!items.length) sheet.append(h('div', { class: 'empty' }, h('p', { text: 'Nothing saved yet. Optimize a prompt, then choose Save to library.' }), h('button', { class: 'btn', onclick: () => setView('optimize') }, 'Optimize a prompt')));
    else sheet.append(h('div', { class: 'rows' }, items.map(it => h('div', { class: 'row lib-row' },
      h('div', {}, h('h3', { text: it.title }), h('div', { class: 'meta', text: (TARGET_LABEL[it.target] || it.target) + ', ' + new Date(it.updated).toLocaleString() })),
      h('div', { class: 'btns' },
        h('button', { class: 'btn quiet', onclick: async () => { await window.aim.copy(it.prompt); toast('Copied'); } }, 'Copy'),
        h('button', { class: 'btn quiet', onclick: () => {
          Object.assign(state.opt, { input: it.input || '', title: it.title, target: TARGET_LABEL[it.target] ? it.target : 'generic', phase: 'done', result: { prompt: it.prompt, warnings: [], review: null, lint: null, rounds: [], usage: { calls: 0, input: 0, output: 0 } }, savedId: it.id, test: null, error: '', showOrig: false });
          setView('optimize'); } }, 'Open'),
        h('button', { class: 'btn danger', onclick: async () => { await window.aim.library.remove(it.id); render(); } }, 'Delete')),
      h('div', { class: 'preview', text: it.prompt })))));
    wrap.append(sheet);
    return wrap;
  }

  // ---------------- Setup ----------------
  function connKey() { const s = state.settings; return s.provider + '|' + s.models[s.provider]; }

  function bar(id, pct) { return h('div', { class: 'progress', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(pct || 0) }, h('i', { id, 'data-pct': String(pct || 0) })); }
  function paintProgress() { document.querySelectorAll('.progress>i[data-pct]').forEach(i => { i.style.width = i.dataset.pct + '%'; }); }

  function viewSetup() {
    const s = state.settings;
    const p = state.providers[s.provider];
    const wrap = h('div', { class: 'wrap' });
    if (!state.secureStorage && p.needsKey) wrap.append(h('div', { class: 'banner bad', text: 'Secure key storage is not available on this PC, so API keys cannot be saved. Use Ollama, which needs no key.' }));

    const route = k => h('button', { type: 'button', class: 'route', role: 'radio', 'aria-checked': String(k === s.provider), onclick: async () => {
      const r = await window.aim.saveSettings({ provider: k }); if (r.ok) { state.settings = r.settings; state.conn = null; render(); } } },
      h('div', { class: 'rn', text: short(state.providers[k].label) }),
      h('div', { class: 'rd', text: k === 'ollama' ? 'Free. Runs on this PC. No account.' : state.providers[k].free ? 'Free tier. Needs a free key.' : k === 'custom' ? 'Any OpenAI-compatible server.' : 'Paid. Needs your own key.' }));
    const left = h('section', { class: 'sheet' }, h('h1', { text: 'Setup' }), h('p', { class: 'hint', text: 'Pick where the thinking happens. Nothing else is needed to start.' }),
      h('div', { class: 'routes', role: 'radiogroup', 'aria-label': 'Provider' },
        h('div', { class: 'grp', text: 'Free' }), FREE_ORDER.map(route), h('div', { class: 'grp', text: 'Paid' }), PAID_ORDER.map(route)));

    const model = h('input', { type: 'text', id: 'model', list: 'model-list', placeholder: 'Pick or type a model name', 'aria-label': 'Model' });
    model.value = s.models[s.provider] || '';
    const models = h('datalist', { id: 'model-list' });
    model.addEventListener('change', async () => { const r = await window.aim.saveSettings({ models: { [s.provider]: model.value.trim() } }); if (r.ok) { state.settings = r.settings; state.conn = null; render(); } });

    const conn = state.conn && state.conn.key === connKey() ? state.conn : null;
    const check = (ok, text, bad) => h('li', { class: ok ? 'ok' : bad ? 'bad' : '' }, h('span', { class: 'tick', text: ok ? '✓' : bad ? '!' : '' }), text);
    const list = h('ul', { class: 'checklist', 'aria-label': 'Setup progress' },
      check(true, 'Provider: ' + short(p.label)),
      p.needsKey ? check(state.hasKey[s.provider], state.hasKey[s.provider] ? 'Key saved' : 'Key not saved yet') : null,
      check(Boolean(s.models[s.provider]), s.models[s.provider] ? 'Model: ' + s.models[s.provider] : 'No model chosen yet'),
      check(conn && conn.ok, conn ? (conn.ok ? 'Connection works (' + conn.ms + ' ms)' : 'Connection failed') : 'Connection not tested yet', conn && !conn.ok));

    const right = h('section', { class: 'sheet' }, h('h2', { text: short(p.label) }), list);
    if (p.free) right.append(h('p', { class: 'hint', text: p.free }));

    if (p.needsKey) {
      const key = h('input', { type: 'password', id: 'key', placeholder: state.hasKey[s.provider] ? 'A key is saved. Type a new one to replace it.' : 'Paste your API key', autocomplete: 'off', 'aria-label': 'API key' });
      right.append(h('div', { class: 'field' }, h('label', { for: 'key', text: 'API key' }),
        h('div', { class: 'inline' }, key,
          h('button', { class: 'btn quiet', onclick: async () => { const r = await window.aim.setKey(s.provider, key.value); if (!r.ok) { toast(r.error); return; } key.value = ''; state.hasKey[s.provider] = r.hasKey; state.conn = null; toast('Key saved'); render(); } }, 'Save key'),
          state.hasKey[s.provider] ? h('button', { class: 'btn danger', onclick: async () => { await window.aim.setKey(s.provider, ''); state.hasKey[s.provider] = false; state.conn = null; toast('Key removed'); render(); } }, 'Remove') : null),
        p.keyUrl ? h('div', { class: 'actions' }, h('button', { class: 'btn quiet', onclick: () => openLink(p.keyUrl) }, 'Get a free key')) : null,
        h('div', { class: 'hint', text: 'Stored encrypted by Windows. The app window never sees it again.' })));
    }
    if (s.provider === 'ollama' || s.provider === 'custom') {
      const url = h('input', { type: 'text', id: 'url', 'aria-label': 'Server address' });
      url.value = s.baseUrls[s.provider] || p.baseUrl || '';
      url.addEventListener('change', async () => { const r = await window.aim.saveSettings({ baseUrls: { [s.provider]: url.value.trim() } }); if (r.ok) { state.settings = r.settings; state.ollama = null; toast('Saved'); } });
      right.append(h('div', { class: 'field' }, h('label', { for: 'url', text: 'Server address' }), url, h('div', { class: 'hint', text: 'Anything not on this computer must start with https://.' })));
    }
    right.append(h('div', { class: 'field' }, h('label', { for: 'model', text: 'Model' }),
      h('div', { class: 'inline' }, model, models, h('button', { class: 'btn quiet', onclick: async e => { const b = e.currentTarget; b.disabled = true; const r = await window.aim.listModels(); b.disabled = false; if (!r.ok) { toast(r.error); return; } models.replaceChildren(...r.models.map(m => h('option', { value: m }))); toast(r.models.length + ' models found. Click the box to pick one.'); } }, 'Find my models')),
      h('div', { class: 'hint', text: 'Stronger models write better prompts. Small ones write weaker prompts.' })));

    if (s.provider === 'ollama') right.append(ollamaPanel());

    const testBtn = h('button', { class: 'btn', id: 'test-conn', disabled: !ready().ok, onclick: async e => {
      const b = e.currentTarget; b.disabled = true; b.textContent = 'Testing';
      const r = await window.aim.testConnection();
      state.conn = r.ok ? { key: connKey(), ok: true, ms: r.ms, reply: r.reply } : { key: connKey(), ok: false, error: r.error };
      render(); } }, 'Test connection');
    right.append(h('div', { class: 'sub-sheet' }, h('h3', { text: 'Check that it works' }), testBtn,
      conn ? h('div', { class: 'testline ' + (conn.ok ? 'ok' : 'bad'), role: 'status', text: conn.ok ? 'The model answered: ' + conn.reply : conn.error }) : h('div', { class: 'hint', text: 'Sends one tiny real request to the model you chose.' })));

    const rounds = h('input', { type: 'number', id: 'rounds', min: '0', max: '4', 'aria-label': 'Fix-it rounds' });
    rounds.value = String(s.maxRounds);
    rounds.addEventListener('change', async () => { const r = await window.aim.saveSettings({ maxRounds: Number(rounds.value) }); if (r.ok) { state.settings = r.settings; rounds.value = String(r.settings.maxRounds); toast('Saved'); } });
    right.append(h('div', { class: 'sub-sheet' }, h('h3', { text: 'Quality and cost' }),
      h('div', { class: 'field' }, h('label', { for: 'rounds', text: 'Fix-it rounds (0 to 4)' }), rounds,
        h('div', { class: 'hint', text: 'Each round is one grading call and one rewrite call. On free tiers with daily limits, use 0 or 1.' })),
      h('div', { class: 'field' }, h('div', { class: 'lab', text: 'Length' }), seg([['full', 'As long as needed'], ['minimal', 'Short']], s.mode, async k => { const r = await window.aim.saveSettings({ mode: k }); if (r.ok) { state.settings = r.settings; render(); } }, 'Length'))));

    wrap.append(h('div', { class: 'setup' }, left, right));
    return wrap;
  }

  function pollOllama() {
    if (state.polling) return;
    state.polling = true;
    let tries = 0;
    const tick = async () => {
      tries++;
      const r = await window.aim.ollamaStatus();
      if (r.ok && r.running) { state.ollama = r; state.polling = false; if (state.view === 'settings') render(); return; }
      if (tries >= 90) { state.polling = false; return; }
      setTimeout(tick, 4000);
    };
    setTimeout(tick, 4000);
  }

  function progressLine(p) { return p.status + (p.percent != null ? ' ' + p.percent + '%' : ''); }

  function ollamaPanel() {
    const o = state.ollama;
    const card = h('div', { class: 'sub-sheet', id: 'ollama-card' }, h('h3', { text: 'Free setup on this PC' }));
    if (!o) {
      card.append(h('div', { class: 'hint', text: 'Looking for Ollama.' }));
      window.aim.ollamaStatus().then(r => { state.ollama = r.ok ? r : { running: false, models: [], version: '' }; if (state.view === 'settings') render(); });
      return card;
    }
    if (!o.running) {
      const ins = state.install;
      card.append(h('p', { class: 'hint', text: 'Ollama is not running. It is free and runs the model on this computer. The installer is about 1.9 GB, so the download takes a few minutes. When it finishes, this page notices on its own.' }));
      if (ins) card.append(h('div', { id: 'install-status', class: 'hint', text: ins.text }), bar('install-bar', ins.percent));
      card.append(h('div', { class: 'actions' },
        h('button', { class: 'btn', id: 'install-ollama', disabled: Boolean(ins), onclick: async () => {
          state.install = { text: 'Starting download', percent: 0 }; render();
          const off = window.aim.onPullProgress(p => { state.install = { text: progressLine(p), percent: p.percent || 0 }; const t = $('#install-status'), b = $('#install-bar'); if (t) t.textContent = state.install.text; if (b) b.style.width = state.install.percent + '%'; });
          const r = await window.aim.ollamaInstall();
          off(); state.install = null;
          if (!r.ok) { toast(r.cancelled ? 'Download cancelled.' : r.error); render(); return; }
          toast(r.opened === 'installer' ? 'The Ollama installer is open. Finish it, then come back here.' : 'Opened the Ollama download page.');
          pollOllama(); render(); } }, ins ? 'Downloading' : 'Install Ollama'),
        ins ? h('button', { class: 'btn quiet', onclick: () => window.aim.cancel() }, 'Cancel') : h('button', { class: 'btn quiet', onclick: () => openLink('https://ollama.com/download') }, 'Open ollama.com instead'),
        ins ? null : h('button', { class: 'btn quiet', onclick: () => { state.ollama = null; render(); } }, 'Check again')));
      return card;
    }
    card.append(h('div', { class: 'chips' }, h('span', { class: 'chip', text: 'Ollama ' + o.version + ' is running' }), h('span', { class: 'chip plain', text: o.models.length + (o.models.length === 1 ? ' model' : ' models') + ' installed' })));
    if (o.models.length) card.append(h('div', { class: 'hint', text: 'Installed: ' + o.models.join(', ') + '. Type one of these in the Model box above.' }));
    else card.append(h('div', { class: 'hint', text: 'No model is installed yet. Download one below. The first suggestion is the smallest.' }));
    const input = h('input', { type: 'text', id: 'pull-name', placeholder: 'For example ' + ((state.suggested[0] || {}).model || 'llama3.2:3b'), 'aria-label': 'Model to download', disabled: Boolean(state.pull) });
    if (!state.pull && !o.models.length && state.suggested[0]) input.value = state.suggested[0].model;
    card.append(h('div', { class: 'field' }, h('label', { for: 'pull-name', text: 'Download a model' }),
      h('div', { class: 'inline' }, input, h('button', { class: 'btn', disabled: Boolean(state.pull), onclick: async () => {
        const name = input.value.trim(); if (!name) { toast('Type a model name first.'); return; }
        state.pull = { text: 'Starting', percent: 0 }; render();
        const off = window.aim.onPullProgress(p => { state.pull = { text: progressLine(p), percent: p.percent || 0 }; const t = $('#pull-status'), b = $('#pull-bar'); if (t) t.textContent = state.pull.text; if (b) b.style.width = state.pull.percent + '%'; });
        const r = await window.aim.ollamaPull(name);
        off(); state.pull = null;
        if (!r.ok) { toast(r.cancelled ? 'Download cancelled.' : r.error); render(); return; }
        state.ollama = { running: true, version: r.version, models: r.models };
        const st = await window.aim.getSettings(); if (st.ok) state.settings = st.settings;
        toast('Downloaded ' + r.model); render(); } }, 'Download model'),
        state.pull ? h('button', { class: 'btn quiet', onclick: () => window.aim.cancel() }, 'Cancel') : null),
      state.pull ? h('div', {}, h('div', { id: 'pull-status', class: 'hint', text: state.pull.text }), bar('pull-bar', state.pull.percent)) : null,
      h('div', { class: 'hint', text: 'Suggestions: ' + state.suggested.map(x => x.model + ' (' + x.note + ')').join(', ') }),
      h('div', { class: 'hint', text: 'Small local models write weaker prompts than large cloud ones. If results disappoint, try the free Groq or Gemini tiers.' })));
    return card;
  }

  // ---------------- shell ----------------
  async function render() {
    const view = state.view === 'library' ? await viewLibrary() : state.view === 'settings' ? viewSetup() : viewOptimize();
    const y = main.scrollTop;
    main.replaceChildren(view);
    main.scrollTop = y;
    updateChrome();
    paintBars(); paintProgress();
    if (state.view === 'optimize') { const i = $('#in'); if (i && state.opt.phase === 'idle' && !state.opt.input && ready().ok) i.focus(); }
  }

  document.querySelectorAll('.tab').forEach(b => b.addEventListener('click', () => setView(b.dataset.view)));
  $('#status').addEventListener('click', () => setView('settings'));
  loadSettings().then(() => { if (!ready().ok) state.view = 'settings'; render(); });
})();
