# user-stampede

**Vision-only blind usability testing for web apps.**

Most AI browser testers read HTML, selectors, and `aria-label` attributes — which lets smart models "cheat" by reading hidden labels that real humans cannot see. **`user-stampede`** forces AI personas to navigate **solely by looking at screenshots**, using either:

1. **Numbered Stickers** (`--mode markers`): Red badges (`1..N`) stamped over clickable controls with zero text/DOM/ARIA sent to the model. Works with fast vision decision models (multiple-choice picks in ~0.3s/step + click probability heatmaps).
2. **Graph-Paper Ruler** (`--mode ruler`): A pixel ruler wrapped around the top and left edges of the screenshot. Works with any vision LLM or coding agent for human-like blind walkthroughs (`hover x,y`, `click x,y`, `scroll`).

Local-first, model-agnostic, and zero hardcoded default models. Bring your own AI agent, local model, or API endpoint.

> **Transparency note (how blind scoring works):** The AI agent and custom scenario code **never** receive DOM HTML, button text, `aria-label`s, selectors, or the current URL — only screenshots. The local **judge** reads the URL or `selectorVisible` rule *after* each click to record pass/fail, and every trial saves its final landing screenshot so you can spot-check results yourself with `user-stampede verify`.

---

## Install

Requires Node.js >= 22 (uses built-in `WebSocket`) and any installed Chromium-based browser (Chrome, Brave, Edge, Arc, or Chromium — auto-detected, or set `CHROME_PATH`). **No Playwright, no Puppeteer, no 300MB browser downloads.**

Run directly from GitHub today (no npm publish needed):

```bash
npx github:Trellys-LLC/user-stampede browser start --url http://localhost:3000
```

Or install globally from GitHub:

```bash
npm install -g github:Trellys-LLC/user-stampede
```

*(Once published to npm, `npx user-stampede` and `npm install -g user-stampede` will work directly too.)*

---

## 10-Second Quickstart (No Model Setup, Zero Config)

Drive a blind browser step-by-step from any terminal or AI coding agent:

```bash
# Start a blind session (returns JSON with v: 1 and screenshot path)
npx user-stampede browser start --url https://example.com

# Take a screenshot with red numbered stickers or a pixel ruler
npx user-stampede browser shot --markers
npx user-stampede browser shot --ruler

# Interact blindly (navigation + form inputs)
npx user-stampede browser click --marker 1
npx user-stampede browser hover 120 240
npx user-stampede browser click 120 240
npx user-stampede browser type "test@example.com" --marker 2
npx user-stampede browser press Enter
npx user-stampede browser back
npx user-stampede browser scroll 400

# Mobile touch viewport (390x844) or attach to an already-running Chrome via CDP
npx user-stampede browser start --url https://example.com --mobile
npx user-stampede browser start --url https://example.com --cdp-url http://127.0.0.1:9222

# Save login cookies once (for authenticated apps — no custom auth plugin needed)
npx user-stampede browser save-state ./auth.json

# Manage sessions
npx user-stampede browser list
npx user-stampede browser stop
npx user-stampede browser clean --all
```

Every `browser` command outputs versioned JSON (`"v": 1`) to stdout with no URL, DOM, or label leakage. Idle sessions automatically reap after 30 minutes so crashed agents don't leak Chromium processes.

---

## Batch Usability Sweeps (`run`)

Create a starter config:

```bash
npx user-stampede init
```

Verify your chosen model endpoint before launching a sweep:

```bash
npx user-stampede doctor --model-url http://127.0.0.1:8787 --protocol systemone
```

Run built-in scenarios (covering both **menu-tree IA tests** and **full interactive UI flows**):

| Scenario | What it tests | Default steps | Controls |
|---|---|---|---|
| `icon-clarity` | Cold icon recognition | `1` | Clickable controls (no hover) |
| `first-click` | Cold first-click odds & heatmap | `1` | Clickable controls (no hover) |
| `menu-tree` | Navigation / sidebar / IA tree only | `4` | `nav` / `aside` / `[role="menuitem"]` + `back` |
| `full-walk` | Multi-step blind exploration across the UI | `6` | All clickable controls + `hover` + `back` |
| `flow` | Full UI funnels (signup, search, checkout, modals) | `12` | Links, buttons, inputs, textareas, selects + `type` + `press` + `hover` + `back` |

```bash
# Menu-tree / first-click IA tests
npx user-stampede run stampede.yaml --scenario icon-clarity --model-url http://127.0.0.1:8787 --protocol systemone
npx user-stampede run stampede.yaml --scenario first-click  --model-url http://127.0.0.1:8787 --protocol systemone
npx user-stampede run stampede.yaml --scenario menu-tree    --model-url http://127.0.0.1:8787 --protocol systemone

# Full interactive UI flow (with funnel checkpoints + form typing)
npx user-stampede run examples/stampede-flow.yaml --scenario flow --model-url http://127.0.0.1:11434/v1 --model llava --protocol openai

# Mobile touch emulation (390x844) or attach to existing Chrome
npx user-stampede run examples/stampede-flow.yaml --scenario flow --mobile
npx user-stampede run stampede.yaml --scenario first-click --cdp-url http://127.0.0.1:9222

# Simulate eyesight acuity & color blindness (stickers and ruler stay crisp on top!)
# Profiles: 20/20, age-40, age-50, age-60, age-70, blurred, protanopia, deuteranopia, tritanopia, achromatopsia
npx user-stampede run stampede.yaml --scenario first-click --vision 20/20,age-40,age-50,age-60
npx user-stampede browser start --url http://localhost:3000 --vision age-60
npx user-stampede browser shot --vision protanopia

# A/B compare two UI variants (isolated incognito context per trial)
npx user-stampede run stampede.yaml --scenario first-click --variants icons,labeled

# Monte Carlo repeat sweep (for statistical pass & first-click rates)
npx user-stampede run stampede.yaml --scenario first-click --runs 20

# Resume an interrupted run (skips completed trials from journal.jsonl)
npx user-stampede run stampede.yaml --scenario first-click --resume runs/<run-id>
```

Every `run` writes three artifacts in `runs/<run-id>/`:
- `report.html` — self-contained visual report (A/B deltas, funnel drop-off bars, first-click distributions, expandable step-by-step screenshot filmstrips; skip with `--no-report`).
- `journal.jsonl` — append-only, resumable event log (`v: 1`).
- `screenshots/` — every blind shot plus every trial's final landing screen for `user-stampede verify`.

Spot-check saved evidence screenshots for any run:

```bash
npx user-stampede verify runs/<run-id> --sample 5
```

### Custom Scenarios

Built-ins (`icon-clarity`, `first-click`, `menu-tree`, `full-walk`, `flow`) are just config presets. Add custom presets under `scenarios:` in YAML, or pass a `.mjs`/`.js` file exporting `run(ctx)` (see [examples/custom-scenario.mjs](examples/custom-scenario.mjs)). The `ctx.browser` object is intentionally restricted — it never exposes the raw CDP session or DOM.

---

## Using Any Model

`user-stampede` ships with **no default model or provider URL**. Choose whatever works for you:

| Option | Protocol | Example |
|---|---|---|
| Your own AI agent (Claude, Gemini, Codex, etc.) | CLI | Drive `user-stampede browser ...` directly — zero model config |
| Local `LiquidAI/d1-2B` (`lfm3_vl`, free on Apple Silicon/CUDA) | `systemone` | `python examples/local_d1_server.py --model LiquidAI/d1-2B --port 8787` then `--model-url http://127.0.0.1:8787/v1/systemone` |
| Ollama / vLLM / LM Studio / any OpenAI-compatible vision chat | `openai` | `--model-url http://127.0.0.1:11434/v1 --model <vision-model>` |
| Lunaroute `clef-2` (or any hosted `systemone` endpoint) | `systemone` | `--model-url https://gw.lunaroute.com/v1/systemone --model clef-2 --api-key-env LUNAROUTE_API_KEY` |

---

## Benchmark Reference (Dec 21, 2026)

Reference results from a 10-task blind navigation benchmark comparing an icon-only sidebar rail against a labeled rail (for choosing a model — `user-stampede` does not default to any of them):

| Model | Runs On | Icon-Only | Labeled | Time (10 tasks) | Cost | Notes |
|---|---|---:|---:|---:|---|---|
| Local `LiquidAI/d1-2B` (`lfm3_vl`) | Apple Silicon MPS | `2 / 10` | `6 / 10` | `12.5s` / `10.5s` | `$0.00` | Brutal Day-1 stress tester; great for repeated local sweeps |
| `clef-2` | Lunaroute (`systemone`) | — | `9 / 10` | `6.5s` (labeled) | Pennies | Fast precision scorer + clean first-click probabilities |
| `deepseek-4.1-flash` | Vision chat (`openai`) | — | `7 / 10` | `38.4s` (labeled) | Low | Occasional JSON parse drops |
| `pplx-decider-v1.3` | Decision (`systemone`) | — | `5 / 10` | `48.6s` (labeled) | Low | Slower than `clef-2` |
| Frontier Vision Agent | Ruler walkthrough | `10 / 10` (10 wrong turns) | `10 / 10` (3 wrong turns) | ~2–3 min | Low | Richest qualitative friction logs |

---

## Library API

```ts
import { loadConfig, runStampede, BlindBrowser, createModelClient, doctorCheck } from "user-stampede";

const config = loadConfig("./stampede.yaml");
const result = await runStampede({
  config,
  scenario: "first-click",
  variants: ["icons", "labeled"],
  runs: 5,
});
console.log(result.summary);
```

---

## Using with AI Coding Agents

Drop [SKILL.md](./SKILL.md) into your repo's `.claude/skills/user-stampede/` (or `.agents/skills/user-stampede/`) — or reference it from your `CLAUDE.md` / `AGENTS.md` / workflow runner — so agents run blind usability checks automatically after UI changes instead of cheating with DOM/ARIA reads.

---

## License

MIT
