# AIM Studio for Windows

A local desktop app that **uses an AI model to rewrite your prompt** instead of pasting your inputs into a template.

## What it does differently from the web version

| Step | What happens |
|---|---|
| 1. Diagnose | A model reads your rough request, lists the facts you gave, and decides what is missing. |
| 2. Ask | It asks at most three questions, and only if the answer would change the result. You can skip them. |
| 3. Draft | A model writes the prompt in the layout the target model likes (Claude: XML tags; ChatGPT: Markdown sections; Grok: compact). |
| 4. Critique | A second call grades the draft on six criteria and lists concrete fixes. |
| 5. Refine | The fixes are applied. Repeats up to your chosen number of rounds. |
| 6. Check | Plain code (no model) confirms every number, name, quote, file name and URL you typed is still present, that tags are balanced, and that no `[insert…]` placeholders remain. A failing candidate is never preferred over a passing one. |
| 7. Test (optional) | Runs your original text and the optimized prompt, then a judge compares the two answers without knowing which is which. |

The web app is unchanged. This is a separate app in `desktop/`.

## Use it

1. Download the installer or portable `.exe` from the **Releases** page (or the build artifact from **Actions → Build Windows desktop app**).
2. Windows SmartScreen will warn because the app is not code-signed. Choose **More info → Run anyway**.
3. Open **Settings** and pick one of the free options:
   - **Ollama (free, runs on your PC, no account):** press *Download Ollama*, install and open it, press *Check again*, then type a model name (for example `qwen2.5:7b`) and press *Download model*. The app shows the download progress and selects the model. Small local models write weaker prompts than big cloud ones, and a 7B to 8B model wants about 8 GB of RAM.
   - **Groq, Google Gemini, OpenRouter (free tiers, free key, no card as far as their docs state):** press *Get a free key*, paste it, press *Find my models*, pick one. Free tiers have request limits: OpenRouter's `:free` models allow 20 requests a minute and 50 a day (one optimization uses 3 to 7 requests, so set *Fix-it rounds* to 0 or 1 to stretch it). If a limit is hit, the app retries twice, then tells you in plain words.
   - Anthropic, OpenAI and xAI are paid and need your own key.
4. Optimize → Save to library. **Library → Import from web app** accepts the export file from the web version.

## Privacy and security

- Calls go straight from the app to the provider you choose. There is no AIM server.
- API keys are encrypted with Windows (Electron `safeStorage`) and live only in the main process. The window cannot read them.
- The window has no Node access, a strict Content Security Policy and no network permission. All provider calls happen in the main process.
- Library and settings are plain files in `%APPDATA%\AIM Studio`.

## Develop

```
cd desktop
npm install
npm test            # unit tests, no network
npm start           # run the app
npm run dist        # build installer + portable (best done on Windows)
npm run pack        # unpacked folder only
xvfb-run -a node scripts/e2e.mjs   # Linux: drives the real app against a fake model server (needs Playwright)
```

## Honest limits

- The benefit of model-driven rewriting over the old templates is **not yet measured**. Use the Test button on your own tasks and run it several times before trusting one verdict.
- The self-grade is a model grading its own work. Only the facts check is deterministic.
- Provider calls were verified against vendors' published API shapes and with a fake server, not with live keys.
- Not code-signed, no auto-update, Windows x64 only.
