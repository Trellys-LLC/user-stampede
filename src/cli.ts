#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { loadConfig, MOBILE_VIEWPORT } from "./core/config.js";
import { formatSummaryTable, readJournal, sampleTrialsForVerify, summarizeJournal } from "./core/journal.js";
import { createModelClient, doctorCheck } from "./core/model.js";
import { runStampede } from "./core/runner.js";
import {
  cleanSessions,
  listSessions,
  runDaemonProcess,
  sendSessionCommand,
  startSessionDaemon,
} from "./core/session-daemon.js";
import { SCHEMA_VERSION, type BlindMode, type ModelConfig, type ModelProtocol } from "./core/types.js";

const CLI_PATH = fileURLToPath(import.meta.url);
const VERSION = "0.1.0";

const HELP_TEXT = `user-stampede v${VERSION} — Vision-only blind usability testing CLI

Usage:
  user-stampede browser start --url <url> [--session <id>] [--auth <file>] [--mode ruler|markers]
                              [--vision <profile>] [--width 1280] [--height 800] [--mobile] [--cdp-url <url>]
                              [--hide <css>] [--marker-selector <css>] [--out <dir>] [--headed]
  user-stampede browser shot [--session <id>] [--markers | --ruler] [--vision <profile>]
  user-stampede browser click (<x> <y> | --marker <N>) [--session <id>]
  user-stampede browser hover <x> <y> [--session <id>]
  user-stampede browser type <text> [--marker <N> | --x <x> --y <y>] [--session <id>]
  user-stampede browser press <key> [--session <id>]
  user-stampede browser back [--session <id>]
  user-stampede browser scroll [dy] [--session <id>]
  user-stampede browser goto <url> [--session <id>]
  user-stampede browser save-state <path> [--session <id>]
  user-stampede browser stop [--session <id>]
  user-stampede browser list
  user-stampede browser clean [--all]

  user-stampede run <config> [--scenario icon-clarity|first-click|menu-tree|full-walk|flow|./custom.mjs]
                             [--variants a,b] [--personas p1,p2] [--vision 20/20,age-40,age-60] [--runs N]
                             [--mobile] [--cdp-url <url>] [--model-url URL] [--model NAME]
                             [--protocol systemone|openai] [--api-key-env ENV]
                             [--max-steps N] [--resume <runDir>] [--no-report] [--out <dir>] [--json]

  user-stampede doctor [--config <config>] [--model-url URL] [--model NAME] [--protocol systemone|openai] [--api-key-env ENV]
  user-stampede verify <runDir> [--sample N] [--json]
  user-stampede init [--out stampede.yaml]

Options:
  -h, --help      Show this help
  -v, --version   Show version
`;

const STARTER_YAML = `# user-stampede starter configuration
url: http://localhost:3000
viewport:
  width: 1280
  height: 800
colorScheme: light

# Optional: save login cookies once with:
#   user-stampede browser start --url http://localhost:3000 --headed
#   user-stampede browser save-state auth.json
# auth:
#   storageState: ./auth.json

# Optional: hide dev toolbars or preview banners from blind screenshots
# hideSelectors:
#   - "#dev-toolbar"

# Configure your own model endpoint (no default model is bundled)
# model:
#   protocol: openai        # "systemone" (discrete numbered stickers) or "openai" (vision chat)
#   baseUrl: http://127.0.0.1:8787/v1
#   model: your-model-name
#   # apiKeyEnv: MY_API_KEY

variants:
  default: {}
  # labeled:
  #   query:
  #     nav: labeled

personas:
  new_user: "First-week user seeing this app for the first time with no training."

tasks:
  - id: billing
    goal: "Find where to view invoices and manage your subscription."
    match:
      urlRegex: "/billing"
`;

function printJson(obj: unknown): void {
  process.stdout.write(`${JSON.stringify(obj, null, 2)}\n`);
}

function buildModelConfigFromFlags(
  values: {
    "model-url"?: string;
    model?: string;
    protocol?: string;
    "api-key-env"?: string;
  },
  fallback?: ModelConfig
): ModelConfig | undefined {
  if (!values["model-url"] && !values.model && !values.protocol && !values["api-key-env"]) {
    return fallback;
  }
  const baseUrl = values["model-url"] ?? fallback?.baseUrl;
  if (!baseUrl) {
    throw new Error(`--model-url is required (no default model endpoint is configured).`);
  }
  const protocolRaw = values.protocol ?? fallback?.protocol ?? "openai";
  if (protocolRaw !== "systemone" && protocolRaw !== "openai") {
    throw new Error(`Invalid --protocol "${protocolRaw}". Expected "systemone" or "openai".`);
  }
  return {
    protocol: protocolRaw as ModelProtocol,
    baseUrl,
    model: values.model ?? fallback?.model,
    apiKeyEnv: values["api-key-env"] ?? fallback?.apiKeyEnv,
    headers: fallback?.headers,
    timeoutMs: fallback?.timeoutMs,
  };
}

function parseCsv(val: string | undefined): string[] | undefined {
  if (!val) return undefined;
  const parts = val.split(",").map((s) => s.trim()).filter(Boolean);
  return parts.length ? parts : undefined;
}

async function handleBrowser(args: string[]): Promise<void> {
  const sub = args[0];
  const rest = args.slice(1);
  if (!sub || sub === "--help" || sub === "-h") {
    process.stdout.write(HELP_TEXT);
    return;
  }

  if (sub === "start") {
    const { values } = parseArgs({
      args: rest,
      options: {
        url: { type: "string" },
        session: { type: "string", default: "default" },
        auth: { type: "string" },
        mode: { type: "string", default: "ruler" },
        vision: { type: "string" },
        width: { type: "string" },
        height: { type: "string" },
        mobile: { type: "boolean", default: false },
        "cdp-url": { type: "string" },
        hide: { type: "string", multiple: true },
        "marker-selector": { type: "string" },
        out: { type: "string" },
        headed: { type: "boolean", default: false },
      },
      strict: true,
    });
    if (!values.url) throw new Error("browser start requires --url <url>");
    if (values.mode !== "ruler" && values.mode !== "markers") {
      throw new Error(`Invalid --mode "${values.mode}". Expected "ruler" or "markers".`);
    }
    const width = values.width ? Number(values.width) : values.mobile ? MOBILE_VIEWPORT.width : 1280;
    const height = values.height ? Number(values.height) : values.mobile ? MOBILE_VIEWPORT.height : 800;
    const result = await startSessionDaemon({
      cliEntryPath: CLI_PATH,
      url: values.url,
      sessionId: values.session,
      authPath: values.auth,
      mode: values.mode as BlindMode,
      vision: values.vision,
      width,
      height,
      mobile: values.mobile,
      cdpUrl: values["cdp-url"],
      hideSelectors: values.hide,
      markerSelector: values["marker-selector"],
      shotDir: values.out,
      headless: !values.headed,
    });
    printJson(result);
    return;
  }

  if (sub === "shot") {
    const { values } = parseArgs({
      args: rest,
      options: {
        session: { type: "string", default: "default" },
        markers: { type: "boolean", default: false },
        ruler: { type: "boolean", default: false },
        vision: { type: "string" },
      },
      strict: true,
    });
    const mode = values.markers ? "markers" : values.ruler ? "ruler" : undefined;
    const payload: Record<string, unknown> = {};
    if (mode) payload.mode = mode;
    if (values.vision) payload.vision = values.vision;
    printJson(await sendSessionCommand(values.session!, "shot", payload));
    return;
  }

  if (sub === "click") {
    const { values, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      options: {
        session: { type: "string", default: "default" },
        marker: { type: "string" },
      },
      strict: true,
    });
    if (values.marker !== undefined) {
      printJson(await sendSessionCommand(values.session!, "click", { marker: Number(values.marker) }));
      return;
    }
    if (positionals.length < 2) {
      throw new Error("browser click requires either --marker <N> or <x> <y> coordinates.");
    }
    printJson(
      await sendSessionCommand(values.session!, "click", {
        x: Number(positionals[0]),
        y: Number(positionals[1]),
      })
    );
    return;
  }

  if (sub === "hover") {
    const { values, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      options: { session: { type: "string", default: "default" } },
      strict: true,
    });
    if (positionals.length < 2) throw new Error("browser hover requires <x> <y> coordinates.");
    printJson(
      await sendSessionCommand(values.session!, "hover", {
        x: Number(positionals[0]),
        y: Number(positionals[1]),
      })
    );
    return;
  }

  if (sub === "scroll") {
    const { values, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      options: { session: { type: "string", default: "default" } },
      strict: true,
    });
    const dy = positionals.length ? Number(positionals[0]) : 350;
    printJson(await sendSessionCommand(values.session!, "scroll", { dy }));
    return;
  }

  if (sub === "type") {
    const { values, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      options: {
        session: { type: "string", default: "default" },
        marker: { type: "string" },
        x: { type: "string" },
        y: { type: "string" },
      },
      strict: true,
    });
    if (!positionals.length) throw new Error("browser type requires <text>.");
    const payload: Record<string, unknown> = { text: positionals.join(" ") };
    if (values.marker !== undefined) payload.marker = Number(values.marker);
    if (values.x !== undefined && values.y !== undefined) {
      payload.x = Number(values.x);
      payload.y = Number(values.y);
    }
    printJson(await sendSessionCommand(values.session!, "type", payload));
    return;
  }

  if (sub === "press") {
    const { values, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      options: { session: { type: "string", default: "default" } },
      strict: true,
    });
    if (!positionals[0]) throw new Error("browser press requires <key> (e.g., Enter, Tab, Escape).");
    printJson(await sendSessionCommand(values.session!, "press", { key: positionals[0] }));
    return;
  }

  if (sub === "back") {
    const { values } = parseArgs({
      args: rest,
      options: { session: { type: "string", default: "default" } },
      strict: true,
    });
    printJson(await sendSessionCommand(values.session!, "back"));
    return;
  }

  if (sub === "goto") {
    const { values, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      options: { session: { type: "string", default: "default" } },
      strict: true,
    });
    if (!positionals[0]) throw new Error("browser goto requires <url>.");
    printJson(await sendSessionCommand(values.session!, "goto", { url: positionals[0] }));
    return;
  }

  if (sub === "save-state") {
    const { values, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      options: { session: { type: "string", default: "default" } },
      strict: true,
    });
    if (!positionals[0]) throw new Error("browser save-state requires <path>.");
    printJson(await sendSessionCommand(values.session!, "save-state", { path: positionals[0] }));
    return;
  }

  if (sub === "stop") {
    const { values } = parseArgs({
      args: rest,
      options: { session: { type: "string", default: "default" } },
      strict: true,
    });
    printJson(await sendSessionCommand(values.session!, "stop"));
    return;
  }

  if (sub === "list") {
    printJson({ v: SCHEMA_VERSION, ok: true, sessions: listSessions() });
    return;
  }

  if (sub === "clean") {
    const { values } = parseArgs({
      args: rest,
      options: { all: { type: "boolean", default: false } },
      strict: true,
    });
    const res = await cleanSessions({ all: values.all });
    printJson({ v: SCHEMA_VERSION, ok: true, ...res });
    return;
  }

  throw new Error(`Unknown browser subcommand: "${sub}".`);
}

async function handleRun(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      scenario: { type: "string" },
      variants: { type: "string" },
      personas: { type: "string" },
      vision: { type: "string" },
      runs: { type: "string" },
      mobile: { type: "boolean", default: false },
      "cdp-url": { type: "string" },
      "model-url": { type: "string" },
      model: { type: "string" },
      protocol: { type: "string" },
      "api-key-env": { type: "string" },
      "max-steps": { type: "string" },
      resume: { type: "string" },
      "no-report": { type: "boolean", default: false },
      out: { type: "string" },
      headed: { type: "boolean", default: false },
      json: { type: "boolean", default: false },
    },
    strict: true,
  });

  const configPath = positionals[0];
  if (!configPath) throw new Error("run requires a config file path: user-stampede run stampede.yaml");

  const config = loadConfig(configPath);
  const model = buildModelConfigFromFlags(values, config.model);
  const result = await runStampede({
    config,
    scenario: values.scenario,
    variants: parseCsv(values.variants),
    personas: parseCsv(values.personas),
    visions: parseCsv(values.vision),
    runs: values.runs ? Number(values.runs) : undefined,
    maxSteps: values["max-steps"] ? Number(values["max-steps"]) : undefined,
    mobile: values.mobile,
    cdpUrl: values["cdp-url"],
    noReport: values["no-report"],
    model,
    outDir: values.out,
    resumeDir: values.resume,
    headless: !values.headed,
  });

  if (values.json) {
    printJson(result);
  } else {
    process.stdout.write(`${formatSummaryTable(result.summary)}\n\n`);
    process.stdout.write(`Journal: ${result.journalPath}\n`);
    if (result.reportPath) process.stdout.write(`Report:  ${result.reportPath}\n`);
    process.stdout.write(`Verify:  user-stampede verify ${result.runDir} --sample 5\n`);
  }
}

async function handleDoctor(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: {
      config: { type: "string" },
      "model-url": { type: "string" },
      model: { type: "string" },
      protocol: { type: "string" },
      "api-key-env": { type: "string" },
      json: { type: "boolean", default: false },
    },
    strict: true,
  });
  const cfgModel = values.config ? loadConfig(values.config).model : undefined;
  const modelCfg = buildModelConfigFromFlags(values, cfgModel);
  if (!modelCfg) {
    throw new Error("doctor requires --model-url (or --config pointing to a file with a model: block).");
  }
  const client = createModelClient(modelCfg);
  const res = await doctorCheck(client);
  if (values.json) {
    printJson(res);
  } else if (res.ok) {
    process.stdout.write(
      `OK (${res.ms}ms) — ${res.protocol} @ ${res.baseUrl}${res.model ? ` [${res.model}]` : ""}\n` +
        `Action: ${JSON.stringify(res.decision?.action)} (confidence: ${res.decision?.confidence ?? "n/a"})\n`
    );
  } else {
    process.stdout.write(
      `FAIL (${res.ms}ms) — ${res.protocol} @ ${res.baseUrl}: ${res.error}\n`
    );
  }
  if (!res.ok) process.exitCode = 1;
}

async function handleVerify(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      sample: { type: "string", default: "5" },
      json: { type: "boolean", default: false },
    },
    strict: true,
  });
  const runDir = positionals[0];
  if (!runDir) throw new Error("verify requires a run directory: user-stampede verify runs/<id>");
  const journalPath = path.join(path.resolve(runDir), "journal.jsonl");
  if (!fs.existsSync(journalPath)) {
    throw new Error(`No journal.jsonl found in ${path.resolve(runDir)}`);
  }
  const entries = readJournal(journalPath);
  const sampleCount = Number(values.sample);
  const samples = sampleTrialsForVerify(entries, sampleCount);
  const summary = summarizeJournal(entries);

  if (values.json) {
    printJson({ v: SCHEMA_VERSION, ok: true, runDir: path.resolve(runDir), summary, samples });
    return;
  }

  process.stdout.write(`Verifying ${samples.length} of ${summary.totalTrials} trial(s) in ${path.resolve(runDir)}\n\n`);
  for (const s of samples) {
    const status = s.error ? "ERR " : s.passed ? "PASS" : "FAIL";
    const exists = s.finalScreenshotPath && fs.existsSync(s.finalScreenshotPath);
    process.stdout.write(
      `[${status}] ${s.variant} | ${s.persona} | ${s.taskId} (${s.clicks} click(s), ${s.steps} step(s))\n` +
        `       Goal: ${s.goal}\n` +
        `       Shot: ${s.finalScreenshotPath || "(none)"}${exists ? "" : " [MISSING]"}\n` +
        (s.error ? `       Err:  ${s.error}\n` : "")
    );
  }
}

function handleInit(args: string[]): void {
  const { values } = parseArgs({
    args,
    options: { out: { type: "string", default: "stampede.yaml" } },
    strict: true,
  });
  const outPath = path.resolve(values.out!);
  if (fs.existsSync(outPath)) {
    throw new Error(`Refusing to overwrite existing file: ${outPath}`);
  }
  fs.writeFileSync(outPath, STARTER_YAML, "utf8");
  process.stdout.write(`Created ${outPath}\n`);
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === "--help" || cmd === "-h") {
    process.stdout.write(HELP_TEXT);
    return;
  }
  if (cmd === "--version" || cmd === "-v") {
    process.stdout.write(`${VERSION}\n`);
    return;
  }
  if (cmd === "__daemon") {
    await runDaemonProcess(rest[0] || "{}");
    return;
  }
  if (cmd === "browser") {
    await handleBrowser(rest);
    return;
  }
  if (cmd === "run") {
    await handleRun(rest);
    return;
  }
  if (cmd === "doctor") {
    await handleDoctor(rest);
    return;
  }
  if (cmd === "verify") {
    await handleVerify(rest);
    return;
  }
  if (cmd === "init") {
    handleInit(rest);
    return;
  }
  throw new Error(`Unknown command "${cmd}". Run "user-stampede --help" for usage.`);
}

main().catch((err) => {
  process.stderr.write(`Error: ${(err as Error).message}\n`);
  process.exit(1);
});
