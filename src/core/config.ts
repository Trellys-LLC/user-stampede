import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import type {
  BlindMode,
  ModelConfig,
  ModelProtocol,
  PersonaDef,
  ResolvedScenario,
  ScenarioPreset,
  StampedeConfig,
  TaskDef,
  VariantDef,
} from "./types.js";
import { resolveVisionProfile } from "./vision.js";

export const DEFAULT_MARKER_SELECTOR =
  'a, button, [role="button"], [role="link"], [role="tab"], input[type="submit"], summary';

export const MENU_TREE_MARKER_SELECTOR =
  'nav a, nav button, aside a, aside button, [role="navigation"] a, [role="navigation"] button, [role="menuitem"]';

export const FLOW_MARKER_SELECTOR =
  'a, button, [role="button"], [role="link"], [role="tab"], input:not([type="hidden"]), textarea, select, summary';

export const MOBILE_VIEWPORT = { width: 390, height: 844, mobile: true };

export const HARD_MAX_STEPS = 40;
export const DEFAULT_MAX_STEPS = 5;
export const DEFAULT_SETTLE_MS = 450;

export const BUILTIN_SCENARIOS: Record<string, ScenarioPreset> = {
  "icon-clarity": { mode: "markers", maxSteps: 1, allowHover: false, allowType: false, allowBack: false },
  "first-click": { mode: "markers", maxSteps: 1, allowHover: false, allowType: false, allowBack: false },
  "menu-tree": {
    mode: "markers",
    maxSteps: 4,
    allowHover: false,
    allowType: false,
    allowBack: true,
    markerSelector: MENU_TREE_MARKER_SELECTOR,
  },
  "full-walk": { mode: "markers", maxSteps: 6, allowHover: true, allowType: false, allowBack: true },
  flow: {
    mode: "markers",
    maxSteps: 12,
    allowHover: true,
    allowType: true,
    allowBack: true,
    markerSelector: FLOW_MARKER_SELECTOR,
  },
};

const TOP_LEVEL_KEYS = new Set([
  "url",
  "viewport",
  "colorScheme",
  "auth",
  "hideSelectors",
  "markerSelector",
  "mode",
  "vision",
  "allowHover",
  "allowType",
  "allowBack",
  "maxSteps",
  "settleMs",
  "variants",
  "personas",
  "scenarios",
  "tasks",
  "model",
]);

const VIEWPORT_KEYS = new Set(["width", "height", "mobile"]);
const AUTH_KEYS = new Set(["storageState"]);
const MODEL_KEYS = new Set(["protocol", "baseUrl", "model", "apiKeyEnv", "headers", "timeoutMs"]);
const TASK_KEYS = new Set(["id", "goal", "startPath", "match", "checkpoints"]);
const CHECKPOINT_KEYS = new Set(["id", "match"]);
const MATCH_KEYS = new Set(["urlRegex", "selectorVisible"]);
const VARIANT_KEYS = new Set(["url", "path", "query", "localStorage", "vision"]);
const PERSONA_KEYS = new Set(["prompt", "vision"]);
const SCENARIO_KEYS = new Set(["mode", "maxSteps", "allowHover", "allowType", "allowBack", "markerSelector"]);

export function normalizePersona(def: PersonaDef | undefined): { prompt?: string; vision?: string } {
  if (!def) return {};
  if (typeof def === "string") return { prompt: def };
  return {
    prompt: def.prompt,
    ...(def.vision ? { vision: resolveVisionProfile(def.vision).id } : {}),
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rejectUnknownKeys(obj: Record<string, unknown>, allowed: Set<string>, context: string): void {
  const unknown = Object.keys(obj).filter((k) => !allowed.has(k));
  if (unknown.length > 0) {
    throw new Error(
      `Unknown key(s) in ${context}: ${unknown.join(", ")}. Allowed keys: ${[...allowed].join(", ")}`
    );
  }
}

function assertBlindMode(val: unknown, context: string): BlindMode {
  if (val !== "markers" && val !== "ruler") {
    throw new Error(`Invalid mode in ${context}: "${String(val)}". Expected "markers" or "ruler".`);
  }
  return val;
}

function assertMaxSteps(val: unknown, context: string): number {
  if (typeof val !== "number" || !Number.isInteger(val) || val < 1) {
    throw new Error(`Invalid maxSteps in ${context}: "${String(val)}". Expected an integer between 1 and ${HARD_MAX_STEPS}.`);
  }
  if (val > HARD_MAX_STEPS) {
    throw new Error(`maxSteps in ${context} (${val}) exceeds hard safety cap (${HARD_MAX_STEPS}).`);
  }
  return val;
}

function validateModel(raw: unknown, context: string): ModelConfig {
  if (!isPlainObject(raw)) {
    throw new Error(`${context} must be an object.`);
  }
  rejectUnknownKeys(raw, MODEL_KEYS, context);
  const protocol = raw.protocol;
  if (protocol !== "systemone" && protocol !== "openai") {
    throw new Error(
      `Invalid protocol in ${context}: "${String(protocol)}". Expected "systemone" or "openai".`
    );
  }
  if (typeof raw.baseUrl !== "string" || raw.baseUrl.trim() === "") {
    throw new Error(`${context}.baseUrl is required (no default model endpoint is configured).`);
  }
  if (raw.model !== undefined && typeof raw.model !== "string") {
    throw new Error(`${context}.model must be a string.`);
  }
  if (raw.apiKeyEnv !== undefined && typeof raw.apiKeyEnv !== "string") {
    throw new Error(`${context}.apiKeyEnv must be a string.`);
  }
  if (raw.headers !== undefined) {
    if (!isPlainObject(raw.headers) || Object.values(raw.headers).some((v) => typeof v !== "string")) {
      throw new Error(`${context}.headers must be an object mapping header names to strings.`);
    }
  }
  if (raw.timeoutMs !== undefined && (typeof raw.timeoutMs !== "number" || raw.timeoutMs <= 0)) {
    throw new Error(`${context}.timeoutMs must be a positive number.`);
  }
  return {
    protocol: protocol as ModelProtocol,
    baseUrl: raw.baseUrl.trim(),
    model: raw.model,
    apiKeyEnv: raw.apiKeyEnv,
    headers: raw.headers as Record<string, string> | undefined,
    timeoutMs: raw.timeoutMs,
  };
}

function validateMatch(raw: unknown, ctx: string): TaskDef["match"] {
  if (!isPlainObject(raw)) {
    throw new Error(`${ctx} is required and must be an object with urlRegex and/or selectorVisible.`);
  }
  rejectUnknownKeys(raw, MATCH_KEYS, ctx);
  const { urlRegex, selectorVisible } = raw;
  if (urlRegex === undefined && selectorVisible === undefined) {
    throw new Error(`${ctx} must specify at least one of urlRegex or selectorVisible.`);
  }
  if (urlRegex !== undefined) {
    if (typeof urlRegex !== "string" || urlRegex.trim() === "") {
      throw new Error(`${ctx}.urlRegex must be a non-empty string.`);
    }
    try {
      new RegExp(urlRegex);
    } catch (err) {
      throw new Error(`${ctx}.urlRegex is not a valid regex: ${(err as Error).message}`);
    }
  }
  if (selectorVisible !== undefined && (typeof selectorVisible !== "string" || selectorVisible.trim() === "")) {
    throw new Error(`${ctx}.selectorVisible must be a non-empty string.`);
  }
  return {
    urlRegex: urlRegex as string | undefined,
    selectorVisible: selectorVisible as string | undefined,
  };
}

function validateTask(raw: unknown, index: number): TaskDef {
  const ctx = `tasks[${index}]`;
  if (!isPlainObject(raw)) {
    throw new Error(`${ctx} must be an object.`);
  }
  rejectUnknownKeys(raw, TASK_KEYS, ctx);
  if (typeof raw.id !== "string" || raw.id.trim() === "") {
    throw new Error(`${ctx}.id is required and must be a non-empty string.`);
  }
  if (typeof raw.goal !== "string" || raw.goal.trim() === "") {
    throw new Error(`${ctx}.goal is required and must be a non-empty string.`);
  }
  if (raw.startPath !== undefined && typeof raw.startPath !== "string") {
    throw new Error(`${ctx}.startPath must be a string.`);
  }
  const match = validateMatch(raw.match, `${ctx}.match`);
  let checkpoints: TaskDef["checkpoints"];
  if (raw.checkpoints !== undefined) {
    if (!Array.isArray(raw.checkpoints)) {
      throw new Error(`${ctx}.checkpoints must be an array.`);
    }
    const cpIds = new Set<string>();
    checkpoints = raw.checkpoints.map((cp, ci) => {
      const cpCtx = `${ctx}.checkpoints[${ci}]`;
      if (!isPlainObject(cp)) throw new Error(`${cpCtx} must be an object.`);
      rejectUnknownKeys(cp, CHECKPOINT_KEYS, cpCtx);
      if (typeof cp.id !== "string" || cp.id.trim() === "") {
        throw new Error(`${cpCtx}.id is required and must be a non-empty string.`);
      }
      if (cpIds.has(cp.id)) throw new Error(`Duplicate checkpoint id "${cp.id}" in ${ctx}.`);
      cpIds.add(cp.id);
      return { id: cp.id.trim(), match: validateMatch(cp.match, `${cpCtx}.match`) };
    });
  }
  return {
    id: raw.id.trim(),
    goal: raw.goal.trim(),
    startPath: raw.startPath,
    match,
    ...(checkpoints ? { checkpoints } : {}),
  };
}

function validateVariant(name: string, raw: unknown): VariantDef {
  const ctx = `variants.${name}`;
  if (!isPlainObject(raw)) {
    throw new Error(`${ctx} must be an object.`);
  }
  rejectUnknownKeys(raw, VARIANT_KEYS, ctx);
  if (raw.url !== undefined && typeof raw.url !== "string") {
    throw new Error(`${ctx}.url must be a string.`);
  }
  if (raw.path !== undefined && typeof raw.path !== "string") {
    throw new Error(`${ctx}.path must be a string.`);
  }
  if (raw.query !== undefined) {
    if (!isPlainObject(raw.query) || Object.values(raw.query).some((v) => typeof v !== "string")) {
      throw new Error(`${ctx}.query must map keys to string values.`);
    }
  }
  if (raw.localStorage !== undefined) {
    if (!isPlainObject(raw.localStorage) || Object.values(raw.localStorage).some((v) => typeof v !== "string")) {
      throw new Error(`${ctx}.localStorage must map keys to string values.`);
    }
  }
  if (raw.vision !== undefined) {
    if (typeof raw.vision !== "string") throw new Error(`${ctx}.vision must be a string.`);
    resolveVisionProfile(raw.vision);
  }
  return raw as VariantDef;
}

function validateScenarioPreset(name: string, raw: unknown): ScenarioPreset {
  const ctx = `scenarios.${name}`;
  if (!isPlainObject(raw)) {
    throw new Error(`${ctx} must be an object.`);
  }
  rejectUnknownKeys(raw, SCENARIO_KEYS, ctx);
  const preset: ScenarioPreset = {};
  if (raw.mode !== undefined) preset.mode = assertBlindMode(raw.mode, ctx);
  if (raw.maxSteps !== undefined) preset.maxSteps = assertMaxSteps(raw.maxSteps, ctx);
  if (raw.allowHover !== undefined) {
    if (typeof raw.allowHover !== "boolean") throw new Error(`${ctx}.allowHover must be a boolean.`);
    preset.allowHover = raw.allowHover;
  }
  if (raw.allowType !== undefined) {
    if (typeof raw.allowType !== "boolean") throw new Error(`${ctx}.allowType must be a boolean.`);
    preset.allowType = raw.allowType;
  }
  if (raw.allowBack !== undefined) {
    if (typeof raw.allowBack !== "boolean") throw new Error(`${ctx}.allowBack must be a boolean.`);
    preset.allowBack = raw.allowBack;
  }
  if (raw.markerSelector !== undefined) {
    if (typeof raw.markerSelector !== "string" || raw.markerSelector.trim() === "") {
      throw new Error(`${ctx}.markerSelector must be a non-empty string.`);
    }
    preset.markerSelector = raw.markerSelector;
  }
  return preset;
}

export function loadConfig(filePath: string): StampedeConfig {
  const absPath = path.resolve(filePath);
  if (!fs.existsSync(absPath)) {
    throw new Error(`Config file not found: ${absPath}`);
  }
  const rawText = fs.readFileSync(absPath, "utf8");
  const ext = path.extname(absPath).toLowerCase();
  let parsed: unknown;
  if (ext === ".json") {
    parsed = JSON.parse(rawText);
  } else if (ext === ".yaml" || ext === ".yml") {
    parsed = parseYaml(rawText);
  } else {
    throw new Error(`Unsupported config extension "${ext}". Use .yaml, .yml, or .json.`);
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`Config root in ${absPath} must be an object.`);
  }
  rejectUnknownKeys(parsed, TOP_LEVEL_KEYS, "config");

  if (typeof parsed.url !== "string" || parsed.url.trim() === "") {
    throw new Error("config.url is required and must be a non-empty URL string.");
  }
  try {
    new URL(parsed.url);
  } catch {
    throw new Error(`config.url is not a valid URL: "${parsed.url}"`);
  }

  let viewport: StampedeConfig["viewport"];
  if (parsed.viewport !== undefined) {
    if (!isPlainObject(parsed.viewport)) throw new Error("config.viewport must be an object.");
    rejectUnknownKeys(parsed.viewport, VIEWPORT_KEYS, "config.viewport");
    const { width, height, mobile } = parsed.viewport;
    if (typeof width !== "number" || width <= 0 || typeof height !== "number" || height <= 0) {
      throw new Error("config.viewport requires positive numeric width and height.");
    }
    if (mobile !== undefined && typeof mobile !== "boolean") {
      throw new Error("config.viewport.mobile must be a boolean.");
    }
    viewport = { width, height, ...(mobile !== undefined ? { mobile } : {}) };
  }

  if (parsed.colorScheme !== undefined && parsed.colorScheme !== "light" && parsed.colorScheme !== "dark") {
    throw new Error(`config.colorScheme must be "light" or "dark".`);
  }

  let auth: StampedeConfig["auth"];
  if (parsed.auth !== undefined) {
    if (!isPlainObject(parsed.auth)) throw new Error("config.auth must be an object.");
    rejectUnknownKeys(parsed.auth, AUTH_KEYS, "config.auth");
    if (parsed.auth.storageState !== undefined) {
      if (typeof parsed.auth.storageState !== "string" || parsed.auth.storageState.trim() === "") {
        throw new Error("config.auth.storageState must be a non-empty path string.");
      }
      auth = {
        storageState: path.resolve(path.dirname(absPath), parsed.auth.storageState),
      };
    } else {
      auth = {};
    }
  }

  if (parsed.hideSelectors !== undefined) {
    if (!Array.isArray(parsed.hideSelectors) || parsed.hideSelectors.some((s) => typeof s !== "string")) {
      throw new Error("config.hideSelectors must be an array of CSS selector strings.");
    }
  }

  if (parsed.markerSelector !== undefined && typeof parsed.markerSelector !== "string") {
    throw new Error("config.markerSelector must be a string.");
  }

  const mode = parsed.mode !== undefined ? assertBlindMode(parsed.mode, "config") : undefined;
  let vision: string | undefined;
  if (parsed.vision !== undefined) {
    if (typeof parsed.vision !== "string") throw new Error("config.vision must be a string.");
    vision = resolveVisionProfile(parsed.vision).id;
  }
  const maxSteps = parsed.maxSteps !== undefined ? assertMaxSteps(parsed.maxSteps, "config") : undefined;
  if (parsed.allowHover !== undefined && typeof parsed.allowHover !== "boolean") {
    throw new Error("config.allowHover must be a boolean.");
  }
  if (parsed.allowType !== undefined && typeof parsed.allowType !== "boolean") {
    throw new Error("config.allowType must be a boolean.");
  }
  if (parsed.allowBack !== undefined && typeof parsed.allowBack !== "boolean") {
    throw new Error("config.allowBack must be a boolean.");
  }
  if (parsed.settleMs !== undefined && (typeof parsed.settleMs !== "number" || parsed.settleMs < 0)) {
    throw new Error("config.settleMs must be a non-negative number.");
  }

  let variants: Record<string, VariantDef> | undefined;
  if (parsed.variants !== undefined) {
    if (!isPlainObject(parsed.variants)) throw new Error("config.variants must be an object.");
    variants = {};
    for (const [k, v] of Object.entries(parsed.variants)) {
      variants[k] = validateVariant(k, v);
    }
  }

  let personas: Record<string, PersonaDef> | undefined;
  if (parsed.personas !== undefined) {
    if (!isPlainObject(parsed.personas)) {
      throw new Error("config.personas must be an object mapping persona names to strings or { prompt, vision } objects.");
    }
    personas = {};
    for (const [k, v] of Object.entries(parsed.personas)) {
      if (typeof v === "string") {
        personas[k] = v;
      } else if (isPlainObject(v)) {
        rejectUnknownKeys(v, PERSONA_KEYS, `personas.${k}`);
        if (typeof v.prompt !== "string" || v.prompt.trim() === "") {
          throw new Error(`personas.${k}.prompt is required and must be a non-empty string.`);
        }
        let pVision: string | undefined;
        if (v.vision !== undefined) {
          if (typeof v.vision !== "string") throw new Error(`personas.${k}.vision must be a string.`);
          pVision = resolveVisionProfile(v.vision).id;
        }
        personas[k] = { prompt: v.prompt, ...(pVision ? { vision: pVision } : {}) };
      } else {
        throw new Error(`personas.${k} must be a string or an object with { prompt, vision }.`);
      }
    }
  }

  let scenarios: Record<string, ScenarioPreset> | undefined;
  if (parsed.scenarios !== undefined) {
    if (!isPlainObject(parsed.scenarios)) throw new Error("config.scenarios must be an object.");
    scenarios = {};
    for (const [k, v] of Object.entries(parsed.scenarios)) {
      scenarios[k] = validateScenarioPreset(k, v);
    }
  }

  if (!Array.isArray(parsed.tasks) || parsed.tasks.length === 0) {
    throw new Error("config.tasks must be a non-empty array.");
  }
  const tasks = parsed.tasks.map((t, i) => validateTask(t, i));
  const ids = new Set<string>();
  for (const t of tasks) {
    if (ids.has(t.id)) throw new Error(`Duplicate task id in config.tasks: "${t.id}".`);
    ids.add(t.id);
  }

  const model = parsed.model !== undefined ? validateModel(parsed.model, "config.model") : undefined;

  return {
    url: parsed.url.trim(),
    viewport,
    colorScheme: parsed.colorScheme as "light" | "dark" | undefined,
    auth,
    hideSelectors: parsed.hideSelectors as string[] | undefined,
    markerSelector: parsed.markerSelector as string | undefined,
    mode,
    vision,
    allowHover: parsed.allowHover as boolean | undefined,
    allowType: parsed.allowType as boolean | undefined,
    allowBack: parsed.allowBack as boolean | undefined,
    maxSteps,
    settleMs: parsed.settleMs as number | undefined,
    variants,
    personas,
    scenarios,
    tasks,
    model,
  };
}

export function resolveScenario(name: string | undefined, config: StampedeConfig): ResolvedScenario {
  const target = name || "full-walk";

  if (target === "ab-compare") {
    throw new Error(
      `"ab-compare" is not a scenario — pass --variants a,b with any scenario (e.g., --scenario first-click --variants a,b).`
    );
  }
  if (target === "monte-carlo") {
    throw new Error(
      `"monte-carlo" is not a scenario — pass --runs N with any scenario (e.g., --scenario first-click --runs 20).`
    );
  }

  const customPreset = config.scenarios?.[target];
  const builtinPreset = BUILTIN_SCENARIOS[target];
  if (!customPreset && !builtinPreset) {
    const known = [
      ...Object.keys(BUILTIN_SCENARIOS),
      ...Object.keys(config.scenarios || {}),
    ];
    throw new Error(
      `Unknown scenario "${target}". Built-ins/configured: ${known.join(", ")}. Or pass a path to a custom .mjs/.js file.`
    );
  }

  const preset: ScenarioPreset = customPreset ?? builtinPreset;
  return {
    name: target,
    mode: preset.mode ?? config.mode ?? "markers",
    maxSteps: preset.maxSteps ?? config.maxSteps ?? DEFAULT_MAX_STEPS,
    allowHover: preset.allowHover ?? config.allowHover ?? true,
    allowType: preset.allowType ?? config.allowType ?? false,
    allowBack: preset.allowBack ?? config.allowBack ?? false,
    markerSelector: preset.markerSelector ?? config.markerSelector ?? DEFAULT_MARKER_SELECTOR,
  };
}

export function buildStartUrl(baseUrl: string, variant?: VariantDef, taskStartPath?: string): string {
  const base = variant?.url ? new URL(variant.url) : new URL(baseUrl);
  if (taskStartPath) {
    const next = new URL(taskStartPath, base);
    base.pathname = next.pathname;
    for (const [k, v] of next.searchParams.entries()) {
      base.searchParams.set(k, v);
    }
  } else if (variant?.path) {
    const next = new URL(variant.path, base);
    base.pathname = next.pathname;
  }
  if (variant?.query) {
    for (const [k, v] of Object.entries(variant.query)) {
      base.searchParams.set(k, v);
    }
  }
  return base.toString();
}
