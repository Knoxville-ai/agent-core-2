import { randomBytes } from "node:crypto";
import type { ServerResponse } from "node:http";

import { log } from "../log.js";

/**
 * Warm the openclaw gateway once it is ready, so the first person to message
 * the agent after a restart does not pay openclaw's one-time start-up work.
 *
 * Why: the first chat request a fresh gateway serves loads its provider
 * plugins, model catalog and agent harness before the run even starts. On a
 * production vessel that measured ~4.7 s (first new conversation after a
 * restart: first model call at 10.7 s; the next new conversation: 6.0 s). Every
 * deploy, Railway auto-update and memory recycle restarts the gateway, so
 * someone pays it after each one.
 *
 * How: one ordinary chat-completions request through the gateway, on a session
 * key no conversation uses. It names the agent's own default model in
 * `x-openclaw-model`, as a turn on a picked session model does: openclaw checks
 * such an override against its whole model catalog, and building that catalog
 * the first time (every provider plugin, ~4 s blocking the event loop in
 * production) is the biggest piece of the start-up. If openclaw rejects the
 * override, the warm-up runs again without it. It takes the same path a real turn does (plugins,
 * hooks, model resolution, tool catalog, tool servers), so whatever openclaw
 * loads lazily is loaded. Its model call never reaches OpenRouter: the cost
 * proxy recognises the per-boot marker in the prompt and answers with a canned
 * one-word stream (see `answerWarmupCall`). Nothing is billed, and no usage is
 * recorded: the shim drops usage for a session it did not start
 * (UsageAccumulator.add).
 *
 * Only runs when the cost proxy is up (OpenRouter agents). Without the proxy
 * the warm-up's model call would be a real, billed call, so it is skipped.
 * `OPENCLAW_GATEWAY_WARMUP=false` turns it off.
 */

/** The session key the warm-up runs under. Not `webchat:`/`task:`/`voice:`, so
 *  no knox plugin treats it as a conversation, task or call. */
export const WARMUP_SESSION_KEY = "knox-warmup:gateway";

/**
 * How long to let openclaw apply a config hot-reload before warming. The vessel
 * writes openclaw.json once right after the gateway is ready (the post-start
 * skills refresh); openclaw notices within a second and reloads, which throws
 * away what a warm-up just loaded (on Friday the first turn after it rebuilt 45
 * provider plugins, ~4 s with the event loop blocked). So the warm-up runs
 * after that write, plus this.
 */
export const WARMUP_AFTER_RELOAD_MS = 3_000;

/** Generous: the run includes connecting every tool server. */
const WARMUP_TIMEOUT_MS = 60_000;

/** Markers of warm-ups in flight. A marker is a random per-run string, so the
 *  proxy short-circuits only the warm-up's own call, never a real prompt. */
const pendingMarkers = new Set<string>();

/** The marker in `body` of a warm-up in flight, or null. Cheap enough for every
 *  chat request: a set that is empty except during a warm-up. */
export function warmupMarkerIn(body: Buffer | string): string | null {
  if (pendingMarkers.size === 0) return null;
  const text = typeof body === "string" ? body : body.toString("utf8");
  for (const marker of pendingMarkers) {
    if (text.includes(marker)) return marker;
  }
  return null;
}

/**
 * Answer a warm-up's model call with a minimal OpenAI-style stream, as
 * OpenRouter would: one text delta, a stop, zero usage, `[DONE]`.
 */
export function answerWarmupCall(res: ServerResponse, model = "knox/warmup"): void {
  const frame = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`;
  const id = `gen-warmup-${Date.now()}`;
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  res.write(frame({ id, object: "chat.completion.chunk", model, choices: [{ index: 0, delta: { role: "assistant", content: "ok" } }] }));
  res.write(
    frame({
      id,
      object: "chat.completion.chunk",
      model,
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    }),
  );
  res.end("data: [DONE]\n\n");
}

export interface WarmupDeps {
  /** Gateway chat-completions URL. */
  url: string;
  /** Bearer token for the gateway. */
  token: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  /** Test hook for the marker; random otherwise. */
  marker?: string;
  /** The agent's default model as "<provider>/<id>", sent as `x-openclaw-model`
   *  so openclaw builds its model catalog now (see the header). */
  modelRef?: string;
}

export interface WarmupResult {
  ok: boolean;
  ms: number;
  /** Whether the canned answer came back, i.e. the run reached a model call. */
  reachedModel: boolean;
  error?: string;
}

/**
 * Send one warm-up turn through the gateway and read it to the end. Never
 * throws: a failed warm-up only means the first real turn pays the start-up.
 */
export async function warmGateway(deps: WarmupDeps): Promise<WarmupResult> {
  const started = performance.now();
  const first = await warmOnce(deps, deps.modelRef);
  const result =
    !first.ok && deps.modelRef && first.status !== undefined ? await warmOnce(deps, undefined) : first;
  return { ...result, ms: Math.round(performance.now() - started) };
}

async function warmOnce(
  deps: WarmupDeps,
  modelRef: string | undefined,
): Promise<WarmupResult & { status?: number }> {
  const doFetch = deps.fetch ?? fetch;
  const marker = deps.marker ?? `knox-gateway-warmup-${randomBytes(12).toString("hex")}`;
  const started = performance.now();
  const ms = () => Math.round(performance.now() - started);
  pendingMarkers.add(marker);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), deps.timeoutMs ?? WARMUP_TIMEOUT_MS);
  try {
    const res = await doFetch(deps.url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${deps.token}`,
        "Content-Type": "application/json",
        Accept: "text/event-stream",
        "x-openclaw-session-key": WARMUP_SESSION_KEY,
        ...(modelRef ? { "x-openclaw-model": modelRef } : {}),
      },
      body: JSON.stringify({
        model: process.env.OPENCLAW_MODEL_ROUTE ?? "openclaw/default",
        stream: true,
        messages: [{ role: "user", content: `${marker} Reply with one word.` }],
      }),
      signal: controller.signal,
    });
    const text = await res.text();
    const reachedModel = text.includes('"ok"');
    if (!res.ok) return { ok: false, ms: ms(), reachedModel, status: res.status, error: `HTTP ${res.status}` };
    return { ok: true, ms: ms(), reachedModel };
  } catch (err) {
    return { ok: false, ms: ms(), reachedModel: false, error: String(err) };
  } finally {
    clearTimeout(timer);
    pendingMarkers.delete(marker);
  }
}

/**
 * Wait for the gateway (and `delayMs` more), then warm it. For boot and after
 * an in-place restart, once the post-start skills refresh is written.
 * Fire and forget: logs the outcome, never throws.
 */
export async function warmWhenReady(
  gateway: { waitUntilReady(): Promise<boolean> },
  deps: WarmupDeps,
  reason: string,
  delayMs = 0,
): Promise<void> {
  const ready = await gateway.waitUntilReady().catch(() => false);
  if (!ready) return;
  if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
  const result = await warmGateway(deps);
  if (result.ok) {
    log.info("gateway warmed", { reason, ms: result.ms, reached_model: result.reachedModel });
  } else {
    log.warn("gateway warm-up failed (non-fatal)", { reason, ms: result.ms, err: result.error });
  }
}
