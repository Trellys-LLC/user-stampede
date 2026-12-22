import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { BlindBrowser, type BlindSession } from "./browser.js";
import { DEFAULT_MARKER_SELECTOR, DEFAULT_SETTLE_MS } from "./config.js";
import { SCHEMA_VERSION, type BlindMode, type JudgeShot } from "./types.js";
import { resolveVisionProfile } from "./vision.js";

export interface SessionRecord {
  v: typeof SCHEMA_VERSION;
  sessionId: string;
  pid: number;
  port: number;
  token: string;
  startedAt: string;
  lastActivityAt: string;
  mode: BlindMode;
  viewport: { width: number; height: number };
  shotDir: string;
}

export interface StartDaemonOptions {
  cliEntryPath: string;
  url: string;
  sessionId?: string;
  authPath?: string;
  mode?: BlindMode;
  vision?: string;
  width?: number;
  height?: number;
  mobile?: boolean;
  hideSelectors?: string[];
  markerSelector?: string;
  shotDir?: string;
  headless?: boolean;
  executablePath?: string;
  cdpUrl?: string;
  idleMs?: number;
}

export function getStampedeHome(): string {
  return process.env.USER_STAMPEDE_HOME || path.join(os.homedir(), ".user-stampede");
}

function getSessionsDir(): string {
  const dir = path.join(getStampedeHome(), "sessions");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function getSessionFilePath(sessionId: string): string {
  const safe = sessionId.replace(/[^a-zA-Z0-9_-]/g, "_");
  return path.join(getSessionsDir(), `${safe}.json`);
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function readSessionRecord(sessionId: string): SessionRecord | null {
  const file = getSessionFilePath(sessionId);
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as SessionRecord;
  } catch {
    return null;
  }
}

export function listSessions(): Array<SessionRecord & { alive: boolean }> {
  const dir = getSessionsDir();
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".json"));
  const out: Array<SessionRecord & { alive: boolean }> = [];
  for (const f of files) {
    try {
      const rec = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")) as SessionRecord;
      out.push({ ...rec, alive: isPidAlive(rec.pid) });
    } catch {}
  }
  return out;
}

export async function cleanSessions(opts: { all?: boolean } = {}): Promise<{ removed: string[]; stopped: string[] }> {
  const sessions = listSessions();
  const removed: string[] = [];
  const stopped: string[] = [];
  for (const s of sessions) {
    if (!s.alive) {
      fs.rmSync(getSessionFilePath(s.sessionId), { force: true });
      removed.push(s.sessionId);
      continue;
    }
    if (opts.all) {
      try {
        await sendSessionCommand(s.sessionId, "stop");
        stopped.push(s.sessionId);
      } catch {
        try {
          process.kill(s.pid, "SIGTERM");
        } catch {}
        fs.rmSync(getSessionFilePath(s.sessionId), { force: true });
        stopped.push(s.sessionId);
      }
    }
  }
  return { removed, stopped };
}

export async function sendSessionCommand(
  sessionId: string,
  command: string,
  payload: Record<string, unknown> = {}
): Promise<Record<string, unknown>> {
  const rec = readSessionRecord(sessionId);
  if (!rec) {
    throw new Error(`Session "${sessionId}" not found. Run: user-stampede browser start --url <url>`);
  }
  if (!isPidAlive(rec.pid)) {
    fs.rmSync(getSessionFilePath(sessionId), { force: true });
    throw new Error(`Session "${sessionId}" is no longer running (stale record cleaned). Start a new session.`);
  }
  const res = await fetch(`http://127.0.0.1:${rec.port}/${command}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Stampede-Token": rec.token,
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new Error(`Unexpected response from session "${sessionId}": ${text.slice(0, 200)}`);
  }
  if (!res.ok) {
    throw new Error(String(data.error ?? `Session command "${command}" failed (${res.status})`));
  }
  return data;
}

export async function startSessionDaemon(opts: StartDaemonOptions): Promise<Record<string, unknown>> {
  const sessionId = opts.sessionId || "default";
  const existing = readSessionRecord(sessionId);
  if (existing && isPidAlive(existing.pid)) {
    await sendSessionCommand(sessionId, "stop").catch(() => {});
  } else if (existing) {
    fs.rmSync(getSessionFilePath(sessionId), { force: true });
  }

  const token = crypto.randomBytes(16).toString("hex");
  const shotDir = path.resolve(opts.shotDir || path.join(getStampedeHome(), "shots", sessionId));
  fs.mkdirSync(shotDir, { recursive: true });

  const cfgPayload = JSON.stringify({
    sessionId,
    token,
    url: opts.url,
    authPath: opts.authPath ? path.resolve(opts.authPath) : undefined,
    mode: opts.mode ?? "ruler",
    vision: resolveVisionProfile(opts.vision).id,
    width: opts.width ?? 1280,
    height: opts.height ?? 800,
    mobile: Boolean(opts.mobile),
    hideSelectors: opts.hideSelectors ?? [],
    markerSelector: opts.markerSelector ?? DEFAULT_MARKER_SELECTOR,
    shotDir,
    headless: opts.headless ?? true,
    executablePath: opts.executablePath,
    cdpUrl: opts.cdpUrl,
    idleMs: opts.idleMs ?? 30 * 60 * 1000,
  });

  const child = spawn(process.execPath, [opts.cliEntryPath, "__daemon", cfgPayload], {
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: process.env,
  });

  return new Promise<Record<string, unknown>>((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill("SIGTERM");
      } catch {}
      reject(new Error(`Timed out waiting for browser daemon to start. stderr: ${stderr.trim()}`));
    }, 25_000);

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
      const lines = stdout.split(/\r?\n/);
      for (const line of lines) {
        if (line.startsWith("STAMPEDE_READY ")) {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          try {
            const ready = JSON.parse(line.slice("STAMPEDE_READY ".length)) as Record<string, unknown>;
            child.stdout?.destroy();
            child.stderr?.destroy();
            child.unref();
            resolve(ready);
          } catch (err) {
            reject(err);
          }
          return;
        }
      }
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });

    child.on("exit", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`Browser daemon exited early (code ${code}). stderr: ${stderr.trim()}`));
    });
  });
}

export async function runDaemonProcess(configJson: string): Promise<void> {
  const cfg = JSON.parse(configJson) as {
    sessionId: string;
    token: string;
    url: string;
    authPath?: string;
    mode: BlindMode;
    vision?: string;
    width: number;
    height: number;
    mobile?: boolean;
    hideSelectors: string[];
    markerSelector: string;
    shotDir: string;
    headless: boolean;
    executablePath?: string;
    cdpUrl?: string;
    idleMs: number;
  };

  const browser = await BlindBrowser.launch({
    headless: cfg.headless,
    executablePath: cfg.executablePath,
    cdpUrl: cfg.cdpUrl,
  });

  const session: BlindSession = await browser.newSession({
    viewport: { width: cfg.width, height: cfg.height, mobile: Boolean(cfg.mobile) },
    mobile: Boolean(cfg.mobile),
    vision: cfg.vision,
    storageState: cfg.authPath,
    hideSelectors: cfg.hideSelectors,
    markerSelector: cfg.markerSelector,
    settleMs: DEFAULT_SETTLE_MS,
  });

  await session.goto(cfg.url, DEFAULT_SETTLE_MS);

  let step = 0;
  let currentMode: BlindMode = cfg.mode;
  let currentVision: string = resolveVisionProfile(cfg.vision).id;
  let lastJudgeShot: JudgeShot | null = null;
  let lastActivityAt = Date.now();
  const sessionFile = getSessionFilePath(cfg.sessionId);

  async function takeShot(mode: BlindMode, visionOverride?: string): Promise<Record<string, unknown>> {
    currentMode = mode;
    if (visionOverride) currentVision = resolveVisionProfile(visionOverride).id;
    const ext = mode === "ruler" ? "png" : "jpg";
    const filePath = path.join(cfg.shotDir, `step_${String(step).padStart(3, "0")}.${ext}`);
    const judge = await session.captureShot(filePath, mode, cfg.markerSelector, currentVision);
    lastJudgeShot = judge;
    const blind = session.toBlindShot(judge);
    return {
      v: SCHEMA_VERSION,
      ok: true,
      session: cfg.sessionId,
      step,
      mode,
      vision: currentVision,
      screenshot: blind.screenshotPath,
      viewport: blind.viewport,
      ...(blind.mode === "markers" ? { markerCount: blind.markerCount } : {}),
    };
  }

  let shuttingDown = false;
  async function shutdown(exitCode = 0): Promise<void> {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(idleTimer);
    server.close();
    fs.rmSync(sessionFile, { force: true });
    await session.close().catch(() => {});
    await browser.close().catch(() => {});
    process.exit(exitCode);
  }

  const idleTimer = setInterval(() => {
    if (Date.now() - lastActivityAt > cfg.idleMs) {
      void shutdown(0);
    }
  }, 30_000);
  idleTimer.unref();

  process.on("SIGTERM", () => void shutdown(0));
  process.on("SIGINT", () => void shutdown(0));

  const server = http.createServer(async (req, res) => {
    const authHeader = req.headers["x-stampede-token"];
    if (authHeader !== cfg.token) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ v: SCHEMA_VERSION, ok: false, error: "Unauthorized" }));
      return;
    }

    lastActivityAt = Date.now();
    const cmd = (req.url || "/").replace(/^\/+/, "").split("?")[0];
    let rawBody = "";
    for await (const chunk of req) rawBody += chunk;
    let body: Record<string, unknown> = {};
    if (rawBody.trim()) {
      try {
        body = JSON.parse(rawBody) as Record<string, unknown>;
      } catch {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ v: SCHEMA_VERSION, ok: false, error: "Invalid JSON body" }));
        return;
      }
    }

    const reply = (status: number, obj: Record<string, unknown>) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(obj));
    };

    try {
      if (cmd === "stop") {
        reply(200, { v: SCHEMA_VERSION, ok: true, session: cfg.sessionId, stopped: true });
        setTimeout(() => void shutdown(0), 20);
        return;
      }

      if (cmd === "shot") {
        const mode: BlindMode =
          body.mode === "markers" || body.mode === "ruler" ? body.mode : currentMode;
        const vision = typeof body.vision === "string" ? body.vision : undefined;
        reply(200, await takeShot(mode, vision));
        return;
      }

      if (cmd === "click") {
        let navigated = false;
        if (typeof body.marker === "number") {
          if (!lastJudgeShot || lastJudgeShot.markers.length === 0) {
            throw new Error("No numbered markers available. Take a shot with --markers first.");
          }
          navigated = await session.clickMarker(body.marker, lastJudgeShot.markers, DEFAULT_SETTLE_MS);
        } else if (typeof body.x === "number" && typeof body.y === "number") {
          navigated = await session.click(body.x, body.y, DEFAULT_SETTLE_MS);
        } else {
          throw new Error("click requires either marker or (x, y) coordinates.");
        }
        step += 1;
        const shot = await takeShot(currentMode);
        reply(200, { ...shot, navigated });
        return;
      }

      if (cmd === "hover") {
        if (typeof body.x !== "number" || typeof body.y !== "number") {
          throw new Error("hover requires numeric x and y coordinates.");
        }
        await session.hover(body.x, body.y);
        step += 1;
        reply(200, await takeShot(currentMode));
        return;
      }

      if (cmd === "scroll") {
        const dy = typeof body.dy === "number" ? body.dy : 350;
        await session.scroll(dy);
        step += 1;
        reply(200, await takeShot(currentMode));
        return;
      }

      if (cmd === "type") {
        if (typeof body.text !== "string") {
          throw new Error("type requires a text string.");
        }
        if (typeof body.marker === "number") {
          if (!lastJudgeShot || lastJudgeShot.markers.length === 0) {
            throw new Error("No numbered markers available. Take a shot with --markers first.");
          }
          await session.typeText(body.text, { marker: body.marker, markers: lastJudgeShot.markers }, DEFAULT_SETTLE_MS);
        } else if (typeof body.x === "number" && typeof body.y === "number") {
          await session.typeText(body.text, { x: body.x, y: body.y }, DEFAULT_SETTLE_MS);
        } else {
          await session.typeText(body.text, undefined, DEFAULT_SETTLE_MS);
        }
        step += 1;
        reply(200, await takeShot(currentMode));
        return;
      }

      if (cmd === "press") {
        if (typeof body.key !== "string" || !body.key.trim()) {
          throw new Error("press requires a key name (e.g., Enter, Tab, Escape).");
        }
        const navigated = await session.pressKey(body.key.trim(), DEFAULT_SETTLE_MS);
        step += 1;
        const shot = await takeShot(currentMode);
        reply(200, { ...shot, navigated });
        return;
      }

      if (cmd === "back") {
        const navigated = await session.goBack(DEFAULT_SETTLE_MS);
        step += 1;
        const shot = await takeShot(currentMode);
        reply(200, { ...shot, navigated });
        return;
      }

      if (cmd === "goto") {
        if (typeof body.url !== "string" || !body.url.trim()) {
          throw new Error("goto requires a url string.");
        }
        await session.goto(body.url, DEFAULT_SETTLE_MS);
        step += 1;
        reply(200, await takeShot(currentMode));
        return;
      }

      if (cmd === "save-state") {
        if (typeof body.path !== "string" || !body.path.trim()) {
          throw new Error("save-state requires a destination file path.");
        }
        const saved = await session.saveState(body.path);
        reply(200, { v: SCHEMA_VERSION, ok: true, session: cfg.sessionId, savedPath: saved });
        return;
      }

      reply(404, { v: SCHEMA_VERSION, ok: false, error: `Unknown daemon command: ${cmd}` });
    } catch (err) {
      reply(400, { v: SCHEMA_VERSION, ok: false, error: (err as Error).message });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Failed to bind daemon socket.");
  }

  const record: SessionRecord = {
    v: SCHEMA_VERSION,
    sessionId: cfg.sessionId,
    pid: process.pid,
    port: addr.port,
    token: cfg.token,
    startedAt: new Date().toISOString(),
    lastActivityAt: new Date().toISOString(),
    mode: cfg.mode,
    viewport: { width: cfg.width, height: cfg.height },
    shotDir: cfg.shotDir,
  };
  fs.writeFileSync(sessionFile, JSON.stringify(record, null, 2), "utf8");

  const initialShot = await takeShot(cfg.mode);
  process.stdout.write(`STAMPEDE_READY ${JSON.stringify(initialShot)}\n`);
}
