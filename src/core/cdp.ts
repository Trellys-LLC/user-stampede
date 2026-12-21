import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";

export interface CdpMessage {
  id?: number;
  sessionId?: string;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code: number; message: string; data?: unknown };
}

type EventHandler = (params: Record<string, unknown>) => void;

export interface ChromeLaunchOptions {
  headless?: boolean;
  executablePath?: string;
  cdpUrl?: string;
}

export interface ChromeCdpHandle {
  cdp: CdpConnection;
  executablePath: string;
  wsUrl: string;
  close(): Promise<void>;
}

function listPlaywrightCacheBinaries(cacheRoot: string): string[] {
  if (!fs.existsSync(cacheRoot)) return [];
  let entries: string[];
  try {
    entries = fs.readdirSync(cacheRoot);
  } catch {
    return [];
  }

  const parseRev = (dir: string): number => {
    const m = dir.match(/(\d+)$/);
    return m ? Number(m[1]) : 0;
  };

  const fullDirs = entries
    .filter((e) => /^chromium-\d+$/.test(e))
    .sort((a, b) => parseRev(b) - parseRev(a));
  const shellDirs = entries
    .filter((e) => /^chromium_headless_shell-\d+$/.test(e))
    .sort((a, b) => parseRev(b) - parseRev(a));

  const candidates: string[] = [];
  for (const dir of fullDirs) {
    const base = path.join(cacheRoot, dir);
    candidates.push(
      path.join(base, "chrome-mac-arm64", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"),
      path.join(base, "chrome-mac", "Chromium.app", "Contents", "MacOS", "Chromium"),
      path.join(base, "chrome-linux", "chrome"),
      path.join(base, "chrome-win", "chrome.exe")
    );
  }
  for (const dir of shellDirs) {
    const base = path.join(cacheRoot, dir);
    candidates.push(
      path.join(base, "chrome-headless-shell-mac-arm64", "chrome-headless-shell"),
      path.join(base, "chrome-headless-shell-linux64", "chrome-headless-shell"),
      path.join(base, "chrome-headless-shell-win64", "chrome-headless-shell.exe")
    );
  }
  return candidates;
}

export function findChromiumExecutable(explicitPath?: string): string {
  if (explicitPath) {
    if (!fs.existsSync(explicitPath)) {
      throw new Error(`Chromium executable not found at explicit path: ${explicitPath}`);
    }
    return explicitPath;
  }

  const envPath = process.env.CHROME_PATH || process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  if (envPath) {
    if (!fs.existsSync(envPath)) {
      throw new Error(`Chromium executable not found at CHROME_PATH: ${envPath}`);
    }
    return envPath;
  }

  const candidates: string[] = [];
  const home = os.homedir();

  if (process.platform === "darwin") {
    const roots = ["/Applications", path.join(home, "Applications")];
    for (const root of roots) {
      candidates.push(
        path.join(root, "Google Chrome.app", "Contents", "MacOS", "Google Chrome"),
        path.join(root, "Brave Browser.app", "Contents", "MacOS", "Brave Browser"),
        path.join(root, "Microsoft Edge.app", "Contents", "MacOS", "Microsoft Edge"),
        path.join(root, "Arc.app", "Contents", "MacOS", "Arc"),
        path.join(root, "Chromium.app", "Contents", "MacOS", "Chromium")
      );
    }
    candidates.push(...listPlaywrightCacheBinaries(path.join(home, "Library", "Caches", "ms-playwright")));
  } else if (process.platform === "linux") {
    candidates.push(
      "/usr/bin/google-chrome",
      "/usr/bin/google-chrome-stable",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/snap/bin/chromium"
    );
    candidates.push(...listPlaywrightCacheBinaries(path.join(home, ".cache", "ms-playwright")));
  } else if (process.platform === "win32") {
    const roots = [
      process.env.PROGRAMFILES,
      process.env["PROGRAMFILES(X86)"],
      process.env.LOCALAPPDATA,
    ].filter((v): v is string => Boolean(v));
    for (const root of roots) {
      candidates.push(
        path.join(root, "Google", "Chrome", "Application", "chrome.exe"),
        path.join(root, "Microsoft", "Edge", "Application", "msedge.exe"),
        path.join(root, "BraveSoftware", "Brave-Browser", "Application", "brave.exe")
      );
    }
    if (process.env.LOCALAPPDATA) {
      candidates.push(...listPlaywrightCacheBinaries(path.join(process.env.LOCALAPPDATA, "ms-playwright")));
    }
  }

  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }

  throw new Error(
    "No Chromium browser found. Install Chrome, Chromium, Brave, or Edge, or set CHROME_PATH=/path/to/chrome."
  );
}

export class CdpConnection {
  private readonly ws: WebSocket;
  private nextId = 1;
  private readonly pending = new Map<
    number,
    {
      resolve: (res: Record<string, unknown>) => void;
      reject: (err: Error) => void;
      timer: NodeJS.Timeout;
    }
  >();
  private readonly listeners = new Map<string, Set<EventHandler>>();
  private closed = false;

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener("message", (ev) => {
      let msg: CdpMessage;
      try {
        msg = JSON.parse(String(ev.data)) as CdpMessage;
      } catch {
        return;
      }
      if (typeof msg.id === "number") {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          entry.reject(new Error(`CDP error (${msg.error.code}): ${msg.error.message}`));
        } else {
          entry.resolve(msg.result ?? {});
        }
        return;
      }
      if (msg.method) {
        const key = `${msg.sessionId ?? ""}:${msg.method}`;
        const set = this.listeners.get(key);
        if (set) {
          for (const fn of [...set]) fn(msg.params ?? {});
        }
      }
    });

    ws.addEventListener("close", () => {
      this.closed = true;
      for (const [, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error("CDP WebSocket connection closed."));
      }
      this.pending.clear();
    });
  }

  static async connect(wsUrl: string): Promise<CdpConnection> {
    if (typeof globalThis.WebSocket !== "function") {
      throw new Error(
        "Global WebSocket is unavailable in this Node.js version. Use Node.js 22+ (or Node 20 with --experimental-websocket)."
      );
    }
    const ws = new globalThis.WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      const onOpen = () => {
        cleanup();
        resolve();
      };
      const onError = () => {
        cleanup();
        reject(new Error(`Failed to connect to CDP WebSocket: ${wsUrl}`));
      };
      const cleanup = () => {
        ws.removeEventListener("open", onOpen);
        ws.removeEventListener("error", onError);
      };
      ws.addEventListener("open", onOpen);
      ws.addEventListener("error", onError);
    });
    return new CdpConnection(ws);
  }

  send<T extends Record<string, unknown> = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
    timeoutMs = 20_000
  ): Promise<T> {
    if (this.closed) {
      return Promise.reject(new Error(`Cannot send CDP command "${method}" on a closed connection.`));
    }
    const id = this.nextId++;
    const payload: Record<string, unknown> = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP command "${method}" timed out after ${timeoutMs}ms.`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (res) => resolve(res as T),
        reject,
        timer,
      });
      this.ws.send(JSON.stringify(payload));
    });
  }

  onEvent(method: string, sessionId: string | undefined, handler: EventHandler): () => void {
    const key = `${sessionId ?? ""}:${method}`;
    let set = this.listeners.get(key);
    if (!set) {
      set = new Set();
      this.listeners.set(key, set);
    }
    set.add(handler);
    return () => {
      set?.delete(handler);
      if (set && set.size === 0) this.listeners.delete(key);
    };
  }

  waitForEvent(
    method: string,
    sessionId: string | undefined,
    timeoutMs: number
  ): Promise<Record<string, unknown> | null> {
    return new Promise((resolve) => {
      let done = false;
      const off = this.onEvent(method, sessionId, (params) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        off();
        resolve(params);
      });
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        off();
        resolve(null);
      }, timeoutMs);
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.ws.close();
    } catch {}
  }
}

export async function connectChromeCdp(cdpUrl: string): Promise<ChromeCdpHandle> {
  const trimmed = cdpUrl.trim();
  let wsUrl = trimmed;
  if (/^https?:\/\//i.test(trimmed)) {
    const versionUrl = `${trimmed.replace(/\/+$/, "")}/json/version`;
    const res = await fetch(versionUrl, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) {
      throw new Error(`Failed to fetch CDP version info from ${versionUrl} (${res.status})`);
    }
    const info = (await res.json()) as { webSocketDebuggerUrl?: string };
    if (!info.webSocketDebuggerUrl) {
      throw new Error(`No webSocketDebuggerUrl returned by ${versionUrl}`);
    }
    wsUrl = info.webSocketDebuggerUrl;
  }
  const cdp = await CdpConnection.connect(wsUrl);
  return {
    cdp,
    executablePath: trimmed,
    wsUrl,
    async close(): Promise<void> {
      // Never kill an externally managed Chrome instance — only detach our WebSocket.
      cdp.close();
    },
  };
}

export async function launchChromeCdp(opts: ChromeLaunchOptions = {}): Promise<ChromeCdpHandle> {
  if (opts.cdpUrl) {
    return connectChromeCdp(opts.cdpUrl);
  }
  const executablePath = findChromiumExecutable(opts.executablePath);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "user-stampede-chrome-"));
  const headless = opts.headless ?? true;
  const isHeadlessShell = path.basename(executablePath).toLowerCase().includes("headless-shell");

  const args = [
    "--remote-debugging-port=0",
    `--user-data-dir=${userDataDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-sync",
    "--disable-default-apps",
    "--disable-extensions",
    "--mute-audio",
    "--hide-scrollbars",
    "--disable-dev-shm-usage",
  ];
  if (headless && !isHeadlessShell) {
    args.push("--headless=new");
  }
  if (
    process.platform === "linux" &&
    (process.env.CI === "true" || process.env.STAMPEDE_NO_SANDBOX === "1")
  ) {
    args.push("--no-sandbox", "--disable-setuid-sandbox");
  }
  args.push("about:blank");

  const proc: ChildProcess = spawn(executablePath, args, {
    stdio: ["ignore", "ignore", "pipe"],
  });

  const wsUrl = await new Promise<string>((resolve, reject) => {
    let stderr = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      proc.kill("SIGTERM");
      reject(new Error(`Timed out waiting for Chrome DevTools endpoint. stderr: ${stderr.trim()}`));
    }, 20_000);

    proc.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
      const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m && !settled) {
        settled = true;
        clearTimeout(timer);
        resolve(m[1]);
      }
    });

    proc.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`Failed to launch Chromium (${executablePath}): ${err.message}`));
    });

    proc.on("exit", (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(
        new Error(
          `Chromium exited before DevTools started (code=${code}, signal=${signal}). stderr: ${stderr.trim()}`
        )
      );
    });
  });

  // Drain stderr so the child process never blocks on a full pipe buffer
  proc.stderr?.resume();

  let cdp: CdpConnection;
  try {
    cdp = await CdpConnection.connect(wsUrl);
  } catch (err) {
    proc.kill("SIGTERM");
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
    } catch {}
    throw err;
  }

  let closed = false;
  async function close(): Promise<void> {
    if (closed) return;
    closed = true;
    await cdp.send("Browser.close", {}, undefined, 2500).catch(() => {});
    cdp.close();
    if (proc.exitCode === null && proc.signalCode === null) {
      await new Promise<void>((resolve) => {
        const killTimer = setTimeout(() => {
          try {
            proc.kill("SIGKILL");
          } catch {}
          resolve();
        }, 2500);
        proc.once("exit", () => {
          clearTimeout(killTimer);
          resolve();
        });
        try {
          proc.kill("SIGTERM");
        } catch {
          clearTimeout(killTimer);
          resolve();
        }
      });
    }
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
    } catch {}
  }

  return { cdp, executablePath, wsUrl, close };
}
