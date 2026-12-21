import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { BlindBrowser, type BlindSession } from "./browser.js";
import { buildStartUrl, DEFAULT_SETTLE_MS, HARD_MAX_STEPS, loadConfig, resolveScenario } from "./config.js";
import {
  completedTrialKeys,
  createJournal,
  makeTrialKey,
  readJournal,
  summarizeJournal,
  type RunSummary,
} from "./journal.js";
import { createModelClient } from "./model.js";
import {
  SCHEMA_VERSION,
  type BlindMode,
  type CustomScenarioContext,
  type JudgeShot,
  type ModelClient,
  type ModelConfig,
  type RestrictedBrowserContext,
  type StampedeConfig,
  type TaskMatch,
} from "./types.js";

export interface RunOptions {
  configPath?: string;
  config?: StampedeConfig;
  scenario?: string;
  variants?: string[];
  personas?: string[];
  runs?: number;
  maxSteps?: number;
  model?: ModelConfig;
  modelClient?: ModelClient;
  outDir?: string;
  resumeDir?: string;
  headless?: boolean;
  executablePath?: string;
}

export interface RunResult {
  v: typeof SCHEMA_VERSION;
  runId: string;
  runDir: string;
  journalPath: string;
  summary: RunSummary;
}

function nowIso(): string {
  return new Date().toISOString();
}

function makeRunId(): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const rand = Math.random().toString(36).slice(2, 6);
  return `${stamp}-${rand}`;
}

function isCustomScenarioPath(scenario: string | undefined): boolean {
  if (!scenario) return false;
  return (
    scenario.includes("/") ||
    scenario.includes("\\") ||
    scenario.endsWith(".js") ||
    scenario.endsWith(".mjs") ||
    scenario.endsWith(".cjs")
  );
}

function sanitizeFilePart(s: string): string {
  return s.replace(/[^a-zA-Z0-9_-]+/g, "_").slice(0, 40) || "item";
}

function createRestrictedContext(
  session: BlindSession,
  baseUrl: string,
  defaultMode: BlindMode,
  markerSelector: string,
  screenshotsDir: string,
  shotPrefix: string,
  settleMs: number
): RestrictedBrowserContext {
  let shotSeq = 0;
  let lastMarkers: JudgeShot["markers"] = [];
  return {
    async goto(pathOrUrl: string): Promise<void> {
      const target = /^https?:\/\//i.test(pathOrUrl) ? pathOrUrl : new URL(pathOrUrl, baseUrl).toString();
      await session.goto(target, settleMs);
    },
    async shot(mode: BlindMode = defaultMode) {
      const ext = mode === "ruler" ? "png" : "jpg";
      const filePath = path.join(screenshotsDir, `${shotPrefix}_custom_${shotSeq++}.${ext}`);
      const judge = await session.captureShot(filePath, mode, markerSelector);
      lastMarkers = judge.markers;
      return session.toBlindShot(judge);
    },
    async clickMarker(marker: number): Promise<{ navigated: boolean }> {
      const navigated = await session.clickMarker(marker, lastMarkers, settleMs);
      return { navigated };
    },
    async click(x: number, y: number): Promise<{ navigated: boolean }> {
      const navigated = await session.click(x, y, settleMs);
      return { navigated };
    },
    async hover(x: number, y: number): Promise<void> {
      await session.hover(x, y);
    },
    async scroll(dy: number): Promise<void> {
      await session.scroll(dy);
    },
    async checkMatch(match: TaskMatch): Promise<{ passed: boolean }> {
      const res = await session.checkMatch(match);
      return { passed: res.passed };
    },
  };
}

export async function runStampede(opts: RunOptions): Promise<RunResult> {
  const startTime = Date.now();
  const config = opts.config ?? (opts.configPath ? loadConfig(opts.configPath) : null);
  if (!config) {
    throw new Error("Either config or configPath is required.");
  }

  const customPath = isCustomScenarioPath(opts.scenario);
  const scenario = customPath
    ? {
        name: path.basename(opts.scenario!),
        mode: config.mode ?? "markers",
        maxSteps: opts.maxSteps ?? config.maxSteps ?? 5,
        allowHover: config.allowHover ?? true,
        markerSelector: config.markerSelector ?? 'a, button, [role="button"], [role="link"], [role="tab"], input[type="submit"], summary',
      }
    : resolveScenario(opts.scenario, config);

  const maxSteps = opts.maxSteps ?? scenario.maxSteps;
  if (!Number.isInteger(maxSteps) || maxSteps < 1 || maxSteps > HARD_MAX_STEPS) {
    throw new Error(`maxSteps must be an integer between 1 and ${HARD_MAX_STEPS}.`);
  }

  const runs = opts.runs ?? 1;
  if (!Number.isInteger(runs) || runs < 1) {
    throw new Error(`runs must be a positive integer.`);
  }

  const modelConfig = opts.model ?? config.model;
  let modelClient: ModelClient;
  if (opts.modelClient) {
    modelClient = opts.modelClient;
  } else {
    if (!modelConfig) {
      throw new Error(
        `No model configured. Pass --model-url (and --protocol systemone|openai) or add a "model:" block to your config.`
      );
    }
    modelClient = createModelClient(modelConfig);
  }

  const availableVariants = config.variants ?? {};
  const variantNames = opts.variants?.length
    ? opts.variants
    : Object.keys(availableVariants).length > 0
      ? Object.keys(availableVariants)
      : ["default"];

  for (const v of variantNames) {
    if (v !== "default" && !(v in availableVariants)) {
      throw new Error(
        `Unknown variant "${v}". Configured variants: ${Object.keys(availableVariants).join(", ") || "(none)"}.`
      );
    }
  }

  const availablePersonas = config.personas ?? {};
  const personaNames = opts.personas?.length
    ? opts.personas
    : Object.keys(availablePersonas).length > 0
      ? Object.keys(availablePersonas)
      : ["default"];

  for (const p of personaNames) {
    if (p !== "default" && !(p in availablePersonas)) {
      throw new Error(
        `Unknown persona "${p}". Configured personas: ${Object.keys(availablePersonas).join(", ") || "(none)"}.`
      );
    }
  }

  const resumed = Boolean(opts.resumeDir);
  const runDir = opts.resumeDir
    ? path.resolve(opts.resumeDir)
    : path.resolve(opts.outDir ?? path.join("runs", makeRunId()));
  const runId = path.basename(runDir);
  const journal = createJournal(runDir);

  const existingEntries = resumed ? readJournal(journal.journalPath) : [];
  const skipKeys = resumed ? completedTrialKeys(existingEntries) : new Set<string>();

  journal.append({
    v: SCHEMA_VERSION,
    ts: nowIso(),
    event: "run_start",
    runId,
    scenario: scenario.name,
    mode: scenario.mode,
    variants: variantNames,
    personas: personaNames,
    runs,
    maxSteps,
    modelProtocol: modelClient.protocol,
    modelName: modelClient.model,
    modelBaseUrl: modelClient.baseUrl,
    ...(resumed ? { resumed: true } : {}),
  });

  const settleMs = config.settleMs ?? DEFAULT_SETTLE_MS;
  const browser = await BlindBrowser.launch({
    headless: opts.headless ?? true,
    executablePath: opts.executablePath,
  });

  try {
    if (customPath) {
      const absScenario = path.resolve(opts.scenario!);
      if (!fs.existsSync(absScenario)) {
        throw new Error(`Custom scenario file not found: ${absScenario}`);
      }
      const mod = (await import(pathToFileURL(absScenario).href)) as {
        run?: (ctx: CustomScenarioContext) => Promise<unknown>;
        default?: (ctx: CustomScenarioContext) => Promise<unknown>;
      };
      const fn = mod.run ?? mod.default;
      if (typeof fn !== "function") {
        throw new Error(`Custom scenario ${absScenario} must export a run(ctx) function.`);
      }
      const session = await browser.newSession({
        viewport: config.viewport,
        colorScheme: config.colorScheme,
        storageState: config.auth?.storageState,
        hideSelectors: config.hideSelectors,
        markerSelector: scenario.markerSelector,
        settleMs,
      });
      try {
        const ctx: CustomScenarioContext = {
          browser: createRestrictedContext(
            session,
            config.url,
            scenario.mode,
            scenario.markerSelector,
            journal.screenshotsDir,
            sanitizeFilePart(scenario.name),
            settleMs
          ),
          model: modelClient,
          tasks: config.tasks,
          personas: config.personas ?? {},
          variants: config.variants ?? {},
          runDir: journal.runDir,
          journal: { append: (entry) => journal.append(entry) },
        };
        await fn(ctx);
      } finally {
        await session.close();
      }
    } else {
      for (const variantName of variantNames) {
        const variant = availableVariants[variantName];
        for (const personaName of personaNames) {
          const personaText = availablePersonas[personaName];
          for (let runIndex = 0; runIndex < runs; runIndex++) {
            for (const task of config.tasks) {
              const trialKey = makeTrialKey(variantName, personaName, runIndex, task.id);
              if (skipKeys.has(trialKey)) continue;

              const fileStem = `${sanitizeFilePart(variantName)}_${sanitizeFilePart(personaName)}_r${runIndex}_${sanitizeFilePart(task.id)}`;
              journal.append({
                v: SCHEMA_VERSION,
                ts: nowIso(),
                event: "trial_start",
                trialKey,
                variant: variantName,
                persona: personaName,
                runIndex,
                taskId: task.id,
                goal: task.goal,
              });

              const session = await browser.newSession({
                viewport: config.viewport,
                colorScheme: config.colorScheme,
                storageState: config.auth?.storageState,
                hideSelectors: config.hideSelectors,
                markerSelector: scenario.markerSelector,
                localStorage: variant?.localStorage,
                settleMs,
              });

              let passed = false;
              let clicks = 0;
              let steps = 0;
              let totalModelMs = 0;
              let error: string | undefined;
              let finalScreenshotPath = "";

              try {
                const startUrl = buildStartUrl(config.url, variant, task.startPath);
                await session.goto(startUrl, settleMs);

                const history: string[] = [];
                for (let step = 0; step < maxSteps; step++) {
                  const ext = scenario.mode === "ruler" ? "png" : "jpg";
                  const shotPath = path.join(journal.screenshotsDir, `${fileStem}_s${step}.${ext}`);
                  const judgeShot = await session.captureShot(shotPath, scenario.mode, scenario.markerSelector);
                  finalScreenshotPath = judgeShot.screenshotPath;

                  const blindShot = session.toBlindShot(judgeShot);
                  const activeMarkerIndices = judgeShot.markers
                    .filter((m) => m.isActive)
                    .map((m) => m.index);

                  const decision = await modelClient.decide({
                    shot: blindShot,
                    goal: task.goal,
                    persona: personaText,
                    history,
                    activeMarkerIndices,
                    allowHover: scenario.allowHover,
                    allowDone: maxSteps > 1,
                  });

                  totalModelMs += decision.ms;
                  steps += 1;

                  let clickedLabel: string | undefined;
                  let hit = false;
                  const act = decision.action;

                  if (act.type === "click_marker") {
                    const markerObj = judgeShot.markers[act.marker - 1];
                    clickedLabel = markerObj?._secretLabel;
                    clicks += 1;
                    await session.clickMarker(act.marker, judgeShot.markers, settleMs);
                    history.push(`btn_${act.marker}`);
                    hit = (await session.checkMatch(task.match)).passed;
                  } else if (act.type === "click") {
                    clicks += 1;
                    await session.click(act.x, act.y, settleMs);
                    history.push(`click(${act.x},${act.y})`);
                    hit = (await session.checkMatch(task.match)).passed;
                  } else if (act.type === "hover") {
                    await session.hover(act.x, act.y);
                    history.push(`hover(${act.x},${act.y})`);
                  } else if (act.type === "scroll") {
                    await session.scroll(act.dy);
                    history.push(`scroll(${act.dy})`);
                  } else if (act.type === "done") {
                    hit = (await session.checkMatch(task.match)).passed;
                    history.push("done");
                  }

                  journal.append({
                    v: SCHEMA_VERSION,
                    ts: nowIso(),
                    event: "step",
                    trialKey,
                    variant: variantName,
                    persona: personaName,
                    runIndex,
                    taskId: task.id,
                    step,
                    mode: scenario.mode,
                    screenshotPath: judgeShot.screenshotPath,
                    action: act,
                    ...(clickedLabel ? { clickedLabel } : {}),
                    confidence: decision.confidence,
                    ...(decision.probabilities ? { probabilities: decision.probabilities } : {}),
                    ms: decision.ms,
                    hit,
                  });

                  if (hit) {
                    passed = true;
                    break;
                  }
                  if (act.type === "done") {
                    break;
                  }
                }

                // Always capture post-action landing screenshot as verifiable evidence
                const finalPath = path.join(journal.screenshotsDir, `${fileStem}_final.png`);
                const finalShot = await session.captureRuledShot(finalPath);
                finalScreenshotPath = finalShot.screenshotPath;
              } catch (err) {
                error = (err as Error).message;
                if (!finalScreenshotPath) {
                  try {
                    const errPath = path.join(journal.screenshotsDir, `${fileStem}_error.png`);
                    const errShot = await session.captureRuledShot(errPath);
                    finalScreenshotPath = errShot.screenshotPath;
                  } catch {}
                }
              } finally {
                await session.close();

                journal.append({
                  v: SCHEMA_VERSION,
                  ts: nowIso(),
                  event: "trial_end",
                  trialKey,
                  variant: variantName,
                  persona: personaName,
                  runIndex,
                  taskId: task.id,
                  goal: task.goal,
                  passed,
                  clicks,
                  steps,
                  totalModelMs,
                  finalScreenshotPath,
                  ...(error ? { error } : {}),
                });
              }
            }
          }
        }
      }
    }
  } finally {
    await browser.close();
  }

  const allEntries = readJournal(journal.journalPath);
  const summary = summarizeJournal(allEntries);
  journal.append({
    v: SCHEMA_VERSION,
    ts: nowIso(),
    event: "run_end",
    runId,
    totalTrials: summary.totalTrials,
    passed: summary.passed,
    errors: summary.errors,
    durationMs: Date.now() - startTime,
  });

  return {
    v: SCHEMA_VERSION,
    runId,
    runDir: journal.runDir,
    journalPath: journal.journalPath,
    summary,
  };
}
