import fs from "node:fs";
import path from "node:path";
import type { JournalEntry } from "./types.js";

export interface JournalWriter {
  readonly runDir: string;
  readonly journalPath: string;
  readonly screenshotsDir: string;
  append(entry: JournalEntry): void;
}

export interface VariantSummary {
  variant: string;
  trials: number;
  passed: number;
  passRate: number;
  avgClicks: number;
  avgModelMs: number;
  errors: number;
}

export interface VisionSummary {
  vision: string;
  trials: number;
  passed: number;
  passRate: number;
  avgClicks: number;
  avgModelMs: number;
  errors: number;
}

export interface FirstClickDistributionItem {
  choice: string;
  count: number;
  pct: number;
  label?: string;
}

export interface CheckpointSummary {
  id: string;
  hit: number;
  total: number;
  pct: number;
}

export interface TaskSummary {
  taskId: string;
  goal: string;
  trials: number;
  passed: number;
  passRate: number;
  avgClicks: number;
  firstClicks: FirstClickDistributionItem[];
  checkpoints?: CheckpointSummary[];
}

export interface RunSummary {
  runId: string;
  totalTrials: number;
  passed: number;
  passRate: number;
  avgClicks: number;
  avgModelMs: number;
  errors: number;
  variants: VariantSummary[];
  visions: VisionSummary[];
  tasks: TaskSummary[];
  abDelta?: { from: string; to: string; deltaPct: number };
}

export interface VerifyTrialSample {
  trialKey: string;
  variant: string;
  persona: string;
  taskId: string;
  goal: string;
  passed: boolean;
  clicks: number;
  steps: number;
  finalScreenshotPath: string;
  error?: string;
}

export function createJournal(runDir: string): JournalWriter {
  const absDir = path.resolve(runDir);
  const screenshotsDir = path.join(absDir, "screenshots");
  const journalPath = path.join(absDir, "journal.jsonl");
  fs.mkdirSync(screenshotsDir, { recursive: true });
  return {
    runDir: absDir,
    journalPath,
    screenshotsDir,
    append(entry: JournalEntry): void {
      fs.appendFileSync(journalPath, `${JSON.stringify(entry)}\n`, "utf8");
    },
  };
}

export function readJournal(journalPath: string): JournalEntry[] {
  if (!fs.existsSync(journalPath)) return [];
  const raw = fs.readFileSync(journalPath, "utf8");
  const lines = raw.split(/\r?\n/);
  const entries: JournalEntry[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      entries.push(JSON.parse(line) as JournalEntry);
    } catch {
      // Tolerate a partially written trailing line after a crash
      if (i < lines.length - 1) {
        throw new Error(`Corrupted journal line ${i + 1} in ${journalPath}`);
      }
    }
  }
  return entries;
}

export function makeTrialKey(
  variant: string,
  persona: string,
  runIndex: number,
  taskId: string,
  vision?: string
): string {
  const base = `${variant}|${persona}|${runIndex}|${taskId}`;
  return vision && vision !== "20/20" ? `${base}|${vision}` : base;
}

export function completedTrialKeys(entries: JournalEntry[]): Set<string> {
  const done = new Set<string>();
  for (const e of entries) {
    if (e.event === "trial_end" && !e.error) {
      done.add(e.trialKey);
    }
  }
  return done;
}

function pct(part: number, total: number): number {
  if (total === 0) return 0;
  return Number(((part / total) * 100).toFixed(1));
}

export function summarizeJournal(entries: JournalEntry[]): RunSummary {
  const runStart = entries.find((e) => e.event === "run_start");
  const runId = runStart && runStart.event === "run_start" ? runStart.runId : "unknown";

  // Keep the latest trial_end per trialKey so resumed retries supersede failed attempts
  const latestEnd = new Map<string, Extract<JournalEntry, { event: "trial_end" }>>();
  const firstStep = new Map<string, Extract<JournalEntry, { event: "step" }>>();

  for (const e of entries) {
    if (e.event === "trial_end") {
      latestEnd.set(e.trialKey, e);
    } else if (e.event === "step" && e.step === 0) {
      firstStep.set(e.trialKey, e);
    }
  }

  const finals = [...latestEnd.values()];
  const totalTrials = finals.length;
  const passed = finals.filter((f) => f.passed).length;
  const errors = finals.filter((f) => Boolean(f.error)).length;
  const totalClicks = finals.reduce((acc, f) => acc + f.clicks, 0);
  const totalMs = finals.reduce((acc, f) => acc + f.totalModelMs, 0);

  const byVariant = new Map<string, Extract<JournalEntry, { event: "trial_end" }>[]>();
  const byVision = new Map<string, Extract<JournalEntry, { event: "trial_end" }>[]>();
  const byTask = new Map<string, Extract<JournalEntry, { event: "trial_end" }>[]>();
  for (const f of finals) {
    if (!byVariant.has(f.variant)) byVariant.set(f.variant, []);
    byVariant.get(f.variant)!.push(f);
    const vKey = f.vision || "20/20";
    if (!byVision.has(vKey)) byVision.set(vKey, []);
    byVision.get(vKey)!.push(f);
    if (!byTask.has(f.taskId)) byTask.set(f.taskId, []);
    byTask.get(f.taskId)!.push(f);
  }

  const visions: VisionSummary[] = [...byVision.entries()].map(([vision, list]) => {
    const vPassed = list.filter((x) => x.passed).length;
    const vErrors = list.filter((x) => Boolean(x.error)).length;
    const vClicks = list.reduce((a, x) => a + x.clicks, 0);
    const vMs = list.reduce((a, x) => a + x.totalModelMs, 0);
    return {
      vision,
      trials: list.length,
      passed: vPassed,
      passRate: pct(vPassed, list.length),
      avgClicks: list.length ? Number((vClicks / list.length).toFixed(2)) : 0,
      avgModelMs: list.length ? Math.round(vMs / list.length) : 0,
      errors: vErrors,
    };
  });

  const variants: VariantSummary[] = [...byVariant.entries()].map(([variant, list]) => {
    const vPassed = list.filter((x) => x.passed).length;
    const vErrors = list.filter((x) => Boolean(x.error)).length;
    const vClicks = list.reduce((a, x) => a + x.clicks, 0);
    const vMs = list.reduce((a, x) => a + x.totalModelMs, 0);
    return {
      variant,
      trials: list.length,
      passed: vPassed,
      passRate: pct(vPassed, list.length),
      avgClicks: list.length ? Number((vClicks / list.length).toFixed(2)) : 0,
      avgModelMs: list.length ? Math.round(vMs / list.length) : 0,
      errors: vErrors,
    };
  });

  const tasks: TaskSummary[] = [...byTask.entries()].map(([taskId, list]) => {
    const tPassed = list.filter((x) => x.passed).length;
    const tClicks = list.reduce((a, x) => a + x.clicks, 0);
    const dist = new Map<string, { count: number; label?: string }>();
    for (const f of list) {
      const s = firstStep.get(f.trialKey);
      if (!s) continue;
      let key: string;
      if (s.action.type === "click_marker") key = `btn_${s.action.marker}`;
      else if (s.action.type === "click") key = `(${s.action.x},${s.action.y})`;
      else if (s.action.type === "type") key = s.action.marker ? `type(btn_${s.action.marker})` : "type";
      else if (s.action.type === "press") key = `press(${s.action.key})`;
      else key = s.action.type;
      const cur = dist.get(key) ?? { count: 0, label: s.clickedLabel };
      cur.count += 1;
      if (!cur.label && s.clickedLabel) cur.label = s.clickedLabel;
      dist.set(key, cur);
    }
    const firstClicks: FirstClickDistributionItem[] = [...dist.entries()]
      .sort((a, b) => b[1].count - a[1].count)
      .map(([choice, info]) => ({
        choice,
        count: info.count,
        pct: pct(info.count, list.length),
        ...(info.label ? { label: info.label } : {}),
      }));

    const cpOrder: string[] = [];
    const cpCounts = new Map<string, number>();
    for (const f of list) {
      for (const cpId of f.checkpointsHit ?? []) {
        if (!cpCounts.has(cpId)) {
          cpCounts.set(cpId, 0);
          cpOrder.push(cpId);
        }
        cpCounts.set(cpId, (cpCounts.get(cpId) ?? 0) + 1);
      }
    }
    const checkpoints: CheckpointSummary[] | undefined =
      cpOrder.length > 0
        ? cpOrder.map((id) => {
            const hit = cpCounts.get(id) ?? 0;
            return { id, hit, total: list.length, pct: pct(hit, list.length) };
          })
        : undefined;

    return {
      taskId,
      goal: list[0].goal,
      trials: list.length,
      passed: tPassed,
      passRate: pct(tPassed, list.length),
      avgClicks: list.length ? Number((tClicks / list.length).toFixed(2)) : 0,
      firstClicks,
      ...(checkpoints ? { checkpoints } : {}),
    };
  });

  let abDelta: RunSummary["abDelta"];
  if (variants.length >= 2) {
    const from = variants[0];
    const to = variants[1];
    abDelta = {
      from: from.variant,
      to: to.variant,
      deltaPct: Number((to.passRate - from.passRate).toFixed(1)),
    };
  }

  return {
    runId,
    totalTrials,
    passed,
    passRate: pct(passed, totalTrials),
    avgClicks: totalTrials ? Number((totalClicks / totalTrials).toFixed(2)) : 0,
    avgModelMs: totalTrials ? Math.round(totalMs / totalTrials) : 0,
    errors,
    variants,
    visions,
    tasks,
    abDelta,
  };
}

function pad(val: string | number, width: number, right = false): string {
  const s = String(val);
  if (s.length >= width) return s;
  return right ? " ".repeat(width - s.length) + s : s + " ".repeat(width - s.length);
}

export function formatSummaryTable(summary: RunSummary): string {
  const lines: string[] = [];
  lines.push(
    `Run ${summary.runId}: ${summary.passed}/${summary.totalTrials} passed (${summary.passRate}%) | avg clicks ${summary.avgClicks} | avg model ${summary.avgModelMs}ms | errors ${summary.errors}`
  );

  if (summary.variants.length > 0) {
    lines.push("");
    lines.push("Variant        Pass        Rate     Avg Clicks   Avg ms   Errors");
    lines.push("-------------  ----------  -------  -----------  -------  ------");
    for (const v of summary.variants) {
      lines.push(
        `${pad(v.variant, 13)}  ${pad(`${v.passed}/${v.trials}`, 10)}  ${pad(`${v.passRate}%`, 7, true)}  ${pad(v.avgClicks, 11, true)}  ${pad(v.avgModelMs, 7, true)}  ${pad(v.errors, 6, true)}`
      );
    }
    if (summary.abDelta) {
      const sign = summary.abDelta.deltaPct >= 0 ? "+" : "";
      lines.push(`A/B delta (${summary.abDelta.from} -> ${summary.abDelta.to}): ${sign}${summary.abDelta.deltaPct}%`);
    }
  }

  if (summary.visions.length > 1 || (summary.visions.length === 1 && summary.visions[0].vision !== "20/20")) {
    lines.push("");
    lines.push("Vision         Pass        Rate     Avg Clicks   Avg ms   Errors");
    lines.push("-------------  ----------  -------  -----------  -------  ------");
    for (const v of summary.visions) {
      lines.push(
        `${pad(v.vision, 13)}  ${pad(`${v.passed}/${v.trials}`, 10)}  ${pad(`${v.passRate}%`, 7, true)}  ${pad(v.avgClicks, 11, true)}  ${pad(v.avgModelMs, 7, true)}  ${pad(v.errors, 6, true)}`
      );
    }
  }

  if (summary.tasks.length > 0) {
    lines.push("");
    lines.push("Task             Pass      Rate     Top 1st Click");
    lines.push("---------------  --------  -------  -------------------------------");
    for (const t of summary.tasks) {
      const top = t.firstClicks[0];
      const topStr = top
        ? `${top.choice} (${top.pct}%)${top.label ? ` "${top.label.slice(0, 20)}"` : ""}`
        : "-";
      lines.push(
        `${pad(t.taskId.slice(0, 15), 15)}  ${pad(`${t.passed}/${t.trials}`, 8)}  ${pad(`${t.passRate}%`, 7, true)}  ${topStr}`
      );
      if (t.checkpoints?.length) {
        const funnel = t.checkpoints.map((c) => `${c.id} ${c.hit}/${c.total}`).join(" -> ");
        lines.push(`  funnel: ${funnel}`);
      }
    }
  }

  return lines.join("\n");
}

export function sampleTrialsForVerify(entries: JournalEntry[], sampleCount: number): VerifyTrialSample[] {
  const latestEnd = new Map<string, Extract<JournalEntry, { event: "trial_end" }>>();
  for (const e of entries) {
    if (e.event === "trial_end") latestEnd.set(e.trialKey, e);
  }
  const all = [...latestEnd.values()].sort((a, b) => a.trialKey.localeCompare(b.trialKey));
  if (all.length === 0 || sampleCount <= 0) return [];
  if (sampleCount >= all.length) {
    return all.map(toSample);
  }
  // Deterministic spread across sorted trials so repeated checks stay reproducible
  const step = all.length / sampleCount;
  const picked: VerifyTrialSample[] = [];
  for (let i = 0; i < sampleCount; i++) {
    picked.push(toSample(all[Math.floor(i * step)]));
  }
  return picked;
}

function toSample(e: Extract<JournalEntry, { event: "trial_end" }>): VerifyTrialSample {
  return {
    trialKey: e.trialKey,
    variant: e.variant,
    persona: e.persona,
    taskId: e.taskId,
    goal: e.goal,
    passed: e.passed,
    clicks: e.clicks,
    steps: e.steps,
    finalScreenshotPath: e.finalScreenshotPath,
    ...(e.error ? { error: e.error } : {}),
  };
}
