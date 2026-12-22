export const SCHEMA_VERSION = 1 as const;

export type BlindMode = "markers" | "ruler";
export type ModelProtocol = "systemone" | "openai";

export interface ModelConfig {
  protocol: ModelProtocol;
  baseUrl: string;
  model?: string;
  apiKeyEnv?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
}

export interface TaskMatch {
  urlRegex?: string;
  selectorVisible?: string;
}

export interface CheckpointDef {
  id: string;
  match: TaskMatch;
}

export interface TaskDef {
  id: string;
  goal: string;
  startPath?: string;
  match: TaskMatch;
  checkpoints?: CheckpointDef[];
}

export type { VisionProfile, VisionProfileId } from "./vision.js";

export type PersonaDef = string | { prompt: string; vision?: string };

export interface VariantDef {
  url?: string;
  path?: string;
  query?: Record<string, string>;
  localStorage?: Record<string, string>;
  vision?: string;
}

export interface ScenarioPreset {
  mode?: BlindMode;
  maxSteps?: number;
  allowHover?: boolean;
  allowType?: boolean;
  allowBack?: boolean;
  markerSelector?: string;
}

export interface ViewportConfig {
  width: number;
  height: number;
  mobile?: boolean;
}

export interface AuthConfig {
  storageState?: string;
}

export interface StampedeConfig {
  url: string;
  viewport?: ViewportConfig;
  colorScheme?: "light" | "dark";
  auth?: AuthConfig;
  hideSelectors?: string[];
  markerSelector?: string;
  mode?: BlindMode;
  vision?: string;
  allowHover?: boolean;
  allowType?: boolean;
  allowBack?: boolean;
  maxSteps?: number;
  settleMs?: number;
  variants?: Record<string, VariantDef>;
  personas?: Record<string, PersonaDef>;
  scenarios?: Record<string, ScenarioPreset>;
  tasks: TaskDef[];
  model?: ModelConfig;
}

/**
 * Internal/judge-only marker record. `_secretLabel` and coordinates MUST NEVER
 * be sent to the AI model or exposed to custom scenario code.
 */
export interface BlindMarker {
  index: number;
  x: number;
  y: number;
  top: number;
  right: number;
  isActive: boolean;
  _secretLabel: string;
}

/**
 * Blind screenshot object safe to expose to models and custom scenarios.
 * Contains zero DOM text, ARIA labels, selectors, or URLs.
 */
export interface BlindShot {
  screenshotPath: string;
  base64: string;
  mimeType: "image/jpeg" | "image/png";
  mode: BlindMode;
  vision?: string;
  viewport: ViewportConfig;
  markerCount?: number;
}

export interface JudgeShot extends BlindShot {
  markers: BlindMarker[];
}

export type StepAction =
  | { type: "click_marker"; marker: number }
  | { type: "click"; x: number; y: number }
  | { type: "hover"; x: number; y: number }
  | { type: "scroll"; dy: number }
  | { type: "type"; text: string; marker?: number; x?: number; y?: number }
  | { type: "press"; key: string }
  | { type: "back" }
  | { type: "done"; reason?: string };

export interface ModelDecision {
  action: StepAction;
  confidence: number | null;
  probabilities?: Record<string, number>;
  ms: number;
  raw?: string;
}

export interface DecideInput {
  shot: BlindShot;
  goal: string;
  persona?: string;
  history: string[];
  activeMarkerIndices?: number[];
  allowHover: boolean;
  allowType?: boolean;
  allowBack?: boolean;
  allowDone: boolean;
}

export interface ModelClient {
  readonly protocol: ModelProtocol;
  readonly baseUrl: string;
  readonly model?: string;
  decide(input: DecideInput): Promise<ModelDecision>;
}

export interface DoctorResult {
  v: typeof SCHEMA_VERSION;
  ok: boolean;
  protocol: ModelProtocol;
  baseUrl: string;
  model?: string;
  ms: number;
  decision?: ModelDecision;
  error?: string;
}

export interface ResolvedScenario {
  name: string;
  mode: BlindMode;
  maxSteps: number;
  allowHover: boolean;
  allowType: boolean;
  allowBack: boolean;
  markerSelector: string;
}

export interface MatchResult {
  passed: boolean;
  url: string;
}

export type JournalEntry =
  | {
      v: typeof SCHEMA_VERSION;
      ts: string;
      event: "run_start";
      runId: string;
      scenario: string;
      mode: BlindMode;
      variants: string[];
      personas: string[];
      visions?: string[];
      runs: number;
      maxSteps: number;
      modelProtocol?: ModelProtocol;
      modelName?: string;
      modelBaseUrl?: string;
      resumed?: boolean;
    }
  | {
      v: typeof SCHEMA_VERSION;
      ts: string;
      event: "trial_start";
      trialKey: string;
      variant: string;
      persona: string;
      vision?: string;
      runIndex: number;
      taskId: string;
      goal: string;
    }
  | {
      v: typeof SCHEMA_VERSION;
      ts: string;
      event: "step";
      trialKey: string;
      variant: string;
      persona: string;
      runIndex: number;
      taskId: string;
      step: number;
      mode: BlindMode;
      screenshotPath: string;
      action: StepAction;
      clickedLabel?: string;
      confidence: number | null;
      probabilities?: Record<string, number>;
      ms: number;
      hit: boolean;
      error?: string;
    }
  | {
      v: typeof SCHEMA_VERSION;
      ts: string;
      event: "trial_end";
      trialKey: string;
      variant: string;
      persona: string;
      vision?: string;
      runIndex: number;
      taskId: string;
      goal: string;
      passed: boolean;
      clicks: number;
      steps: number;
      totalModelMs: number;
      finalScreenshotPath: string;
      checkpointsHit?: string[];
      error?: string;
    }
  | {
      v: typeof SCHEMA_VERSION;
      ts: string;
      event: "run_end";
      runId: string;
      totalTrials: number;
      passed: number;
      errors: number;
      durationMs: number;
    };

export interface RestrictedBrowserContext {
  goto(pathOrUrl: string): Promise<void>;
  shot(mode?: BlindMode): Promise<BlindShot>;
  clickMarker(marker: number): Promise<{ navigated: boolean }>;
  click(x: number, y: number): Promise<{ navigated: boolean }>;
  hover(x: number, y: number): Promise<void>;
  scroll(dy: number): Promise<void>;
  typeText(text: string, target?: { marker: number } | { x: number; y: number }): Promise<void>;
  pressKey(key: string): Promise<{ navigated: boolean }>;
  goBack(): Promise<{ navigated: boolean }>;
  checkMatch(match: TaskMatch): Promise<{ passed: boolean }>;
}

export interface CustomScenarioContext {
  browser: RestrictedBrowserContext;
  model: ModelClient;
  tasks: TaskDef[];
  personas: Record<string, PersonaDef>;
  variants: Record<string, VariantDef>;
  runDir: string;
  journal: {
    append(entry: JournalEntry): void;
  };
}
