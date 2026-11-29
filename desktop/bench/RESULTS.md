# Does the optimized prompt beat the original? (measured 2026-11-29)

Method: the real `src/pipeline.js` ran each task. The "model" was a live Claude agent answering each request file
(`scripts/bridge.mjs`), because no API key was available in the build environment. A fresh agent then answered the
original text and the optimized prompt separately; a third agent judged the two answers blind, in random order, using
the same judge prompt the app uses (`metaprompts.judge`). Same model family played optimizer, answerer and judge.

| Version | Tasks | Optimized won | Original won |
|---|---|---|---|
| v1 (hedge/unknowns/verify style) | truck, script, tailscale, resume, loan, email | 1 | 5 |
| v2 (restraint, 170-word cap) | logreg, plan, llm, trivial (never seen while tuning) | 4 | 0 |

v1 failed because the optimized prompts made answers padded: hedge tags, assumption lists, long question lists,
over-built code (2.3 to 2.7x longer answers). v2 was rewritten after that result and tested only on unseen tasks.

Limits: n=10 total, 4 for v2. The judge rubric ("free of padding") favours concision, and a model judging its own
family's answers has biases. This is encouraging, not proof. Run `node scripts/benchmark.mjs 3` with a real key and
your own tasks in `bench/tasks.json` for a larger real-provider measurement.
