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
      else if (k === 'value') el.value = v;
      else if (k === 'checked' || k === 'disabled' || k === 'selected' || k === 'open') el[k] = Boolean(v);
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
    toastTimer = setTimeout(() => t.classList.remove('on'), 2600);
  }

  const state = {
    view: 'optimize',
    settings: null, hasKey: {}, providers: {}, secureStorage: true, suggested: [], ollama: null, pull: null,
    opt: { phase: 'idle', input: '', target: 'claude', questions: [], answers: [], diagnosis: null, result: null, error: '', progress: '', test: null, testing: false, savedId: null, title: '' }
  };

  const TARGET_LABELS = { claude: 'Claude', chatgpt: 'ChatGPT', grok: 'Grok', generic: 'Any model' };
  const SCORE_LABELS = { fidelity: 'Keeps your facts', specificity: 'Specific', structure: 'Structure', output_spec: 'Output spec', restraint: 'Restraint', concision: 'Concise' };

  async function loadSettings() {
    const r = await window.aim.getSettings();
    if (!r.ok) { toast(r.error); return; }
    state.settings = r.settings; state.hasKey = r.hasKey; state.providers = r.providers; state.secureStorage = r.secureStorage; state.suggested = r.suggestedModels || [];
    state.opt.target = state.opt.target || r.settings.target;
  }

  function ready() {
    const s = state.settings;
    if (!s) return { ok: false, why: 'Loading…' };
    const p = state.providers[s.provider];
    if (!s.models[s.provider]) return { ok: false, why: 'Choose a model in Settings.' };
    if (p && p.needsKey && !state.hasKey[s.provider]) return { ok: false, why: 'Add your ' + p.label + ' API key in Settings.' };
    return { ok: true };
  }

  function setView(v) {
    state.view = v;
    document.querySelectorAll('.nav-btn').forEach(b => { if (b.dataset.view === v) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current'); });
    render();
  }

  function footer() {
    const s = state.settings;
    const f = $('#nav-foot');
    f.textContent = s ? (state.providers[s.provider] ? state.providers[s.provider].label : '') + (s.models[s.provider] ? ' · ' + s.models[s.provider] : '') : '';
  }

  // ---------- Optimize ----------
  function renderOptimize() {
    const o = state.opt;
    const r = ready();
    const busy = o.phase === 'diagnosing' || o.phase === 'running';
    const root = h('div');
    root.append(h('h1', { text: 'Optimize a prompt' }), h('p', { class: 'sub', text: 'Type your request the way you would say it. A model reads it, asks only what it must, writes a better prompt, grades its own work, and fixes the weak spots. Nothing is just pasted together.' }));
    if (!r.ok) root.append(h('div', { class: 'banner' }, r.why + ' ', h('button', { class: 'btn ghost', onclick: () => setView('settings') }, 'Open Settings')));
    if (o.error) root.append(h('div', { class: 'banner bad', role: 'alert' }, o.error));

    const ta = h('textarea', { id: 'in', placeholder: 'Example: My 2019 F-150 has a P0171 code and runs rough at idle. I already replaced the MAF sensor for $240 and nothing changed. Help me find the cause.', disabled: busy || o.phase === 'questions', oninput: e => { o.input = e.target.value; } });
    ta.value = o.input;
    const targetSel = h('select', { id: 'target', disabled: busy, onchange: e => { o.target = e.target.value; window.aim.saveSettings({ target: o.target }); } },
      Object.entries(TARGET_LABELS).map(([k, v]) => h('option', { value: k, selected: k === o.target }, v)));
    const go = h('button', { class: 'btn', disabled: busy || !r.ok || o.phase === 'questions', onclick: startDiagnose }, 'Optimize');
    root.append(h('div', { class: 'card' },
      h('label', { for: 'in' }, 'What do you want help with?'), ta,
      h('div', { class: 'row', style: null },
        h('div', {}, h('label', { for: 'target' }, 'The prompt will be pasted into'), targetSel),
        h('div', { class: 'row tight' }, go, busy ? h('button', { class: 'btn ghost', onclick: () => window.aim.cancel() }, 'Cancel') : null))));

    if (busy) root.append(h('div', { class: 'card status', role: 'status' }, h('div', { class: 'spin' }), h('div', { text: o.progress || 'Working…' })));
    if (o.phase === 'questions') root.append(renderQuestions());
    if (o.phase === 'done' && o.result) root.append(renderResult());
    return root;
  }

  function renderQuestions() {
    const o = state.opt;
    const card = h('div', { class: 'card' }, h('h1', { text: 'A few quick questions' }), h('p', { class: 'sub', text: 'These change what a good answer looks like. Skip any you cannot answer.' }));
    o.questions.forEach((q, i) => {
      const inp = h('input', { type: 'text', id: 'qa' + i, 'aria-label': q.q, oninput: e => { o.answers[i] = { q: q.q, a: e.target.value }; } });
      inp.value = (o.answers[i] && o.answers[i].a) || '';
      card.append(h('div', { class: 'q' }, h('div', { class: 'qt', text: q.q }), q.why ? h('div', { class: 'why', text: q.why }) : null, inp));
    });
    card.append(h('div', { class: 'row tight' },
      h('button', { class: 'btn', onclick: () => startRun() }, 'Continue'),
      h('button', { class: 'btn ghost', onclick: () => { o.answers = []; startRun(); } }, 'Skip questions')));
    return card;
  }

  function renderResult() {
    const o = state.opt;
    const res = o.result;
    const card = h('div', { class: 'card' });
    card.append(h('h1', { text: 'Your optimized prompt' }));
    const ta = h('textarea', { class: 'tall', id: 'out', 'aria-label': 'Optimized prompt', oninput: e => { res.prompt = e.target.value; } });
    ta.value = res.prompt;
    card.append(ta);
    const actions = h('div', { class: 'row tight', style: null },
      h('button', { class: 'btn', onclick: async () => { await window.aim.copy(res.prompt); toast('Copied'); } }, 'Copy'),
      h('button', { class: 'btn ghost', onclick: saveToLibrary }, o.savedId ? 'Saved ✓ (update)' : 'Save to library'),
      h('button', { class: 'btn ghost', disabled: o.testing, onclick: runTest }, o.testing ? 'Testing…' : 'Test it against my original'),
      h('button', { class: 'btn ghost', onclick: () => { o.phase = 'idle'; o.result = null; o.test = null; o.savedId = null; render(); } }, 'Start over'));
    card.append(h('div', { class: 'row', style: null }, actions));

    if (res.warnings && res.warnings.length) card.append(h('ul', { class: 'warnlist' }, res.warnings.map(w => h('li', { text: w }))));

    const last = res.review && res.review.scores;
    if (last) {
      card.append(h('h3', { text: 'How the model graded its own work' }), h('div', { class: 'scores' },
        Object.keys(SCORE_LABELS).map(k => h('div', { class: 'score' }, h('div', { class: 'n', text: String(last[k] ?? '–') + ' / 5' }), h('div', { class: 'l', text: SCORE_LABELS[k] })))));
      card.append(h('p', { class: 'meta', text: 'This is the model grading itself, so treat it as a guide. The facts check below is done by plain code and is not a model opinion.' }));
    }
    const l = res.lint;
    card.append(h('p', { class: 'meta' },
      h('span', { class: 'chip ' + (l.ok ? 'good' : 'bad'), text: l.ok ? 'Your facts are all present' : 'Facts check failed' }),
      h('span', { class: 'chip', text: res.rounds.length + (res.rounds.length === 1 ? ' review' : ' reviews') }),
      h('span', { class: 'chip', text: res.usage.calls + ' model calls · ' + (res.usage.input + res.usage.output).toLocaleString() + ' tokens' })));

    if (o.test) {
      const t = o.test;
      const msg = t.winner === 'optimized' ? 'The optimized prompt produced the better answer.' : t.winner === 'original' ? 'Your original produced the better answer this time.' : 'The two answers were about equal.';
      card.append(h('div', { class: 'card' }, h('h3', { text: 'Test result' }), h('p', { text: msg + ' ' + t.reason }),
        h('p', { class: 'meta', text: 'One test is one sample. Run it a few times before you trust a verdict. The judge did not know which answer came from which prompt.' }),
        h('details', {}, h('summary', { text: 'Answer from your original text' }), h('pre', { text: t.originalAnswer })),
        h('details', {}, h('summary', { text: 'Answer from the optimized prompt' }), h('pre', { text: t.optimizedAnswer }))));
    }
    return card;
  }

  async function startDiagnose() {
    const o = state.opt;
    o.input = ($('#in') || {}).value || o.input;
    if (!o.input.trim()) { o.error = 'Type what you want help with first.'; render(); return; }
    o.error = ''; o.result = null; o.test = null; o.savedId = null; o.answers = []; o.phase = 'diagnosing'; o.progress = 'Reading your request…';
    render();
    const r = await window.aim.diagnose({ input: o.input, target: o.target });
    if (!r.ok) { o.phase = 'idle'; o.error = r.cancelled ? '' : r.error; render(); return; }
    o.diagnosis = r.diagnosis;
    if (r.questions.length) { o.questions = r.questions; o.phase = 'questions'; render(); }
    else startRun();
  }

  async function startRun() {
    const o = state.opt;
    o.phase = 'running'; o.error = ''; o.progress = 'Starting…'; render();
    const answers = o.answers.filter(a => a && a.a && a.a.trim());
    const off = window.aim.onProgress(p => { o.progress = p.message; const s = main.querySelector('.status div:last-child'); if (s) s.textContent = p.message; });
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
    o.savedId = r.item.id; toast('Saved to library'); render();
  }

  async function runTest() {
    const o = state.opt;
    o.testing = true; o.error = ''; render();
    const r = await window.aim.test({ input: o.input, optimized: o.result.prompt });
    o.testing = false;
    if (!r.ok) { if (!r.cancelled) o.error = r.error; render(); return; }
    o.test = r; render();
  }

  // ---------- Library ----------
  async function renderLibrary() {
    const r = await window.aim.library.list();
    const root = h('div');
    root.append(h('h1', { text: 'Library' }), h('p', { class: 'sub', text: 'Saved on this computer only. You can bring in the export file from the web version of AIM Studio.' }));
    root.append(h('div', { class: 'row tight' },
      h('button', { class: 'btn ghost', onclick: async () => { const x = await window.aim.library.import(); if (!x.ok) toast(x.error); else if (!x.canceled) { toast('Imported ' + x.added + ', skipped ' + x.skipped); render(); } } }, 'Import from web app'),
      h('button', { class: 'btn ghost', onclick: async () => { const x = await window.aim.library.export(); if (!x.ok) toast(x.error); else if (!x.canceled) toast('Exported'); } }, 'Export')));
    const items = r.ok ? r.items : [];
    if (!items.length) root.append(h('div', { class: 'card', style: null }, h('p', { class: 'sub', text: 'Nothing saved yet. Optimize a prompt and press Save to library.' })));
    items.forEach(it => root.append(h('div', { class: 'card lib-item' },
      h('div', {}, h('h3', { text: it.title }), h('div', { class: 'meta' }, h('span', { class: 'chip', text: TARGET_LABELS[it.target] || it.target }), new Date(it.updated).toLocaleString())),
      h('div', { class: 'row tight' },
        h('button', { class: 'btn ghost', onclick: async () => { await window.aim.copy(it.prompt); toast('Copied'); } }, 'Copy'),
        h('button', { class: 'btn ghost', onclick: () => { Object.assign(state.opt, { input: it.input || '', title: it.title, target: TARGET_LABELS[it.target] ? it.target : 'generic', phase: 'done', result: { prompt: it.prompt, warnings: [], review: null, lint: { ok: true }, rounds: [], usage: { calls: 0, input: 0, output: 0 } }, savedId: it.id, test: null, error: '' }); setView('optimize'); } }, 'Open'),
        h('button', { class: 'btn danger', onclick: async () => { await window.aim.library.remove(it.id); render(); } }, 'Delete')),
      h('pre', { text: it.prompt }))));
    return root;
  }

  // ---------- Settings ----------
  function renderSettings() {
    const s = state.settings;
    const root = h('div');
    root.append(h('h1', { text: 'Settings' }), h('p', { class: 'sub', text: 'AIM Studio calls the model you choose directly from this computer. There is no AIM server. Your text goes to that provider and nowhere else. Using a paid provider costs money on your own account; Ollama runs on this PC and is free.' }));
    if (!state.secureStorage) root.append(h('div', { class: 'banner bad' }, 'Windows secure storage is not available, so API keys cannot be saved. Use Ollama, or fix secure storage and restart.'));
    const prov = h('select', { id: 'prov', onchange: async e => { const r = await window.aim.saveSettings({ provider: e.target.value }); if (r.ok) { state.settings = r.settings; footer(); render(); } } },
      Object.entries(state.providers).map(([k, v]) => h('option', { value: k, selected: k === s.provider }, v.label)));
    const p = state.providers[s.provider];
    const models = h('datalist', { id: 'model-list' });
    const model = h('input', { type: 'text', id: 'model', list: 'model-list', placeholder: 'Pick or type a model name', 'aria-label': 'Model' });
    model.value = s.models[s.provider] || '';
    const card = h('div', { class: 'card' },
      h('label', { for: 'prov' }, 'Provider'), prov, p.free ? h('div', { class: 'hint', text: p.free }) : null);
    if (p.needsKey || s.provider === 'custom') {
      const key = h('input', { type: 'password', id: 'key', placeholder: state.hasKey[s.provider] ? 'A key is saved. Type a new one to replace it.' : 'Paste your API key', autocomplete: 'off', 'aria-label': 'API key' });
      card.append(h('label', { for: 'key' }, 'API key'),
        h('div', { class: 'inline' }, key,
          h('button', { class: 'btn ghost', onclick: async () => { const r = await window.aim.setKey(s.provider, key.value); if (!r.ok) { toast(r.error); return; } key.value = ''; state.hasKey[s.provider] = r.hasKey; toast('Key saved'); render(); } }, 'Save key'),
          state.hasKey[s.provider] ? h('button', { class: 'btn danger', onclick: async () => { await window.aim.setKey(s.provider, ''); state.hasKey[s.provider] = false; toast('Key removed'); render(); } }, 'Remove') : null),
        p.keyUrl ? h('div', { class: 'row tight' }, h('button', { class: 'btn ghost', onclick: () => window.aim.openExternal(p.keyUrl) }, 'Get a free key')) : null,
        h('div', { class: 'hint', text: 'Stored encrypted with Windows. It never goes into the app window itself.' }));
    }
    if (s.provider === 'ollama' || s.provider === 'custom') {
      const url = h('input', { type: 'text', id: 'url', 'aria-label': 'Server address' });
      url.value = s.baseUrls[s.provider] || (p.baseUrl || '');
      url.addEventListener('change', async () => { const r = await window.aim.saveSettings({ baseUrls: { [s.provider]: url.value.trim() } }); if (r.ok) { state.settings = r.settings; toast('Saved'); } });
      card.append(h('label', { for: 'url', text: 'Server address' }), url, h('div', { class: 'hint', text: 'Ollama listens on http://localhost:11434/v1 by default. Anything not on this computer must use https://.' }));
    }
    const saveModel = async () => { const r = await window.aim.saveSettings({ models: { [s.provider]: model.value.trim() } }); if (r.ok) { state.settings = r.settings; footer(); toast('Model saved'); } };
    model.addEventListener('change', saveModel);
    card.append(h('label', { for: 'model', text: 'Model' }),
      h('div', { class: 'inline' }, model, models,
        h('button', { class: 'btn ghost', onclick: async e => { e.target.disabled = true; const r = await window.aim.listModels(); e.target.disabled = false; if (!r.ok) { toast(r.error); return; } models.replaceChildren(...r.models.map(m => h('option', { value: m }))); toast(r.models.length + ' models found. Click the box to pick one.'); } }, 'Find my models')),
      h('div', { class: 'hint', text: 'For the best rewrites use the strongest model you have. Weak models write weak prompts.' }));

    const rounds = h('input', { type: 'number', id: 'rounds', min: '0', max: '4', 'aria-label': 'Refinement rounds' });
    rounds.value = String(s.maxRounds);
    rounds.addEventListener('change', async () => { const r = await window.aim.saveSettings({ maxRounds: Number(rounds.value) }); if (r.ok) { state.settings = r.settings; rounds.value = String(r.settings.maxRounds); toast('Saved'); } });
    const mode = h('select', { id: 'mode', onchange: async e => { const r = await window.aim.saveSettings({ mode: e.target.value }); if (r.ok) state.settings = r.settings; } },
      h('option', { value: 'full', selected: s.mode === 'full' }, 'Thorough (as long as the task needs)'), h('option', { value: 'minimal', selected: s.mode === 'minimal' }, 'Short (only what changes the answer)'));
    root.append(card);
    if (s.provider === 'ollama') root.append(renderOllama());
    root.append(h('div', { class: 'card' },
      h('div', { class: 'row' }, h('div', {}, h('label', { for: 'rounds', text: 'Fix-it rounds (0 to 4)' }), rounds), h('div', {}, h('label', { for: 'mode', text: 'Style' }), mode)),
      h('div', { class: 'hint', text: 'Each round is one grading call plus one rewrite call. More rounds cost more and usually help less after the second.' })));
    return root;
  }

  function renderOllama() {
    const o = state.ollama;
    const card = h('div', { class: 'card', id: 'ollama-card' }, h('h3', { text: 'Free setup on this PC' }));
    if (!o) { card.append(h('div', { class: 'hint', text: 'Checking for Ollama…' })); window.aim.ollamaStatus().then(r => { state.ollama = r.ok ? r : { running: false, models: [], version: '' }; if (state.view === 'settings') render(); }); return card; }
    if (!o.running) {
      card.append(h('p', { class: 'sub', text: 'Ollama is not running. Install it once (free), open it, then press Check again. After that this screen can download a model for you.' }),
        h('div', { class: 'row tight' },
          h('button', { class: 'btn', onclick: () => window.aim.openExternal('https://ollama.com/download') }, 'Download Ollama'),
          h('button', { class: 'btn ghost', onclick: () => { state.ollama = null; render(); } }, 'Check again')));
      return card;
    }
    card.append(h('p', { class: 'meta' }, h('span', { class: 'chip good', text: 'Ollama ' + o.version + ' is running' }), h('span', { class: 'chip', text: o.models.length + ' model' + (o.models.length === 1 ? '' : 's') + ' installed' })));
    if (o.models.length) {
      card.append(h('div', { class: 'hint', text: 'Installed: ' + o.models.join(', ') + '. Type one of these in the Model box above.' }));
    }
    const input = h('input', { type: 'text', id: 'pull-name', placeholder: 'Model to download, for example ' + ((state.suggested[1] || {}).model || 'qwen2.5:7b'), 'aria-label': 'Model to download', disabled: Boolean(state.pull) });
    const btn = h('button', { class: 'btn', disabled: Boolean(state.pull), onclick: async () => {
      const name = input.value.trim(); if (!name) { toast('Type a model name first.'); return; }
      state.pull = { text: 'Starting…' }; render();
      const off = window.aim.onPullProgress(p => { state.pull = { text: p.status + (p.percent != null ? ' ' + p.percent + '%' : '') }; const e = document.getElementById('pull-status'); if (e) e.textContent = state.pull.text; });
      const r = await window.aim.ollamaPull(name);
      off(); state.pull = null;
      if (!r.ok) { if (!r.cancelled) toast(r.error); render(); return; }
      state.ollama = { running: true, version: r.version, models: r.models };
      const st = await window.aim.getSettings(); if (st.ok) state.settings = st.settings;
      toast('Downloaded ' + r.model); render();
    } }, 'Download model');
    card.append(...[h('label', { for: 'pull-name', text: 'Download a model' }), h('div', { class: 'inline' }, input, btn, state.pull ? h('button', { class: 'btn ghost', onclick: () => window.aim.cancel() }, 'Cancel') : null),
      state.pull ? h('div', { class: 'status', id: 'pull-status-row' }, h('div', { class: 'spin' }), h('div', { id: 'pull-status', text: state.pull.text })) : null,
      h('div', { class: 'hint' }, 'Suggestions: ' + state.suggested.map(x => x.model + ' (' + x.note + ')').join(' · ')),
      h('div', { class: 'hint', text: 'Small local models write weaker prompts than the big cloud ones. If results disappoint, try Groq or Gemini free tiers instead.' })].filter(Boolean));
    return card;
  }

  async function render() {
    footer();
    const view = state.view === 'library' ? await renderLibrary() : state.view === 'settings' ? renderSettings() : renderOptimize();
    const y = main.scrollTop;
    main.replaceChildren(view);
    main.scrollTop = y;
    if (state.view === 'optimize') { const i = $('#in'); if (i && state.opt.phase === 'idle' && !state.opt.input) i.focus(); }
  }

  document.querySelectorAll('.nav-btn').forEach(b => b.addEventListener('click', () => setView(b.dataset.view)));
  loadSettings().then(() => { if (!ready().ok) state.view = 'settings'; setView(state.view); });
})();
