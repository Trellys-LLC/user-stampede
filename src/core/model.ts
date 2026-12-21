import { SCHEMA_VERSION } from "./types.js";
import type {
  DecideInput,
  DoctorResult,
  ModelClient,
  ModelConfig,
  ModelDecision,
  StepAction,
} from "./types.js";

// Valid 1x1 white PNG (used only for the `doctor` endpoint smoke test)
const TINY_TEST_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

function resolveEndpointUrl(baseUrl: string, protocol: ModelConfig["protocol"]): string {
  const url = new URL(baseUrl);
  const p = url.pathname.replace(/\/+$/, "");
  if (protocol === "systemone") {
    if (p === "" || p === "/") {
      url.pathname = "/v1/systemone";
    } else if (p === "/v1") {
      url.pathname = "/v1/systemone";
    }
    return url.toString();
  }
  // openai-compatible chat completions
  if (p === "" || p === "/") {
    url.pathname = "/v1/chat/completions";
  } else if (p === "/v1") {
    url.pathname = "/v1/chat/completions";
  }
  return url.toString();
}

function buildHeaders(config: ModelConfig): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "User-Agent": "user-stampede/0.1",
    ...(config.headers ?? {}),
  };
  if (config.apiKeyEnv) {
    const key = process.env[config.apiKeyEnv];
    if (!key) {
      throw new Error(
        `Environment variable "${config.apiKeyEnv}" (configured via model.apiKeyEnv) is not set.`
      );
    }
    headers.Authorization = `Bearer ${key}`;
  }
  return headers;
}

function extractProbabilities(ans: Record<string, unknown>): Record<string, number> | undefined {
  const raw = ans.probabilities ?? ans.probs ?? ans.scores;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "number" && Number.isFinite(v)) {
      out[k] = Number(v.toFixed(4));
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function stripJsonFences(text: string): string {
  const trimmed = text.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  return fenced ? fenced[1].trim() : trimmed;
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  const candidate = stripJsonFences(text);
  try {
    const parsed = JSON.parse(candidate);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {}
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start !== -1 && end > start) {
    try {
      const parsed = JSON.parse(candidate.slice(start, end + 1));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {}
  }
  return null;
}

function parseMarkerAction(
  content: string,
  markerCount: number,
  allowType: boolean,
  allowBack: boolean,
  allowDone: boolean
): StepAction | null {
  const obj = parseJsonObject(content);
  if (obj) {
    const act = typeof obj.action === "string" ? obj.action.toLowerCase() : "";
    if (allowDone && act === "done") {
      return { type: "done", reason: typeof obj.reason === "string" ? obj.reason : undefined };
    }
    if (allowBack && act === "back") {
      return { type: "back" };
    }
    if (allowType && act === "type" && typeof obj.text === "string") {
      const marker =
        typeof obj.marker === "number" && Number.isInteger(obj.marker)
          ? obj.marker
          : typeof obj.choice === "string"
            ? Number((obj.choice.match(/(\d+)/) || [])[1])
            : undefined;
      if (marker !== undefined && (marker < 1 || marker > markerCount)) return null;
      return { type: "type", text: obj.text, ...(marker !== undefined ? { marker } : {}) };
    }
    if (allowType && act === "press" && typeof obj.key === "string" && obj.key.trim()) {
      return { type: "press", key: obj.key.trim() };
    }
    if (typeof obj.choice === "string") {
      if (allowBack && obj.choice === "nav_back") return { type: "back" };
      const m = obj.choice.match(/^btn_(\d+)$/i) ?? obj.choice.match(/^(\d+)$/);
      if (m) {
        const idx = Number(m[1]);
        if (idx >= 1 && idx <= markerCount) return { type: "click_marker", marker: idx };
      }
    }
    if (typeof obj.marker === "number" && Number.isInteger(obj.marker)) {
      if (obj.marker >= 1 && obj.marker <= markerCount) {
        return { type: "click_marker", marker: obj.marker };
      }
    }
  }

  const matches = [...content.matchAll(/\bbtn_(\d+)\b/gi)];
  if (matches.length > 0) {
    const idx = Number(matches[matches.length - 1][1]);
    if (idx >= 1 && idx <= markerCount) {
      return { type: "click_marker", marker: idx };
    }
  }
  return null;
}

function parseRulerAction(
  content: string,
  allowHover: boolean,
  allowType: boolean,
  allowBack: boolean,
  allowDone: boolean
): StepAction | null {
  const obj = parseJsonObject(content);
  if (!obj) return null;
  const act = typeof obj.action === "string" ? obj.action.toLowerCase() : "";
  if (act === "done" && allowDone) {
    return { type: "done", reason: typeof obj.reason === "string" ? obj.reason : undefined };
  }
  if (act === "back" && allowBack) {
    return { type: "back" };
  }
  if (act === "click" && typeof obj.x === "number" && typeof obj.y === "number") {
    return { type: "click", x: Math.round(obj.x), y: Math.round(obj.y) };
  }
  if (act === "hover" && allowHover && typeof obj.x === "number" && typeof obj.y === "number") {
    return { type: "hover", x: Math.round(obj.x), y: Math.round(obj.y) };
  }
  if (act === "type" && allowType && typeof obj.text === "string") {
    const coords =
      typeof obj.x === "number" && typeof obj.y === "number"
        ? { x: Math.round(obj.x), y: Math.round(obj.y) }
        : {};
    return { type: "type", text: obj.text, ...coords };
  }
  if (act === "press" && allowType && typeof obj.key === "string" && obj.key.trim()) {
    return { type: "press", key: obj.key.trim() };
  }
  if (act === "scroll") {
    const dy = typeof obj.dy === "number" ? Math.round(obj.dy) : 350;
    return { type: "scroll", dy };
  }
  return null;
}

function buildBlindHistoryText(history: string[], mode: "markers" | "ruler"): string {
  if (history.length === 0) {
    return mode === "markers"
      ? "Pick the single best numbered red sticker to click first."
      : "Choose your first action using the pixel ruler along the top (x) and left (y) edges.";
  }
  return `Already tried: ${history.join(" -> ")}. Choose your next action based only on what you see in this screenshot.`;
}

export function createModelClient(config: ModelConfig): ModelClient {
  if (!config.baseUrl || config.baseUrl.trim() === "") {
    throw new Error("model.baseUrl is required (no default model endpoint is configured).");
  }
  const endpointUrl = resolveEndpointUrl(config.baseUrl, config.protocol);
  const timeoutMs = config.timeoutMs ?? 60_000;

  return {
    protocol: config.protocol,
    baseUrl: endpointUrl,
    model: config.model,

    async decide(input: DecideInput): Promise<ModelDecision> {
      const headers = buildHeaders(config);
      const personaPrefix = input.persona ? `${input.persona.trim()} ` : "";
      const histText = buildBlindHistoryText(input.history, input.shot.mode);
      const dataUrl = `data:${input.shot.mimeType};base64,${input.shot.base64}`;
      const t0 = Date.now();

      if (config.protocol === "systemone") {
        if (input.shot.mode !== "markers") {
          throw new Error(
            `Protocol "systemone" requires mode "markers" (numbered red stickers) because decision models pick discrete choices.`
          );
        }
        const markerCount = input.shot.markerCount ?? 0;
        const canBack = Boolean(input.allowBack && input.history.length > 0);
        if (markerCount < 1 && !canBack) {
          throw new Error("No clickable markers found in screenshot.");
        }
        const activeSet = new Set(input.activeMarkerIndices ?? []);
        const criteria: Record<string, string> = {};
        for (let i = 1; i <= markerCount; i++) {
          if (input.history.length > 0 && activeSet.has(i)) continue;
          criteria[`btn_${i}`] = `Red numbered sticker ${i} in the screenshot`;
        }
        if (Object.keys(criteria).length === 0) {
          for (let i = 1; i <= markerCount; i++) {
            criteria[`btn_${i}`] = `Red numbered sticker ${i} in the screenshot`;
          }
        }
        if (canBack) {
          criteria.nav_back = "Go back to the previous screen";
        }

        const payload: Record<string, unknown> = {
          state: `${personaPrefix}Goal: "${input.goal}". Red numbered stickers mark clickable controls. ${histText}`,
          images: [dataUrl],
          questions: {
            next_action: {
              type: "choice",
              instructions: "Pick the single best option next.",
              criteria,
            },
          },
        };
        if (config.model) payload.model = config.model;

        const res = await fetch(endpointUrl, {
          method: "POST",
          headers,
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(timeoutMs),
        });
        const ms = Date.now() - t0;
        const bodyText = await res.text();
        if (!res.ok) {
          throw new Error(`Model request failed (${res.status}) at ${endpointUrl}: ${bodyText.slice(0, 200)}`);
        }
        const parsed = JSON.parse(bodyText) as {
          answers?: { next_action?: Record<string, unknown> };
          ms?: number;
        };
        const ans = parsed.answers?.next_action;
        if (!ans || typeof ans.choice !== "string") {
          throw new Error(`Invalid systemone response: missing answers.next_action.choice`);
        }
        const confidence =
          typeof ans.confidence === "number" && Number.isFinite(ans.confidence)
            ? Number(ans.confidence.toFixed(4))
            : null;
        if (input.allowBack && ans.choice === "nav_back") {
          return {
            action: { type: "back" },
            confidence,
            probabilities: extractProbabilities(ans),
            ms: typeof parsed.ms === "number" ? parsed.ms : ms,
          };
        }
        const match = ans.choice.match(/^btn_(\d+)$/i) ?? ans.choice.match(/^(\d+)$/);
        if (!match) {
          throw new Error(`Invalid systemone choice "${ans.choice}" (expected btn_N).`);
        }
        const marker = Number(match[1]);
        if (marker < 1 || marker > markerCount) {
          throw new Error(`Model picked out-of-range marker ${marker} (available: 1..${markerCount}).`);
        }
        return {
          action: { type: "click_marker", marker },
          confidence,
          probabilities: extractProbabilities(ans),
          ms: typeof parsed.ms === "number" ? parsed.ms : ms,
        };
      }

      // OpenAI-compatible vision chat completions
      const allowType = Boolean(input.allowType);
      const allowBack = Boolean(input.allowBack);
      let prompt: string;
      if (input.shot.mode === "markers") {
        const markerCount = input.shot.markerCount ?? 0;
        const canBack = Boolean(allowBack && input.history.length > 0);
        if (markerCount < 1 && !canBack && !input.allowDone) {
          throw new Error("No clickable markers found in screenshot.");
        }
        const actions: string[] = markerCount > 0 ? ['{"choice":"btn_N"}'] : [];
        if (allowType && markerCount > 0) {
          actions.push('{"action":"type","marker":N,"text":"..."}');
          actions.push('{"action":"press","key":"Enter"}');
        }
        if (allowBack) actions.push('{"action":"back"}');
        if (input.allowDone) actions.push('{"action":"done","reason":"..."}');
        const markerDesc =
          markerCount > 0
            ? `red numbered stickers (1 to ${markerCount}) on interactive controls`
            : "no interactive controls with numbered stickers (dead end)";
        prompt =
          `${personaPrefix}You are looking at a screenshot with ${markerDesc}. ` +
          `Goal: "${input.goal}". ${histText} ` +
          `Respond with ONLY valid JSON using one of: ${actions.join(" | ")}`;
      } else {
        const actions = ['{"action":"click","x":120,"y":240}'];
        if (input.allowHover) actions.push('{"action":"hover","x":120,"y":240}');
        if (allowType) {
          actions.push('{"action":"type","x":120,"y":240,"text":"..."}');
          actions.push('{"action":"press","key":"Enter"}');
        }
        if (allowBack) actions.push('{"action":"back"}');
        actions.push('{"action":"scroll","dy":350}');
        if (input.allowDone) actions.push('{"action":"done","reason":"..."}');
        prompt =
          `${personaPrefix}You are looking at a screenshot wrapped in a pixel ruler (x across the top, y down the left). ` +
          `Goal: "${input.goal}". ${histText} ` +
          `Respond with ONLY valid JSON using one of: ${actions.join(" | ")}`;
      }

      const payload: Record<string, unknown> = {
        temperature: 0,
        max_tokens: 400,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: prompt },
              { type: "image_url", image_url: { url: dataUrl } },
            ],
          },
        ],
      };
      if (config.model) payload.model = config.model;

      const res = await fetch(endpointUrl, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const ms = Date.now() - t0;
      const bodyText = await res.text();
      if (!res.ok) {
        throw new Error(`Model request failed (${res.status}) at ${endpointUrl}: ${bodyText.slice(0, 200)}`);
      }
      const parsed = JSON.parse(bodyText) as Record<string, unknown> & {
        choices?: Array<{ message?: { content?: unknown } }>;
      };
      const contentRaw = parsed.choices?.[0]?.message?.content;
      const content = typeof contentRaw === "string" ? contentRaw : JSON.stringify(contentRaw ?? "");

      const action =
        input.shot.mode === "markers"
          ? parseMarkerAction(content, input.shot.markerCount ?? 0, allowType, allowBack, input.allowDone)
          : parseRulerAction(content, input.allowHover, allowType, allowBack, input.allowDone);

      if (!action) {
        throw new Error(`Could not parse valid action from model output: ${content.slice(0, 160)}`);
      }

      const topConfidence =
        typeof parsed.confidence === "number" && Number.isFinite(parsed.confidence)
          ? Number(parsed.confidence.toFixed(4))
          : null;

      return {
        action,
        confidence: topConfidence,
        probabilities: extractProbabilities(parsed),
        ms,
        raw: content.slice(0, 200),
      };
    },
  };
}

export async function doctorCheck(client: ModelClient): Promise<DoctorResult> {
  const t0 = Date.now();
  try {
    const decision = await client.decide({
      shot: {
        screenshotPath: "<doctor-synthetic>",
        base64: TINY_TEST_PNG_BASE64,
        mimeType: "image/png",
        mode: "markers",
        viewport: { width: 64, height: 64 },
        markerCount: 2,
      },
      goal: "Health check: pick either numbered sticker.",
      history: [],
      allowHover: false,
      allowDone: false,
    });
    return {
      v: SCHEMA_VERSION,
      ok: true,
      protocol: client.protocol,
      baseUrl: client.baseUrl,
      model: client.model,
      ms: Date.now() - t0,
      decision,
    };
  } catch (err) {
    return {
      v: SCHEMA_VERSION,
      ok: false,
      protocol: client.protocol,
      baseUrl: client.baseUrl,
      model: client.model,
      ms: Date.now() - t0,
      error: (err as Error).message,
    };
  }
}
