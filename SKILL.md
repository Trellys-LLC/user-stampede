---
name: user-stampede
description: Run pure vision-only blind usability tests on live web apps (zero DOM/ARIA leaked to the model) using screenshots with numbered stickers or a coordinate ruler, optional eyesight/color-blindness filters, A/B variants, and funnel checkpoints. Use after changing navigation, icons, layouts, forms, onboarding/checkout flows, or mobile UI.
---

# user-stampede — Blind Vision-Only Usability Testing

Test whether a real first-time user can actually figure out your UI **without reading HTML, selectors, or `aria-label` attributes**.

## When to use
- After changing navigation menus, sidebars, icons, buttons, forms, search, onboarding, or mobile layouts.
- When comparing two UI variants (e.g., icon-only vs. labeled nav) or checking readability for older eyes or color-blind users.
- Skip on backend-only, API, or database changes with no UI impact.

## Golden rule (stay truly blind)
While acting as the blind tester, **never inspect DOM HTML, source templates, selectors, `aria-label`s, or page URLs**. Look **only** at the screenshot file paths returned by `user-stampede`.

Requires Node.js >= 22 and any Chromium-based browser (Chrome, Brave, Edge, Arc, or Chromium — auto-detected, or set `CHROME_PATH`). No Playwright needed.

## Mode 1: Agent-driven blind walkthrough (zero model setup)
Drive the browser step by step and view each returned screenshot path directly:

```bash
CMD="npx github:Trellys-LLC/user-stampede"

# Start a session (--mode ruler for x,y human walkthrough, or --mode markers for numbered stickers)
$CMD browser start --url http://localhost:3000 --mode ruler
# Optional flags: --mobile (390x844 touch), --vision age-60|protanopia|..., --auth ./auth.json, --hide "#dev-bar"

# Interact blindly using only the screenshot
$CMD browser shot --ruler            # or --markers (add --vision age-60 to switch eyesight live)
$CMD browser hover 120 240
$CMD browser click 120 240           # or: click --marker 3
$CMD browser type "test@example.com" --marker 1
$CMD browser press Enter
$CMD browser back
$CMD browser scroll 400

# Save login cookies once for authenticated apps (no custom auth plugin needed)
$CMD browser save-state ./auth.json

# Always stop when done (idle sessions auto-reap after 30 min)
$CMD browser stop
```

Every `browser` command prints versioned JSON (`"v": 1`) with `screenshot` (absolute path) and zero URL/DOM leakage.

## Mode 2: Fast batch sweep (menu trees, flows, A/B, eyesight)
Use any `systemone` endpoint (e.g., local `LiquidAI/d1-2B` or `clef-2`) or any `openai`-compatible vision endpoint (e.g., Ollama). There is no hardcoded default model.

```bash
CMD="npx github:Trellys-LLC/user-stampede"

# 1. Smoke-test your model endpoint before running a sweep
$CMD doctor --model-url http://127.0.0.1:8787 --protocol systemone

# 2. Run a scenario (icon-clarity | first-click | menu-tree | full-walk | flow | ./custom.mjs)
$CMD run stampede.yaml --scenario first-click --variants icons,labeled --runs 5
$CMD run stampede.yaml --scenario flow --mobile
$CMD run stampede.yaml --scenario first-click --vision 20/20,age-40,age-50,age-60

# 3. Spot-check saved final landing screenshots
$CMD verify runs/<run-id> --sample 5
```

Vision profiles: `20/20`, `age-40` (`20/30`), `age-50` (`20/40`), `age-60` (`20/60`), `age-70` (`20/80` / `low-vision`), `blurred`, `protanopia`, `deuteranopia`, `tritanopia`, `achromatopsia`.

## What to report back
- Pass/fail per task (plus A/B delta or eyesight drop-off table if run).
- Any wrong turns, hovers, dead-end `back` recoveries, or funnel checkpoint drop-offs.
- Path to `runs/<run-id>/report.html` and key screenshot evidence.
