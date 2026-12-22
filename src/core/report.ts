import fs from "node:fs";
import path from "node:path";
import type { RunSummary } from "./journal.js";
import type { JournalEntry, StepAction } from "./types.js";

function esc(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function toRelShotPath(runDir: string, absPath: string): string {
  if (!absPath) return "";
  const rel = path.relative(runDir, absPath).split(path.sep).join("/");
  return rel.startsWith(".") ? rel : `./${rel}`;
}

function formatAction(action: StepAction): string {
  switch (action.type) {
    case "click_marker":
      return `click btn_${action.marker}`;
    case "click":
      return `click (${action.x}, ${action.y})`;
    case "hover":
      return `hover (${action.x}, ${action.y})`;
    case "scroll":
      return `scroll ${action.dy}`;
    case "type":
      return `type "${action.text}"${action.marker ? ` -> btn_${action.marker}` : ""}`;
    case "press":
      return `press ${action.key}`;
    case "back":
      return "back";
    case "done":
      return action.reason ? `done (${action.reason})` : "done";
  }
}

export function generateHtmlReport(
  runDir: string,
  entries: JournalEntry[],
  summary: RunSummary
): string {
  const absDir = path.resolve(runDir);
  const reportPath = path.join(absDir, "report.html");

  const runStart = entries.find((e): e is Extract<JournalEntry, { event: "run_start" }> => e.event === "run_start");
  const latestEnds = new Map<string, Extract<JournalEntry, { event: "trial_end" }>>();
  const stepsByTrial = new Map<string, Extract<JournalEntry, { event: "step" }>[]>();

  for (const e of entries) {
    if (e.event === "trial_end") {
      latestEnds.set(e.trialKey, e);
    } else if (e.event === "step") {
      if (!stepsByTrial.has(e.trialKey)) stepsByTrial.set(e.trialKey, []);
      stepsByTrial.get(e.trialKey)!.push(e);
    }
  }

  const trials = [...latestEnds.values()].sort((a, b) => a.trialKey.localeCompare(b.trialKey));

  const variantRows = summary.variants
    .map(
      (v) => `
      <tr>
        <td><strong>${esc(v.variant)}</strong></td>
        <td>${v.passed}/${v.trials}</td>
        <td>
          <div class="bar-wrap"><div class="bar" style="width:${Math.min(100, v.passRate)}%"></div></div>
          <span>${v.passRate}%</span>
        </td>
        <td>${v.avgClicks}</td>
        <td>${v.avgModelMs} ms</td>
        <td>${v.errors}</td>
      </tr>`
    )
    .join("");

  const showVisions =
    summary.visions.length > 1 || (summary.visions.length === 1 && summary.visions[0].vision !== "20/20");
  const visionSection = showVisions
    ? `<h2>Vision Profiles</h2>
  <table>
    <thead><tr><th>Vision</th><th>Pass</th><th>Rate</th><th>Avg Clicks</th><th>Avg Model ms</th><th>Errors</th></tr></thead>
    <tbody>${summary.visions
      .map(
        (v) => `
      <tr>
        <td><strong class="mono">${esc(v.vision)}</strong></td>
        <td>${v.passed}/${v.trials}</td>
        <td>
          <div class="bar-wrap"><div class="bar" style="width:${Math.min(100, v.passRate)}%"></div></div>
          <span>${v.passRate}%</span>
        </td>
        <td>${v.avgClicks}</td>
        <td>${v.avgModelMs} ms</td>
        <td>${v.errors}</td>
      </tr>`
      )
      .join("")}</tbody>
  </table>`
    : "";

  const deltaBadge = summary.abDelta
    ? `<span class="badge ${summary.abDelta.deltaPct >= 0 ? "badge-ok" : "badge-warn"}">A/B Δ (${esc(summary.abDelta.from)} → ${esc(summary.abDelta.to)}): ${summary.abDelta.deltaPct >= 0 ? "+" : ""}${summary.abDelta.deltaPct}%</span>`
    : "";

  const taskCards = summary.tasks
    .map((t) => {
      const firstClickHtml = t.firstClicks
        .slice(0, 5)
        .map(
          (fc) => `
          <div class="dist-row">
            <span class="mono">${esc(fc.choice)}</span>
            <div class="bar-wrap"><div class="bar bar-blue" style="width:${Math.min(100, fc.pct)}%"></div></div>
            <span class="muted">${fc.pct}% (${fc.count})${fc.label ? ` — ${esc(fc.label)}` : ""}</span>
          </div>`
        )
        .join("");

      const cpHtml = t.checkpoints?.length
        ? `<div class="subhead">Funnel Checkpoints</div>` +
          t.checkpoints
            .map(
              (cp) => `
              <div class="dist-row">
                <span class="mono">${esc(cp.id)}</span>
                <div class="bar-wrap"><div class="bar" style="width:${Math.min(100, cp.pct)}%"></div></div>
                <span class="muted">${cp.hit}/${cp.total} (${cp.pct}%)</span>
              </div>`
            )
            .join("")
        : "";

      return `
      <div class="card">
        <div class="card-head">
          <div>
            <strong>${esc(t.taskId)}</strong>
            <div class="muted">${esc(t.goal)}</div>
          </div>
          <span class="pill ${t.passRate >= 80 ? "pill-ok" : t.passRate >= 40 ? "pill-mid" : "pill-bad"}">${t.passed}/${t.trials} (${t.passRate}%)</span>
        </div>
        ${firstClickHtml ? `<div class="subhead">First Click Distribution</div>${firstClickHtml}` : ""}
        ${cpHtml}
      </div>`;
    })
    .join("");

  const trialHtml = trials
    .map((t) => {
      const statusClass = t.error ? "pill-bad" : t.passed ? "pill-ok" : "pill-mid";
      const statusLabel = t.error ? "ERROR" : t.passed ? "PASS" : "FAIL";
      const steps = (stepsByTrial.get(t.trialKey) ?? []).sort((a, b) => a.step - b.step);
      const stepCards = steps
        .map((s) => {
          const rel = toRelShotPath(absDir, s.screenshotPath);
          const conf = s.confidence !== null ? `${(s.confidence * 100).toFixed(0)}%` : "n/a";
          return `
          <figure class="shot-card">
            ${rel ? `<a href="${esc(rel)}" target="_blank"><img src="${esc(rel)}" alt="Step ${s.step + 1}" loading="lazy"/></a>` : ""}
            <figcaption>
              <div><strong>Step ${s.step + 1}:</strong> <span class="mono">${esc(formatAction(s.action))}</span></div>
              ${s.clickedLabel ? `<div class="muted">Label (judge): ${esc(s.clickedLabel)}</div>` : ""}
              <div class="muted">conf ${esc(conf)} · ${s.ms}ms ${s.hit ? "· HIT" : ""}</div>
            </figcaption>
          </figure>`;
        })
        .join("");
      const finalRel = toRelShotPath(absDir, t.finalScreenshotPath);
      const finalCard = finalRel
        ? `<figure class="shot-card shot-final">
            <a href="${esc(finalRel)}" target="_blank"><img src="${esc(finalRel)}" alt="Final landing screen" loading="lazy"/></a>
            <figcaption><strong>Final screen</strong> · ${esc(statusLabel)}</figcaption>
          </figure>`
        : "";
      const cpNote = t.checkpointsHit?.length
        ? `<div class="muted">Checkpoints hit: <span class="mono">${esc(t.checkpointsHit.join(" → "))}</span></div>`
        : "";

      return `
      <details class="trial">
        <summary>
          <span class="pill ${statusClass}">${statusLabel}</span>
          <strong>${esc(t.variant)}</strong> · ${esc(t.persona)}${t.vision && t.vision !== "20/20" ? ` · <span class="badge mono">${esc(t.vision)}</span>` : ""} · run ${t.runIndex} · <span class="mono">${esc(t.taskId)}</span>
          <span class="muted">${t.clicks} click(s) · ${t.steps} step(s) · ${t.totalModelMs}ms</span>
        </summary>
        <div class="trial-body">
          <div class="muted">Goal: ${esc(t.goal)}</div>
          ${cpNote}
          ${t.error ? `<div class="err-box">${esc(t.error)}</div>` : ""}
          <div class="filmstrip">${stepCards}${finalCard}</div>
        </div>
      </details>`;
    })
    .join("");

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>user-stampede report — ${esc(summary.runId)}</title>
<style>
  :root { color-scheme: light; --bg:#f8fafc; --card:#fff; --ink:#0f172a; --muted:#64748b; --line:#e2e8f0; --ok:#15803d; --ok-bg:#dcfce7; --mid:#b45309; --mid-bg:#fef3c7; --bad:#b91c1c; --bad-bg:#fee2e2; --blue:#2563eb; }
  * { box-sizing: border-box; }
  body { margin:0; font:14px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; background:var(--bg); color:var(--ink); }
  main { max-width:1180px; margin:0 auto; padding:28px 20px 60px; }
  h1 { margin:0 0 6px; font-size:24px; letter-spacing:-0.02em; }
  h2 { margin:28px 0 12px; font-size:16px; }
  .muted { color:var(--muted); font-size:12.5px; }
  .mono { font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:12px; }
  .meta { display:flex; flex-wrap:wrap; gap:10px; align-items:center; margin-bottom:20px; }
  .badge { display:inline-block; padding:3px 9px; border-radius:999px; font-size:12px; font-weight:600; background:#e2e8f0; }
  .badge-ok { background:var(--ok-bg); color:var(--ok); }
  .badge-warn { background:var(--mid-bg); color:var(--mid); }
  .kpis { display:grid; grid-template-columns:repeat(auto-fit,minmax(160px,1fr)); gap:12px; margin-bottom:20px; }
  .kpi { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:14px 16px; }
  .kpi .val { font-size:24px; font-weight:700; margin-top:2px; }
  table { width:100%; border-collapse:collapse; background:var(--card); border:1px solid var(--line); border-radius:10px; overflow:hidden; }
  th, td { padding:10px 12px; text-align:left; border-bottom:1px solid var(--line); }
  th { font-size:12px; text-transform:uppercase; letter-spacing:0.04em; color:var(--muted); background:#f1f5f9; }
  tr:last-child td { border-bottom:none; }
  .bar-wrap { display:inline-block; width:110px; height:8px; background:#e2e8f0; border-radius:999px; vertical-align:middle; margin-right:8px; overflow:hidden; }
  .bar { height:100%; background:var(--ok); }
  .bar-blue { background:var(--blue); }
  .card { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:16px; margin-bottom:12px; }
  .card-head { display:flex; justify-content:space-between; align-items:flex-start; gap:12px; }
  .subhead { font-size:11.5px; text-transform:uppercase; letter-spacing:0.05em; color:var(--muted); margin:12px 0 6px; font-weight:600; }
  .dist-row { display:flex; align-items:center; gap:10px; margin:4px 0; flex-wrap:wrap; }
  .pill { display:inline-block; padding:2px 8px; border-radius:999px; font-size:11px; font-weight:700; white-space:nowrap; }
  .pill-ok { background:var(--ok-bg); color:var(--ok); }
  .pill-mid { background:var(--mid-bg); color:var(--mid); }
  .pill-bad { background:var(--bad-bg); color:var(--bad); }
  details.trial { background:var(--card); border:1px solid var(--line); border-radius:10px; margin-bottom:10px; }
  details.trial summary { cursor:pointer; padding:11px 14px; display:flex; flex-wrap:wrap; gap:8px; align-items:center; list-style:none; }
  .trial-body { padding:0 14px 14px; border-top:1px solid var(--line); }
  .err-box { margin-top:8px; padding:8px 10px; background:var(--bad-bg); color:var(--bad); border-radius:6px; font-size:12px; }
  .filmstrip { display:grid; grid-template-columns:repeat(auto-fill,minmax(240px,1fr)); gap:12px; margin-top:12px; }
  .shot-card { margin:0; border:1px solid var(--line); border-radius:8px; overflow:hidden; background:#f8fafc; }
  .shot-card img { width:100%; display:block; background:#fff; }
  .shot-card figcaption { padding:8px 10px; font-size:12px; }
  .shot-final { border-color:#94a3b8; }
</style>
</head>
<body>
<main>
  <h1>user-stampede report</h1>
  <div class="meta">
    <span class="badge mono">${esc(summary.runId)}</span>
    ${runStart ? `<span class="badge">scenario: ${esc(runStart.scenario)}</span><span class="badge">mode: ${esc(runStart.mode)}</span>` : ""}
    ${runStart?.modelName ? `<span class="badge">model: ${esc(runStart.modelName)}</span>` : ""}
    ${deltaBadge}
  </div>

  <div class="kpis">
    <div class="kpi"><div class="muted">Pass Rate</div><div class="val">${summary.passRate}%</div><div class="muted">${summary.passed} of ${summary.totalTrials} trials</div></div>
    <div class="kpi"><div class="muted">Avg Clicks</div><div class="val">${summary.avgClicks}</div></div>
    <div class="kpi"><div class="muted">Avg Model Time</div><div class="val">${summary.avgModelMs} ms</div></div>
    <div class="kpi"><div class="muted">Errors</div><div class="val">${summary.errors}</div></div>
  </div>

  <h2>Variants</h2>
  <table>
    <thead><tr><th>Variant</th><th>Pass</th><th>Rate</th><th>Avg Clicks</th><th>Avg Model ms</th><th>Errors</th></tr></thead>
    <tbody>${variantRows || `<tr><td colspan="6" class="muted">No trials recorded.</td></tr>`}</tbody>
  </table>
  ${visionSection}

  <h2>Tasks &amp; Funnel Checkpoints</h2>
  ${taskCards || `<p class="muted">No task summaries recorded.</p>`}

  <h2>Trial Filmstrips (${trials.length})</h2>
  <p class="muted">Click any trial to inspect the blind screenshots the model saw, the action it chose, and the final landing screen.</p>
  ${trialHtml}
</main>
</body>
</html>
`;

  fs.mkdirSync(absDir, { recursive: true });
  fs.writeFileSync(reportPath, html, "utf8");
  return reportPath;
}
