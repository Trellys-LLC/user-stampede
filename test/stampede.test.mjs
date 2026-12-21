import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  SCHEMA_VERSION,
  findChromiumExecutable,
  formatSummaryTable,
  loadConfig,
  readJournal,
  resolveScenario,
  runStampede,
} from "../dist/index.js";

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI_PATH = path.join(ROOT, "dist", "cli.js");

const SECRET_ARIA_BILLING = "SUPER_SECRET_ARIA_BILLING_LABEL_XYZ";
const SECRET_ARIA_TEAM = "SUPER_SECRET_ARIA_TEAM_LABEL_ABC";
const SECRET_TEXT_BILLING = "SECRET_VISIBLE_TEXT_INVOICES";
const SECRET_TEXT_TEAM = "SECRET_VISIBLE_TEXT_TEAMMATES";

let appServer;
let appUrl;
let modelServer;
let modelUrl;
let tmpDir;
const receivedPayloads = [];

async function runCli(args, extraEnv = {}) {
  const env = {
    ...process.env,
    USER_STAMPEDE_HOME: path.join(tmpDir, "stampede-home"),
    ...extraEnv,
  };
  const { stdout, stderr } = await execFileAsync(process.execPath, [CLI_PATH, ...args], {
    env,
    timeout: 30_000,
  });
  return { stdout, stderr };
}

before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "user-stampede-test-"));

  // Local test web app with icons & labeled variants and deliberate secret ARIA/text labels
  appServer = http.createServer((req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    if (u.pathname === "/billing") {
      res.end("<html><body><h1>Billing Page</h1><div id='billing-ok'>Invoices ready</div></body></html>");
      return;
    }
    if (u.pathname === "/team") {
      res.end("<html><body><h1>Team Page</h1><div id='team-ok'>Team roster</div></body></html>");
      return;
    }
    const nav = u.searchParams.get("nav") || "icons";
    const billingContent = nav === "labeled" ? SECRET_TEXT_BILLING : "&#128179;";
    const teamContent = nav === "labeled" ? SECRET_TEXT_TEAM : "&#128101;";
    res.end(`<!doctype html>
      <html>
        <body style="margin:0;font-family:sans-serif;display:flex;">
          <aside style="width:180px;padding:16px;background:#f3f4f6;display:flex;flex-direction:column;gap:12px;">
            <a id="nav-billing" href="/billing" aria-label="${SECRET_ARIA_BILLING}" title="Billing tooltip"
               style="display:block;padding:12px;background:#2563eb;color:#fff;text-decoration:none;border-radius:6px;">${billingContent}</a>
            <a id="nav-team" href="/team" aria-label="${SECRET_ARIA_TEAM}" title="Team tooltip"
               style="display:block;padding:12px;background:#059669;color:#fff;text-decoration:none;border-radius:6px;">${teamContent}</a>
          </aside>
          <main style="padding:24px;">
            <h1>Home (${nav})</h1>
            <div id="dev-toolbar" style="padding:8px;background:#fee2e2;">DEV BAR</div>
          </main>
        </body>
      </html>`);
  });
  await new Promise((resolve) => appServer.listen(0, "127.0.0.1", resolve));
  appUrl = `http://127.0.0.1:${appServer.address().port}`;

  // Mock model server supporting both systemone & openai protocols, recording all payloads
  modelServer = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    receivedPayloads.push({ path: req.url, body });

    res.writeHead(200, { "Content-Type": "application/json" });
    if (req.url?.includes("/systemone")) {
      const stateStr = String(body.state || "");
      const choice = stateStr.toLowerCase().includes("team") ? "btn_2" : "btn_1";
      res.end(
        JSON.stringify({
          answers: {
            next_action: {
              choice,
              confidence: 0.91,
              probabilities: { btn_1: choice === "btn_1" ? 0.91 : 0.09, btn_2: choice === "btn_2" ? 0.91 : 0.09 },
            },
          },
          ms: 12,
        })
      );
      return;
    }

    // OpenAI-compatible vision chat
    const promptText = body.messages?.[0]?.content?.[0]?.text || "";
    if (promptText.includes("pixel ruler")) {
      res.end(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ action: "click", x: 60, y: 40 }) } }],
        })
      );
      return;
    }
    res.end(
      JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ choice: "btn_1" }) } }],
      })
    );
  });
  await new Promise((resolve) => modelServer.listen(0, "127.0.0.1", resolve));
  modelUrl = `http://127.0.0.1:${modelServer.address().port}`;
});

after(async () => {
  appServer?.close();
  modelServer?.close();
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("zero-dependency packaging & discovery", () => {
  it("has no playwright dependency and auto-discovers a local Chromium binary", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
    assert.equal("playwright" in (pkg.dependencies || {}), false);
    assert.equal("playwright-core" in (pkg.dependencies || {}), false);
    const exe = findChromiumExecutable();
    assert.ok(fs.existsSync(exe), `Expected discovered browser binary to exist: ${exe}`);
  });
});

describe("config validation", () => {
  it("rejects unknown YAML keys loudly", () => {
    const badPath = path.join(tmpDir, "bad.yaml");
    fs.writeFileSync(
      badPath,
      `url: http://localhost:3000\nunknownTopKey: true\ntasks:\n  - id: t1\n    goal: "Test"\n    match:\n      urlRegex: "/ok"\n`
    );
    assert.throws(() => loadConfig(badPath), /unknownTopKey/);
  });

  it("resolves built-in presets and explains ab-compare / monte-carlo flags", () => {
    const cfg = {
      url: "http://localhost:3000",
      tasks: [{ id: "t1", goal: "g", match: { urlRegex: "/x" } }],
    };
    assert.equal(resolveScenario("first-click", cfg).maxSteps, 1);
    assert.equal(resolveScenario("icon-clarity", cfg).mode, "markers");
    assert.equal(resolveScenario("full-walk", cfg).allowHover, true);
    assert.throws(() => resolveScenario("ab-compare", cfg), /--variants/);
    assert.throws(() => resolveScenario("monte-carlo", cfg), /--runs/);
  });
});

describe("batch runner & zero DOM leakage", () => {
  it("runs A/B + repeat sweep, leaks zero DOM/ARIA/URLs, writes valid journal, and supports resume", async () => {
    receivedPayloads.length = 0;
    const runDir = path.join(tmpDir, "batch-run");
    const cfg = {
      url: appUrl,
      viewport: { width: 800, height: 600 },
      hideSelectors: ["#dev-toolbar"],
      settleMs: 50,
      variants: {
        icons: { query: { nav: "icons" } },
        labeled: { query: { nav: "labeled" } },
      },
      personas: {
        new_hire: "New user with zero training.",
      },
      tasks: [
        { id: "billing", goal: "Find invoices", match: { urlRegex: "/billing" } },
        { id: "team", goal: "Manage team", match: { selectorVisible: "#team-ok" } },
      ],
      model: { protocol: "systemone", baseUrl: modelUrl },
    };

    const res = await runStampede({
      config: cfg,
      scenario: "first-click",
      runs: 2,
      outDir: runDir,
    });

    assert.equal(res.v, SCHEMA_VERSION);
    assert.equal(res.summary.totalTrials, 8);
    assert.equal(res.summary.passed, 8);
    assert.equal(res.summary.variants.length, 2);
    assert.ok(res.summary.abDelta);
    assert.ok(formatSummaryTable(res.summary).includes("A/B delta"));

    // Verify journal schema and evidence screenshots
    const entries = readJournal(res.journalPath);
    const ends = entries.filter((e) => e.event === "trial_end");
    assert.equal(ends.length, 8);
    for (const e of ends) {
      assert.equal(e.v, 1);
      assert.ok(fs.existsSync(e.finalScreenshotPath), `missing final shot: ${e.finalScreenshotPath}`);
    }

    // CRITICAL: verify zero DOM/ARIA/URL leakage in EVERY payload sent to the model
    assert.ok(receivedPayloads.length >= 8);
    for (const p of receivedPayloads) {
      // Strip image base64 before string check so we test all metadata/text fields
      const cloned = { ...p.body, images: [] };
      const serialized = JSON.stringify(cloned);
      assert.ok(!serialized.includes(SECRET_ARIA_BILLING), "Leaked billing aria-label!");
      assert.ok(!serialized.includes(SECRET_ARIA_TEAM), "Leaked team aria-label!");
      assert.ok(!serialized.includes(SECRET_TEXT_BILLING), "Leaked billing button text!");
      assert.ok(!serialized.includes(SECRET_TEXT_TEAM), "Leaked team button text!");
      assert.ok(!serialized.includes(appUrl), "Leaked target URL!");
      assert.ok(!serialized.includes("/billing"), "Leaked href path!");
    }

    // Verify --resume skips completed trials without calling model again
    const beforeResumeCalls = receivedPayloads.length;
    const resumed = await runStampede({
      config: cfg,
      scenario: "first-click",
      runs: 2,
      resumeDir: runDir,
    });
    assert.equal(receivedPayloads.length, beforeResumeCalls);
    assert.equal(resumed.summary.totalTrials, 8);
  });

  it("supports openai protocol in ruler mode without leaking DOM/ARIA", async () => {
    receivedPayloads.length = 0;
    const res = await runStampede({
      config: {
        url: appUrl,
        viewport: { width: 800, height: 600 },
        settleMs: 50,
        mode: "ruler",
        tasks: [{ id: "billing", goal: "Find invoices", match: { urlRegex: "/billing" } }],
        model: { protocol: "openai", baseUrl: modelUrl, model: "mock-vision" },
      },
      scenario: "full-walk",
      maxSteps: 2,
      outDir: path.join(tmpDir, "openai-ruler-run"),
    });
    assert.equal(res.summary.passed, 1);
    assert.equal(receivedPayloads.length, 1);
    const promptOnly = receivedPayloads[0].body.messages[0].content[0].text;
    assert.ok(!promptOnly.includes(SECRET_ARIA_BILLING));
    assert.ok(!promptOnly.includes(appUrl));
  });

  it("restricts custom scenario ctx (never exposes raw Playwright page)", async () => {
    const scenarioFile = path.join(tmpDir, "custom.mjs");
    const markerOut = path.join(tmpDir, "custom-check.json");
    fs.writeFileSync(
      scenarioFile,
      `import fs from "node:fs";
       export async function run(ctx) {
         await ctx.browser.goto("/");
         const shot = await ctx.browser.shot("markers");
         const report = {
           hasPage: "page" in ctx || "page" in ctx.browser,
           hasContext: "context" in ctx || "context" in ctx.browser,
           hasMarkersArray: "markers" in shot,
           markerCount: shot.markerCount,
         };
         fs.writeFileSync(${JSON.stringify(markerOut)}, JSON.stringify(report));
       }`
    );
    await runStampede({
      config: {
        url: appUrl,
        settleMs: 50,
        tasks: [{ id: "t1", goal: "test", match: { urlRegex: "/billing" } }],
        model: { protocol: "systemone", baseUrl: modelUrl },
      },
      scenario: scenarioFile,
      outDir: path.join(tmpDir, "custom-run"),
    });
    const report = JSON.parse(fs.readFileSync(markerOut, "utf8"));
    assert.equal(report.hasPage, false);
    assert.equal(report.hasContext, false);
    assert.equal(report.hasMarkersArray, false);
    assert.equal(report.markerCount, 2);
  });
});

describe("CLI end-to-end", () => {
  it("runs doctor, verify, and full browser daemon lifecycle cleanly", async () => {
    // 1. doctor
    const doc = await runCli(["doctor", "--model-url", modelUrl, "--protocol", "systemone", "--json"]);
    const docJson = JSON.parse(doc.stdout);
    assert.equal(docJson.v, 1);
    assert.equal(docJson.ok, true);

    // 2. verify against batch-run
    const ver = await runCli(["verify", path.join(tmpDir, "batch-run"), "--sample", "2", "--json"]);
    const verJson = JSON.parse(ver.stdout);
    assert.equal(verJson.v, 1);
    assert.equal(verJson.samples.length, 2);
    assert.ok(fs.existsSync(verJson.samples[0].finalScreenshotPath));

    // 3. browser daemon lifecycle (start -> shot markers -> click marker -> shot ruler -> hover -> save-state -> list -> stop)
    const sid = "smoke1";
    const start = JSON.parse(
      (await runCli(["browser", "start", "--session", sid, "--url", appUrl, "--mode", "markers"])).stdout
    );
    assert.equal(start.v, 1);
    assert.equal(start.ok, true);
    assert.equal("url" in start, false);
    assert.equal(start.markerCount, 2);
    assert.ok(fs.existsSync(start.screenshot));

    const clicked = JSON.parse(
      (await runCli(["browser", "click", "--session", sid, "--marker", "1"])).stdout
    );
    assert.equal(clicked.navigated, true);
    assert.equal("url" in clicked, false);
    assert.ok(fs.existsSync(clicked.screenshot));

    const ruled = JSON.parse((await runCli(["browser", "shot", "--session", sid, "--ruler"])).stdout);
    assert.equal(ruled.mode, "ruler");
    assert.ok(fs.existsSync(ruled.screenshot));

    const hovered = JSON.parse((await runCli(["browser", "hover", "--session", sid, "50", "50"])).stdout);
    assert.equal(hovered.ok, true);

    const statePath = path.join(tmpDir, "saved-state.json");
    const saved = JSON.parse(
      (await runCli(["browser", "save-state", "--session", sid, statePath])).stdout
    );
    assert.equal(saved.ok, true);
    assert.ok(fs.existsSync(statePath));
    const stateJson = JSON.parse(fs.readFileSync(statePath, "utf8"));
    assert.ok(Array.isArray(stateJson.cookies));
    assert.ok(Array.isArray(stateJson.origins));

    const listed = JSON.parse((await runCli(["browser", "list"])).stdout);
    assert.ok(listed.sessions.some((s) => s.sessionId === sid && s.alive === true));

    const stopped = JSON.parse((await runCli(["browser", "stop", "--session", sid])).stdout);
    assert.equal(stopped.stopped, true);

    // Reload saved auth state into a fresh session to confirm round-trip works
    const sid2 = "smoke2";
    const start2 = JSON.parse(
      (await runCli(["browser", "start", "--session", sid2, "--url", appUrl, "--auth", statePath])).stdout
    );
    assert.equal(start2.ok, true);
    await runCli(["browser", "stop", "--session", sid2]);

    // Wait briefly and verify no active sessions remain
    await new Promise((r) => setTimeout(r, 150));
    const afterList = JSON.parse((await runCli(["browser", "list"])).stdout);
    assert.equal(afterList.sessions.filter((s) => s.alive).length, 0);
  });
});
