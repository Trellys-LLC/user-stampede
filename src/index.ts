export { BlindBrowser, BlindSession, type BrowserLaunchOptions, type SessionOptions } from "./core/browser.js";
export { findChromiumExecutable } from "./core/cdp.js";
export {
  BUILTIN_SCENARIOS,
  DEFAULT_MARKER_SELECTOR,
  DEFAULT_MAX_STEPS,
  DEFAULT_SETTLE_MS,
  HARD_MAX_STEPS,
  buildStartUrl,
  loadConfig,
  resolveScenario,
} from "./core/config.js";
export {
  completedTrialKeys,
  createJournal,
  formatSummaryTable,
  makeTrialKey,
  readJournal,
  sampleTrialsForVerify,
  summarizeJournal,
  type FirstClickDistributionItem,
  type JournalWriter,
  type RunSummary,
  type TaskSummary,
  type VariantSummary,
  type VerifyTrialSample,
} from "./core/journal.js";
export { createModelClient, doctorCheck } from "./core/model.js";
export { runStampede, type RunOptions, type RunResult } from "./core/runner.js";
export {
  SCHEMA_VERSION,
  type AuthConfig,
  type BlindMarker,
  type BlindMode,
  type BlindShot,
  type CustomScenarioContext,
  type DecideInput,
  type DoctorResult,
  type JournalEntry,
  type JudgeShot,
  type MatchResult,
  type ModelClient,
  type ModelConfig,
  type ModelDecision,
  type ModelProtocol,
  type ResolvedScenario,
  type ScenarioPreset,
  type StampedeConfig,
  type StepAction,
  type TaskDef,
  type TaskMatch,
  type VariantDef,
  type ViewportConfig,
} from "./core/types.js";
