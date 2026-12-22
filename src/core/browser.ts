import fs from "node:fs";
import path from "node:path";
import { CdpConnection, launchChromeCdp, type ChromeCdpHandle } from "./cdp.js";
import { DEFAULT_MARKER_SELECTOR, DEFAULT_SETTLE_MS } from "./config.js";
import { buildVisionFilterMarkup, resolveVisionProfile, type VisionProfile } from "./vision.js";
import type {
  BlindMarker,
  BlindMode,
  BlindShot,
  JudgeShot,
  MatchResult,
  TaskMatch,
  ViewportConfig,
} from "./types.js";

const RULER_MARGIN = 28;
const HIDE_STYLE_ID = "__stampede_hide_selectors";
const BADGE_CLASS = "__stampede_badge";

function ensureParentDir(filePath: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function computeBadgePosition(
  marker: { x: number; y: number; top: number; right: number; left?: number },
  vw: number,
  vh: number
): { left: number; top: number } {
  const estLeft = marker.left ?? Math.max(0, marker.x - Math.max(0, marker.right - marker.x));
  if (marker.top >= 18) {
    return {
      left: Math.min(Math.max(marker.right - 8, 2), vw - 24),
      top: Math.min(Math.max(marker.top - 16, 2), vh - 18),
    };
  }
  const rightSide = marker.right + 4;
  return {
    left: rightSide <= vw - 24 ? rightSide : Math.max(estLeft - 24, 2),
    top: Math.min(Math.max(marker.top, 2), vh - 18),
  };
}

interface StorageStateCookie {
  name: string;
  value: string;
  url?: string;
  domain?: string;
  path?: string;
  secure?: boolean;
  httpOnly?: boolean;
  sameSite?: "Strict" | "Lax" | "None";
  expires?: number;
}

interface StorageStateOrigin {
  origin: string;
  localStorage: Array<{ name: string; value: string }>;
}

interface StorageStateFile {
  cookies?: StorageStateCookie[];
  origins?: StorageStateOrigin[];
}

function normalizeCookiesForCdp(cookies: StorageStateCookie[]): Array<Record<string, unknown>> {
  const allowedSameSite = new Set(["Strict", "Lax", "None"]);
  return cookies
    .filter((c) => typeof c.name === "string" && typeof c.value === "string")
    .map((c) => {
      const out: Record<string, unknown> = { name: c.name, value: c.value };
      if (typeof c.url === "string") out.url = c.url;
      if (typeof c.domain === "string") out.domain = c.domain;
      if (typeof c.path === "string") out.path = c.path;
      if (typeof c.secure === "boolean") out.secure = c.secure;
      if (typeof c.httpOnly === "boolean") out.httpOnly = c.httpOnly;
      if (typeof c.sameSite === "string" && allowedSameSite.has(c.sameSite)) {
        out.sameSite = c.sameSite;
      }
      if (typeof c.expires === "number" && Number.isFinite(c.expires) && c.expires > 0) {
        out.expires = c.expires;
      }
      return out;
    });
}

export interface BrowserLaunchOptions {
  headless?: boolean;
  executablePath?: string;
  cdpUrl?: string;
}

export interface SessionOptions {
  viewport?: ViewportConfig;
  mobile?: boolean;
  vision?: string;
  colorScheme?: "light" | "dark";
  storageState?: string;
  hideSelectors?: string[];
  markerSelector?: string;
  localStorage?: Record<string, string>;
  settleMs?: number;
}

const KEY_DEFS: Record<string, { key: string; code: string; vk: number; text?: string }> = {
  Enter: { key: "Enter", code: "Enter", vk: 13, text: "\r" },
  Tab: { key: "Tab", code: "Tab", vk: 9 },
  Escape: { key: "Escape", code: "Escape", vk: 27 },
  Backspace: { key: "Backspace", code: "Backspace", vk: 8 },
  Delete: { key: "Delete", code: "Delete", vk: 46 },
  Space: { key: " ", code: "Space", vk: 32, text: " " },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", vk: 40 },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", vk: 38 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", vk: 37 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", vk: 39 },
};

export class BlindBrowser {
  private readonly handle: ChromeCdpHandle;
  private rulerTargetId: string | null = null;
  private rulerSessionId: string | null = null;
  private rulerFrameId: string | null = null;

  private constructor(handle: ChromeCdpHandle) {
    this.handle = handle;
  }

  get cdp(): CdpConnection {
    return this.handle.cdp;
  }

  static async launch(opts: BrowserLaunchOptions = {}): Promise<BlindBrowser> {
    const handle = await launchChromeCdp(opts);
    return new BlindBrowser(handle);
  }

  async newSession(opts: SessionOptions = {}): Promise<BlindSession> {
    const viewport = opts.viewport ?? { width: 1280, height: 800 };
    const colorScheme = opts.colorScheme ?? "light";

    const { browserContextId } = await this.cdp.send<{ browserContextId: string }>(
      "Target.createBrowserContext",
      { disposeOnDetach: true }
    );
    const { targetId } = await this.cdp.send<{ targetId: string }>("Target.createTarget", {
      url: "about:blank",
      browserContextId,
    });
    const { sessionId } = await this.cdp.send<{ sessionId: string }>("Target.attachToTarget", {
      targetId,
      flatten: true,
    });

    await this.cdp.send("Page.enable", {}, sessionId);
    await this.cdp.send("Runtime.enable", {}, sessionId);
    await this.cdp.send("Network.enable", {}, sessionId);
    const mobile = Boolean(opts.mobile ?? viewport.mobile);
    await this.cdp.send(
      "Emulation.setDeviceMetricsOverride",
      { width: viewport.width, height: viewport.height, deviceScaleFactor: mobile ? 2 : 1, mobile },
      sessionId
    );
    if (mobile) {
      await this.cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true }, sessionId);
    }
    await this.cdp.send(
      "Emulation.setEmulatedMedia",
      { features: [{ name: "prefers-color-scheme", value: colorScheme }] },
      sessionId
    );

    if (opts.storageState) {
      const state = JSON.parse(fs.readFileSync(opts.storageState, "utf8")) as StorageStateFile;
      if (Array.isArray(state.cookies) && state.cookies.length > 0) {
        const normalized = normalizeCookiesForCdp(state.cookies);
        if (normalized.length > 0) {
          await this.cdp.send("Network.setCookies", { cookies: normalized }, sessionId);
        }
      }
      if (Array.isArray(state.origins) && state.origins.length > 0) {
        const originsJson = JSON.stringify(state.origins);
        await this.cdp.send(
          "Page.addScriptToEvaluateOnNewDocument",
          {
            source: `(() => {
              const origins = ${originsJson};
              for (const entry of origins) {
                if (location.origin === entry.origin && Array.isArray(entry.localStorage)) {
                  for (const item of entry.localStorage) {
                    try { window.localStorage.setItem(item.name, item.value); } catch {}
                  }
                }
              }
            })();`,
          },
          sessionId
        );
      }
    }

    if (opts.localStorage && Object.keys(opts.localStorage).length > 0) {
      const entriesJson = JSON.stringify(opts.localStorage);
      await this.cdp.send(
        "Page.addScriptToEvaluateOnNewDocument",
        {
          source: `(() => {
            const entries = ${entriesJson};
            for (const [k, v] of Object.entries(entries)) {
              try { window.localStorage.setItem(k, v); } catch {}
            }
          })();`,
        },
        sessionId
      );
    }

    return new BlindSession(
      this,
      browserContextId,
      targetId,
      sessionId,
      viewport,
      opts.hideSelectors ?? [],
      opts.markerSelector ?? DEFAULT_MARKER_SELECTOR,
      opts.settleMs ?? DEFAULT_SETTLE_MS,
      resolveVisionProfile(opts.vision)
    );
  }

  private async ensureCompositor(width: number, height: number): Promise<{ sessionId: string; frameId: string }> {
    if (!this.rulerSessionId || !this.rulerTargetId || !this.rulerFrameId) {
      const { targetId } = await this.cdp.send<{ targetId: string }>("Target.createTarget", {
        url: "about:blank",
      });
      const { sessionId } = await this.cdp.send<{ sessionId: string }>("Target.attachToTarget", {
        targetId,
        flatten: true,
      });
      await this.cdp.send("Page.enable", {}, sessionId);
      const { frameTree } = await this.cdp.send<{ frameTree: { frame: { id: string } } }>(
        "Page.getFrameTree",
        {},
        sessionId
      );
      this.rulerTargetId = targetId;
      this.rulerSessionId = sessionId;
      this.rulerFrameId = frameTree.frame.id;
    }

    await this.cdp.send(
      "Emulation.setDeviceMetricsOverride",
      { width, height, deviceScaleFactor: 1, mobile: false },
      this.rulerSessionId
    );
    return { sessionId: this.rulerSessionId, frameId: this.rulerFrameId };
  }

  async compositeMarkedShot(
    rawPng: Buffer,
    viewport: ViewportConfig,
    markers: BlindMarker[],
    vision: VisionProfile
  ): Promise<Buffer> {
    const { sessionId, frameId } = await this.ensureCompositor(viewport.width, viewport.height);
    const { svgDefs, imgFilterCss } = buildVisionFilterMarkup(vision);
    const b64 = rawPng.toString("base64");
    const badgesHtml = markers
      .map((it) => {
        const pos = computeBadgePosition(it, viewport.width, viewport.height);
        return `<div style="position:absolute;left:${pos.left}px;top:${pos.top}px;z-index:10;background:#dc2626;color:#fff;font:700 12px/16px ui-monospace,monospace;padding:0 4px;border-radius:4px;border:1px solid rgba(255,255,255,0.85);box-shadow:0 1px 2px rgba(0,0,0,0.35);pointer-events:none;">${it.index}</div>`;
      })
      .join("");

    const filterStyle = imgFilterCss ? `filter:${imgFilterCss};` : "";
    const html = `<!doctype html><html><body style="margin:0;position:relative;width:${viewport.width}px;height:${viewport.height}px;overflow:hidden;background:#fff;">
      ${svgDefs}
      <img id="__shot" src="data:image/png;base64,${b64}" style="position:absolute;left:0;top:0;width:${viewport.width}px;height:${viewport.height}px;display:block;${filterStyle}"/>
      ${badgesHtml}
    </body></html>`;

    const loaded = this.cdp.waitForEvent("Page.loadEventFired", sessionId, 3000);
    await this.cdp.send("Page.setDocumentContent", { frameId, html }, sessionId);
    await loaded;
    const { data } = await this.cdp.send<{ data: string }>(
      "Page.captureScreenshot",
      { format: "jpeg", quality: 72 },
      sessionId
    );
    return Buffer.from(data, "base64");
  }

  async compositeRuler(
    rawPng: Buffer,
    viewport: ViewportConfig,
    vision: VisionProfile = resolveVisionProfile("20/20")
  ): Promise<Buffer> {
    const totalW = viewport.width + RULER_MARGIN;
    const totalH = viewport.height + RULER_MARGIN;
    const { sessionId, frameId } = await this.ensureCompositor(totalW, totalH);
    const { svgDefs, imgFilterCss } = buildVisionFilterMarkup(vision);

    const xTicks: string[] = [];
    for (let x = 0; x <= viewport.width; x += 100) {
      xTicks.push(
        `<text x="${RULER_MARGIN + x}" y="17" font-size="11" fill="#374151" text-anchor="middle" font-family="ui-monospace,monospace">${x}</text>` +
          `<line x1="${RULER_MARGIN + x}" y1="21" x2="${RULER_MARGIN + x}" y2="${RULER_MARGIN}" stroke="#6b7280" stroke-width="1"/>`
      );
    }
    const yTicks: string[] = [];
    for (let y = 0; y <= viewport.height; y += 100) {
      yTicks.push(
        `<text x="${RULER_MARGIN - 5}" y="${RULER_MARGIN + y + 4}" font-size="11" fill="#374151" text-anchor="end" font-family="ui-monospace,monospace">${y}</text>` +
          `<line x1="${RULER_MARGIN - 4}" y1="${RULER_MARGIN + y}" x2="${RULER_MARGIN}" y2="${RULER_MARGIN + y}" stroke="#6b7280" stroke-width="1"/>`
      );
    }

    const b64 = rawPng.toString("base64");
    const filterStyle = imgFilterCss ? `filter:${imgFilterCss};` : "";
    const html = `<!doctype html><html><body style="margin:0;background:#f3f4f6;position:relative;width:${totalW}px;height:${totalH}px;overflow:hidden;">
      ${svgDefs}
      <svg width="${totalW}" height="${totalH}" style="position:absolute;inset:0;pointer-events:none;">
        ${xTicks.join("")}${yTicks.join("")}
      </svg>
      <img id="__shot" src="data:image/png;base64,${b64}" style="position:absolute;left:${RULER_MARGIN}px;top:${RULER_MARGIN}px;width:${viewport.width}px;height:${viewport.height}px;display:block;box-sizing:border-box;border:1px solid #9ca3af;${filterStyle}"/>
    </body></html>`;

    const loaded = this.cdp.waitForEvent("Page.loadEventFired", sessionId, 3000);
    await this.cdp.send("Page.setDocumentContent", { frameId, html }, sessionId);
    await loaded;
    const { data } = await this.cdp.send<{ data: string }>(
      "Page.captureScreenshot",
      { format: "png" },
      sessionId
    );
    return Buffer.from(data, "base64");
  }

  async close(): Promise<void> {
    if (this.rulerTargetId) {
      await this.cdp.send("Target.closeTarget", { targetId: this.rulerTargetId }).catch(() => {});
      this.rulerTargetId = null;
      this.rulerSessionId = null;
      this.rulerFrameId = null;
    }
    await this.handle.close();
  }
}

export class BlindSession {
  private readonly owner: BlindBrowser;
  private readonly browserContextId: string;
  private readonly targetId: string;
  private readonly sessionId: string;
  private readonly viewport: ViewportConfig;
  private readonly hideSelectors: string[];
  private readonly markerSelector: string;
  private readonly settleMs: number;
  private readonly defaultVision: VisionProfile;
  private closed = false;

  constructor(
    owner: BlindBrowser,
    browserContextId: string,
    targetId: string,
    sessionId: string,
    viewport: ViewportConfig,
    hideSelectors: string[],
    markerSelector: string,
    settleMs: number,
    defaultVision: VisionProfile = resolveVisionProfile("20/20")
  ) {
    this.owner = owner;
    this.browserContextId = browserContextId;
    this.targetId = targetId;
    this.sessionId = sessionId;
    this.viewport = viewport;
    this.hideSelectors = hideSelectors;
    this.markerSelector = markerSelector;
    this.settleMs = settleMs;
    this.defaultVision = defaultVision;
  }

  private get cdp(): CdpConnection {
    return this.owner.cdp;
  }

  private async evalJs<T>(expression: string): Promise<T> {
    const res = await this.cdp.send<{
      result?: { value?: T };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>(
      "Runtime.evaluate",
      { expression, returnByValue: true, awaitPromise: true },
      this.sessionId
    );
    if (res.exceptionDetails) {
      throw new Error(
        res.exceptionDetails.exception?.description || res.exceptionDetails.text || "Page evaluation error"
      );
    }
    return res.result?.value as T;
  }

  private async getUrl(): Promise<string> {
    return (await this.evalJs<string>("location.href")) || "";
  }

  private async applyHideSelectors(): Promise<void> {
    if (this.hideSelectors.length === 0) return;
    const css = this.hideSelectors.map((sel) => `${sel} { display: none !important; }`).join("\n");
    await this.evalJs(
      `(() => {
        let el = document.getElementById(${JSON.stringify(HIDE_STYLE_ID)});
        if (!el) {
          el = document.createElement("style");
          el.id = ${JSON.stringify(HIDE_STYLE_ID)};
          document.head.appendChild(el);
        }
        el.textContent = ${JSON.stringify(css)};
      })()`
    ).catch(() => {});
  }

  private async waitAfterAction(prevUrl: string, settleMs: number): Promise<boolean> {
    const deadline = Date.now() + Math.max(800, settleMs * 2);
    while (Date.now() < deadline) {
      try {
        const cur = await this.getUrl();
        if (cur && cur !== prevUrl) break;
      } catch {}
      await sleep(60);
    }
    if (settleMs > 0) await sleep(settleMs);
    await this.applyHideSelectors();
    try {
      return (await this.getUrl()) !== prevUrl;
    } catch {
      return false;
    }
  }

  async goto(url: string, settleMs = this.settleMs): Promise<void> {
    const loaded = this.cdp.waitForEvent("Page.loadEventFired", this.sessionId, 15_000);
    await this.cdp.send("Page.navigate", { url }, this.sessionId);
    await loaded;
    await this.applyHideSelectors();
    if (settleMs > 0) await sleep(settleMs);
  }

  async captureShot(
    outPath: string,
    mode: BlindMode,
    markerSelector = this.markerSelector,
    visionOverride?: string
  ): Promise<JudgeShot> {
    if (mode === "ruler") {
      return this.captureRuledShot(outPath, visionOverride);
    }
    return this.captureMarkedShot(outPath, markerSelector, visionOverride);
  }

  async captureMarkedShot(
    outPath: string,
    markerSelector = this.markerSelector,
    visionOverride?: string
  ): Promise<JudgeShot> {
    const vision = visionOverride ? resolveVisionProfile(visionOverride) : this.defaultVision;
    const useCompositor = vision.id !== "20/20";
    ensureParentDir(outPath);
    await this.applyHideSelectors();

    let markers: BlindMarker[] = [];
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        markers = await this.evalJs<BlindMarker[]>(`(() => {
          const sel = ${JSON.stringify(markerSelector)};
          const badgeClass = ${JSON.stringify(BADGE_CLASS)};
          const vw = ${this.viewport.width};
          const vh = ${this.viewport.height};
          const drawBadges = ${useCompositor ? "false" : "true"};
          document.querySelectorAll("." + badgeClass).forEach((e) => e.remove());
          const els = Array.from(document.querySelectorAll(sel));
          const items = [];
          for (const el of els) {
            const rect = el.getBoundingClientRect();
            if (rect.width < 12 || rect.height < 12) continue;
            if (rect.bottom <= 0 || rect.right <= 0 || rect.top >= vh || rect.left >= vw) continue;
            const cs = getComputedStyle(el);
            if (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) < 0.2) continue;
            const cx = Math.min(Math.max(Math.round(rect.left + rect.width / 2), 1), vw - 1);
            const cy = Math.min(Math.max(Math.round(rect.top + rect.height / 2), 1), vh - 1);
            const rawLabel =
              el.getAttribute("aria-label") ||
              el.getAttribute("placeholder") ||
              el.getAttribute("title") ||
              el.getAttribute("name") ||
              el.innerText ||
              "";
            items.push({
              index: items.length + 1,
              x: cx,
              y: cy,
              top: Math.round(rect.top),
              right: Math.round(rect.right),
              isActive:
                el.getAttribute("aria-current") === "page" ||
                el.getAttribute("data-rail-active") === "true" ||
                el.getAttribute("aria-selected") === "true",
              _secretLabel: rawLabel.trim().replace(/\\s+/g, " ").slice(0, 60),
            });
          }
          if (drawBadges) {
            for (const it of items) {
              const badge = document.createElement("div");
              badge.className = badgeClass;
              badge.textContent = String(it.index);
              const estLeft = Math.max(0, it.x - Math.max(0, it.right - it.x));
              const bLeft =
                it.top >= 18
                  ? Math.min(Math.max(it.right - 8, 2), vw - 24)
                  : it.right + 4 <= vw - 24
                    ? it.right + 4
                    : Math.max(estLeft - 24, 2);
              const bTop =
                it.top >= 18
                  ? Math.min(Math.max(it.top - 16, 2), vh - 18)
                  : Math.min(Math.max(it.top, 2), vh - 18);
              Object.assign(badge.style, {
                position: "fixed",
                left: bLeft + "px",
                top: bTop + "px",
                zIndex: "2147483647",
                background: "#dc2626",
                color: "#ffffff",
                fontSize: "12px",
                fontWeight: "700",
                fontFamily: "ui-monospace, monospace",
                lineHeight: "16px",
                padding: "0 4px",
                borderRadius: "4px",
                border: "1px solid rgba(255,255,255,0.85)",
                boxShadow: "0 1px 2px rgba(0,0,0,0.35)",
                pointerEvents: "none",
              });
              document.body.appendChild(badge);
            }
          }
          return items;
        })()`);
        break;
      } catch {
        await sleep(300);
      }
    }

    if (useCompositor) {
      const { data } = await this.cdp.send<{ data: string }>(
        "Page.captureScreenshot",
        { format: "png" },
        this.sessionId
      );
      const buf = await this.owner.compositeMarkedShot(
        Buffer.from(data, "base64"),
        this.viewport,
        markers,
        vision
      );
      fs.writeFileSync(outPath, buf);
      return {
        screenshotPath: path.resolve(outPath),
        base64: buf.toString("base64"),
        mimeType: "image/jpeg",
        mode: "markers",
        vision: vision.id,
        viewport: { ...this.viewport },
        markerCount: markers.length,
        markers,
      };
    }

    try {
      const { data } = await this.cdp.send<{ data: string }>(
        "Page.captureScreenshot",
        { format: "jpeg", quality: 72 },
        this.sessionId
      );
      const buf = Buffer.from(data, "base64");
      fs.writeFileSync(outPath, buf);
      return {
        screenshotPath: path.resolve(outPath),
        base64: data,
        mimeType: "image/jpeg",
        mode: "markers",
        vision: vision.id,
        viewport: { ...this.viewport },
        markerCount: markers.length,
        markers,
      };
    } finally {
      await this.evalJs(
        `document.querySelectorAll(${JSON.stringify("." + BADGE_CLASS)}).forEach((e) => e.remove())`
      ).catch(() => {});
    }
  }

  async captureRuledShot(outPath: string, visionOverride?: string): Promise<JudgeShot> {
    const vision = visionOverride ? resolveVisionProfile(visionOverride) : this.defaultVision;
    ensureParentDir(outPath);
    await this.applyHideSelectors();
    const { data } = await this.cdp.send<{ data: string }>(
      "Page.captureScreenshot",
      { format: "png" },
      this.sessionId
    );
    const ruledBuf = await this.owner.compositeRuler(Buffer.from(data, "base64"), this.viewport, vision);
    fs.writeFileSync(outPath, ruledBuf);
    return {
      screenshotPath: path.resolve(outPath),
      base64: ruledBuf.toString("base64"),
      mimeType: "image/png",
      mode: "ruler",
      vision: vision.id,
      viewport: { ...this.viewport },
      markers: [],
    };
  }

  async clickMarker(markerIndex: number, markers: BlindMarker[], settleMs = this.settleMs): Promise<boolean> {
    const target = markers[markerIndex - 1];
    if (!target) {
      throw new Error(`Invalid marker index ${markerIndex} (available: 1..${markers.length}).`);
    }
    return this.click(target.x, target.y, settleMs);
  }

  async click(x: number, y: number, settleMs = this.settleMs): Promise<boolean> {
    const prevUrl = await this.getUrl().catch(() => "");
    await this.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, this.sessionId);
    await this.cdp.send(
      "Input.dispatchMouseEvent",
      { type: "mousePressed", x, y, button: "left", clickCount: 1 },
      this.sessionId
    );
    await this.cdp.send(
      "Input.dispatchMouseEvent",
      { type: "mouseReleased", x, y, button: "left", clickCount: 1 },
      this.sessionId
    );
    return this.waitAfterAction(prevUrl, settleMs);
  }

  async hover(x: number, y: number, settleMs = 250): Promise<void> {
    await this.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, this.sessionId);
    await sleep(settleMs);
    await this.applyHideSelectors();
  }

  async scroll(dy: number, settleMs = 300): Promise<void> {
    await this.cdp.send(
      "Input.dispatchMouseEvent",
      {
        type: "mouseWheel",
        x: Math.round(this.viewport.width / 2),
        y: Math.round(this.viewport.height / 2),
        deltaX: 0,
        deltaY: dy,
      },
      this.sessionId
    );
    await sleep(settleMs);
  }

  async typeText(
    text: string,
    target?: { x: number; y: number } | { marker: number; markers: BlindMarker[] },
    settleMs = 150
  ): Promise<void> {
    if (target) {
      if ("marker" in target) {
        const m = target.markers[target.marker - 1];
        if (!m) {
          throw new Error(`Invalid marker index ${target.marker} (available: 1..${target.markers.length}).`);
        }
        await this.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: m.x, y: m.y }, this.sessionId);
        await this.cdp.send(
          "Input.dispatchMouseEvent",
          { type: "mousePressed", x: m.x, y: m.y, button: "left", clickCount: 1 },
          this.sessionId
        );
        await this.cdp.send(
          "Input.dispatchMouseEvent",
          { type: "mouseReleased", x: m.x, y: m.y, button: "left", clickCount: 1 },
          this.sessionId
        );
      } else {
        await this.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: target.x, y: target.y }, this.sessionId);
        await this.cdp.send(
          "Input.dispatchMouseEvent",
          { type: "mousePressed", x: target.x, y: target.y, button: "left", clickCount: 1 },
          this.sessionId
        );
        await this.cdp.send(
          "Input.dispatchMouseEvent",
          { type: "mouseReleased", x: target.x, y: target.y, button: "left", clickCount: 1 },
          this.sessionId
        );
      }
      await sleep(100);
    }
    await this.cdp.send("Input.insertText", { text }, this.sessionId);
    if (settleMs > 0) await sleep(settleMs);
  }

  async pressKey(key: string, settleMs = this.settleMs): Promise<boolean> {
    const prevUrl = await this.getUrl().catch(() => "");
    const def = KEY_DEFS[key] ?? {
      key,
      code: key.length === 1 ? `Key${key.toUpperCase()}` : key,
      vk: key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0,
      text: key.length === 1 ? key : undefined,
    };
    await this.cdp.send(
      "Input.dispatchKeyEvent",
      {
        type: "rawKeyDown",
        key: def.key,
        code: def.code,
        windowsVirtualKeyCode: def.vk,
        nativeVirtualKeyCode: def.vk,
        ...(def.text ? { text: def.text, unmodifiedText: def.text } : {}),
      },
      this.sessionId
    );
    if (def.text) {
      await this.cdp.send(
        "Input.dispatchKeyEvent",
        {
          type: "char",
          key: def.key,
          code: def.code,
          text: def.text,
          unmodifiedText: def.text,
        },
        this.sessionId
      );
    }
    await this.cdp.send(
      "Input.dispatchKeyEvent",
      {
        type: "keyUp",
        key: def.key,
        code: def.code,
        windowsVirtualKeyCode: def.vk,
        nativeVirtualKeyCode: def.vk,
      },
      this.sessionId
    );
    return this.waitAfterAction(prevUrl, settleMs);
  }

  async goBack(settleMs = this.settleMs): Promise<boolean> {
    const prevUrl = await this.getUrl().catch(() => "");
    const history = await this.cdp.send<{
      currentIndex: number;
      entries: Array<{ id: number; url: string }>;
    }>("Page.getNavigationHistory", {}, this.sessionId);
    if (!history || history.currentIndex <= 0) {
      return false;
    }
    const prevEntry = history.entries[history.currentIndex - 1];
    await this.cdp.send("Page.navigateToHistoryEntry", { entryId: prevEntry.id }, this.sessionId);
    return this.waitAfterAction(prevUrl, settleMs);
  }

  async saveState(filePath: string): Promise<string> {
    const absPath = path.resolve(filePath);
    ensureParentDir(absPath);
    const { cookies } = await this.cdp.send<{ cookies: StorageStateCookie[] }>(
      "Network.getCookies",
      {},
      this.sessionId
    );
    const originState = await this.evalJs<StorageStateOrigin | null>(`(() => {
      try {
        if (!location.origin || location.origin === "null") return null;
        const items = [];
        for (let i = 0; i < window.localStorage.length; i++) {
          const name = window.localStorage.key(i);
          if (name !== null) items.push({ name, value: window.localStorage.getItem(name) ?? "" });
        }
        return { origin: location.origin, localStorage: items };
      } catch {
        return null;
      }
    })()`);

    const state: StorageStateFile = {
      cookies: cookies ?? [],
      origins: originState && originState.localStorage.length > 0 ? [originState] : [],
    };
    fs.writeFileSync(absPath, JSON.stringify(state, null, 2), "utf8");
    return absPath;
  }

  /**
   * Judge-only success check. NEVER expose the returned URL to the AI model.
   */
  async checkMatch(match: TaskMatch): Promise<MatchResult> {
    const url = await this.getUrl().catch(() => "");
    let passed = true;
    if (match.urlRegex) {
      passed = new RegExp(match.urlRegex).test(url);
    }
    if (passed && match.selectorVisible) {
      passed = await this.evalJs<boolean>(`(() => {
        const el = document.querySelector(${JSON.stringify(match.selectorVisible)});
        if (!el) return false;
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return false;
        const cs = getComputedStyle(el);
        return cs.display !== "none" && cs.visibility !== "hidden" && parseFloat(cs.opacity) > 0;
      })()`).catch(() => false);
    }
    return { passed, url };
  }

  /**
   * Strip all judge-only fields (`markers`, `_secretLabel`, URLs) before passing to models or custom scenarios.
   */
  toBlindShot(shot: JudgeShot): BlindShot {
    const out: BlindShot = {
      screenshotPath: shot.screenshotPath,
      base64: shot.base64,
      mimeType: shot.mimeType,
      mode: shot.mode,
      ...(shot.vision ? { vision: shot.vision } : {}),
      viewport: { ...shot.viewport },
    };
    if (shot.mode === "markers") {
      out.markerCount = shot.markerCount ?? shot.markers.length;
    }
    return out;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.cdp.send("Target.closeTarget", { targetId: this.targetId }).catch(() => {});
    await this.cdp
      .send("Target.disposeBrowserContext", { browserContextId: this.browserContextId })
      .catch(() => {});
  }
}
