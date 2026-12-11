import {
  createServer,
  request as httpRequest,
  type ClientRequest,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { request as httpsRequest } from "node:https";
import { performance } from "node:perf_hooks";
import type { Writable } from "node:stream";

import { log } from "../log.js";
import type { AgentEnv } from "../env.js";
import type { CostSample, UsageAccumulator } from "./usage-telemetry.js";
import { sniffUsageCost } from "./cost-sniffer.js";
import { StreamFrameClock } from "./stream-frames.js";
import { describePrompt, type PromptComposition } from "./prompt-composition.js";
import { taskReasoningEfforts, type ReasoningEffort } from "./reasoning-effort.js";
import { stripDisabledTools, taskToolFilters, type TaskToolFilter, type ToolsStripped } from "./task-tools.js";
import { answerWarmupCall, warmupMarkerIn } from "./gateway-warmup.js";

/**
 * The in-shim OpenRouter cost proxy.
 *
 * Why it exists
 * -------------
 * OpenRouter returns the real, discount-inclusive charge for every call in the
 * response `usage.cost`. openclaw throws it away before anything downstream can
 * read it: its usage normalizer keeps only token counts, its OpenAI-compat
 * stream reports openclaw's own runId instead of OpenRouter's generation id, and
 * no plugin hook carries cost. So the shim cannot recover the real cost from
 * openclaw at all — the only place it survives is OpenRouter's raw HTTP
 * response.
 *
 * This proxy sits in front of OpenRouter: provisioning points
 * `models.providers.openrouter.baseUrl` at it (see render-workspace.ts), so
 * every model call openclaw makes flows through here on its way to
 * `openrouter.ai`. The proxy forwards the request and streams the response back
 * BYTE-FOR-BYTE UNCHANGED, while teeing a copy to a sniffer that reads
 * `usage.cost` off the trailing usage frame. The cost is handed to the
 * UsageAccumulator, which correlates it to the live turn by token counts (the
 * same per-call telemetry the knox-usage-telemetry plugin already feeds it).
 *
 * It also keeps each call inside the model's context window. openclaw sends a
 * model's listed max output as the call's max_tokens, and OpenRouter rejects a
 * call whose prompt + max_tokens exceeds the window. Some listings reserve
 * nearly all of it (z-ai/glm-5.2: 943,718 of 1,048,576), which leaves too little
 * room for a long session's prompt, so the proxy lowers any larger limit to
 * OPENROUTER_MAX_OUTPUT_TOKENS. openclaw.json carries the same cap for the
 * models it overlays (provision/openrouter-output-caps.ts); this is the
 * backstop for every call.
 *
 * Safety posture
 * --------------
 *   - Loopback only. Bound to 127.0.0.1 — it carries the OpenRouter key and must
 *     never be reachable off-box. openclaw connects over loopback.
 *   - Minimal rewrites. A chat request changes in five ways only: it asks for
 *     `usage: { include: true }`; an output limit above
 *     OPENROUTER_MAX_OUTPUT_TOKENS is lowered to it (never raised, never added);
 *     a Claude call that asks for no prompt caching gets OpenRouter's
 *     automatic cache breakpoint (see "Prompt caching" below); a configured
 *     reasoning effort is applied (see "Reasoning effort" below); and a
 *     routine task's turned-off tools are left out of `tools` (task-tools.ts).
 *     Everything
 *     else forwards as sent; see prepareChatBody.
 *   - Fail-open on observation. Sniffing runs on a tee and is fully wrapped: a
 *     parse error, an oversize body, or an unexpected shape yields no cost and
 *     never touches the forwarded bytes. The worst case is a turn priced by the
 *     token estimate instead of the actual charge — exactly today's behavior.
 *   - Kill switch. OPENROUTER_COST_TRACKING=false (or a non-OpenRouter provider)
 *     skips the proxy entirely; provisioning then leaves openclaw pointed
 *     straight at OpenRouter.
 *
 * Prompt caching
 * --------------
 * Every call of a turn re-sends the whole prompt: system prompt, every tool
 * schema, the history so far. OpenAI-family, DeepSeek, GLM and Gemini models on
 * OpenRouter cache that prefix on their own. Claude does not: Anthropic caches
 * only what a request marks with `cache_control`, and openclaw sends no marker on
 * the openai-completions path this vessel uses for OpenRouter (nor on any route
 * whose baseUrl is not openrouter.ai, which this proxy makes every route). So a
 * Claude agent paid full price for its whole prompt on every call.
 *
 * The proxy therefore adds OpenRouter's top-level `cache_control` to Claude calls
 * (`anthropic/...` models) that carry no cache marker of their own. OpenRouter
 * places that breakpoint on the last cacheable block and moves it forward as the
 * conversation grows, so each call writes its prompt to the cache and the next
 * call reads it back at a tenth of the input price (writes cost 1.25x for the 5
 * minute cache, 2x for 1 hour). LLM_CACHE_RETENTION picks the cache: unset or
 * "short" = 5 minutes, "long" = 1 hour, "none" = no marker. A request that
 * already marks blocks itself is left alone, so the 4-breakpoint limit is never
 * exceeded.
 *
 * Reasoning effort
 * ----------------
 * This vessel never configures an openclaw thinking level, so every run is
 * `thinking=off`. For a model whose catalog entry lists `"none"` among its
 * efforts (recent OpenAI models), openclaw turns that into
 * `reasoning: { effort: "none" }` on every call; for others it sends no effort
 * and the model uses its default. The proxy sets OpenRouter's
 * `reasoning: { effort }` instead (see reasoning-effort.ts): a running task's
 * own effort (a routine's setting) replaces whatever the request carries;
 * otherwise LLM_REASONING_EFFORT fills in an effort where the request has none
 * or only openclaw's automatic `"none"` (never a choice anyone made here). Unset everywhere = unchanged
 * request. Under OpenRouter's default routing a provider that does not take the
 * field ignores it, so models that do not reason are unaffected. The value
 * stays the same for every call of a conversation, so it never breaks the
 * prompt cache.
 */

/** Hop-by-hop and connection-specific headers that must not be forwarded. */
const STRIP_REQUEST_HEADERS = new Set([
  "host",
  "connection",
  "proxy-connection",
  "keep-alive",
  "transfer-encoding",
  "upgrade",
  // Force an identity response so the sniffer reads plaintext. openclaw handles
  // an uncompressed body fine; on loopback→OpenRouter the bandwidth is trivial.
  "accept-encoding",
]);

export interface CostProxyHandle {
  /** The loopback base URL to hand openclaw as the provider baseUrl. */
  readonly baseUrl: string;
  close(): Promise<void>;
}

/**
 * Whether the cost proxy should intercept this deployment: cost tracking on AND
 * the provider is OpenRouter (the only provider that returns a real cost). The
 * single source of truth shared by the boot path and provisioning, so
 * openclaw.json's baseUrl and the running proxy can never disagree.
 */
export function costTrackingEnabled(env: AgentEnv): boolean {
  return env.OPENROUTER_COST_TRACKING && env.LLM_PROVIDER.trim().toLowerCase() === "openrouter";
}

/** The loopback baseUrl openclaw's OpenRouter provider is pointed at. */
export function costProxyBaseUrl(env: AgentEnv): string {
  return `http://127.0.0.1:${env.OPENROUTER_COST_PROXY_PORT}/api/v1`;
}

/**
 * Resolve where the proxy forwards to. The real OpenRouter base, honoring an
 * operator LLM_BASE_URL override (some deployments pin a regional or gateway
 * OpenRouter host) and falling back to the public API.
 */
export function resolveUpstreamBase(env: AgentEnv): string {
  const raw = (env.OPENROUTER_UPSTREAM_URL || env.LLM_BASE_URL || "https://openrouter.ai/api/v1").trim();
  return raw.replace(/\/+$/, "");
}

/**
 * Map an incoming proxy path to the upstream path. openclaw appends the same
 * relative path it would append to the real base (e.g. `/chat/completions`),
 * and provisioning gives it a proxy baseUrl ending in `/api/v1`, so the
 * incoming path may arrive as `/api/v1/chat/completions` OR `/chat/completions`
 * depending on how openclaw composes it. Strip a leading `/api/v1` or `/v1`
 * either way, then append to the upstream base (which already carries its own
 * `/api/v1`). Idempotent and safe for both shapes.
 */
export function upstreamTarget(base: string, incomingPath: string): string {
  const suffix = incomingPath.replace(/^\/(?:api\/v1|v1)(?=\/|$)/, "");
  return base + (suffix.startsWith("/") ? suffix : `/${suffix}`);
}

/**
 * Start the cost proxy on a loopback port. Returns a handle carrying the
 * baseUrl provisioning should hand openclaw, or null when cost tracking is off
 * or the provider is not OpenRouter (nothing to intercept).
 */
export function startCostProxy(
  env: AgentEnv,
  usage: UsageAccumulator,
): Promise<CostProxyHandle | null> {
  if (!costTrackingEnabled(env)) {
    return Promise.resolve(null);
  }

  const upstreamBase = resolveUpstreamBase(env);
  let upstreamUrl: URL;
  try {
    upstreamUrl = new URL(upstreamBase);
  } catch {
    log.warn("cost proxy disabled: OPENROUTER_UPSTREAM_URL/LLM_BASE_URL is not a valid URL", {
      value: upstreamBase,
    });
    return Promise.resolve(null);
  }
  const forward = upstreamUrl.protocol === "http:" ? httpRequest : httpsRequest;

  const server = createServer((clientReq, clientRes) => {
    forwardRequest(clientReq, clientRes, env, usage, upstreamUrl, upstreamBase, forward);
  });
  // A slow or wedged model call must not be cut by the proxy — openclaw already
  // owns request timeouts. Disable the server's idle socket timeout.
  server.timeout = 0;
  server.requestTimeout = 0;
  server.headersTimeout = 0;

  return new Promise((resolve) => {
    server.once("error", (err) => {
      // Never let a proxy bind failure take the vessel down: log and fall back
      // to direct OpenRouter (no cost capture) rather than crash the shim.
      log.error("cost proxy failed to start; continuing without cost capture", {
        err: String(err),
      });
      resolve(null);
    });
    server.listen(env.OPENROUTER_COST_PROXY_PORT, "127.0.0.1", () => {
      const baseUrl = `http://127.0.0.1:${env.OPENROUTER_COST_PROXY_PORT}/api/v1`;
      usage.enableCostCorrelation();
      log.info("cost proxy listening", {
        base_url: baseUrl,
        upstream: upstreamBase,
      });
      resolve({
        baseUrl,
        close: () =>
          new Promise<void>((r) => {
            server.close(() => r());
          }),
      });
    });
  });
}

function forwardRequest(
  clientReq: IncomingMessage,
  clientRes: ServerResponse,
  env: AgentEnv,
  usage: UsageAccumulator,
  upstreamUrl: URL,
  upstreamBase: string,
  forward: typeof httpRequest | typeof httpsRequest,
): void {
  const target = upstreamTarget(upstreamBase, clientReq.url ?? "/");
  let targetUrl: URL;
  try {
    targetUrl = new URL(target);
  } catch {
    clientRes.writeHead(502, { "content-type": "application/json" });
    clientRes.end(JSON.stringify({ error: { message: "cost proxy: bad upstream target" } }));
    return;
  }

  const headers: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(clientReq.headers)) {
    if (value === undefined) continue;
    if (STRIP_REQUEST_HEADERS.has(name.toLowerCase())) continue;
    headers[name] = value;
  }
  // Host must match the upstream for TLS SNI + OpenRouter routing.
  headers["host"] = targetUrl.host;

  const baseOptions = {
    protocol: targetUrl.protocol,
    hostname: targetUrl.hostname,
    port: targetUrl.port || (targetUrl.protocol === "https:" ? 443 : 80),
    method: clientReq.method,
    path: targetUrl.pathname + targetUrl.search,
    headers,
  };

  // Response side: relay status + headers verbatim (openclaw sees exactly what
  // OpenRouter sent, minus the content-encoding we suppressed), while teeing a
  // copy to the usage.cost sniffer. The forwarded copy governs backpressure; the
  // sniffer is an in-memory sink that never stalls the pipe, and any sniffer
  // fault is swallowed so it can never reach the forwarded stream.
  //
  // `sessionCacheKey` is the session openclaw stamped on THIS request
  // (`prompt_cache_key`); the captured cost is summed under it so the turn's
  // telemetry can claim the total. Null for non-chat requests (no cost to
  // attribute).
  //
  // The same key carries each call's timing (request sent → headers → first
  // byte → end), so a turn can tell the provider's latency from its own
  // (turn-timing.ts). `sentAt` is when the request went upstream.
  const makeOnResponse =
    (
      sessionCacheKey: string | null,
      sentAt: number,
      effort?: { requested: string | null; sent: string | null },
      composition?: PromptComposition | null,
    ) =>
    (upstreamRes: IncomingMessage): void => {
      const sinceSent = (): number => Math.round((performance.now() - sentAt) * 10) / 10;
      const headersMs = sinceSent();
      let firstByteMs: number | null = null;
      let costSample: CostSample | null = null;
      // When the model really started (first byte is only OpenRouter's
      // keep-alive; stream-frames.ts). Only for a call we time.
      const frames = sessionCacheKey ? new StreamFrameClock(sinceSent) : null;
      clientRes.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
      const sniffer = makeSniffer(upstreamRes.headers["content-type"], (sample) => {
        costSample = sample;
        if (!sessionCacheKey) return;
        try {
          usage.recordCost(sessionCacheKey, sample);
          log.debug("cost proxy: captured cost", {
            session: sessionCacheKey,
            cost_usd: sample.costUsd,
            gen_id: sample.generationId ?? null,
          });
        } catch (err) {
          log.debug("cost proxy: recordCost threw (ignored)", { err: String(err) });
        }
      });
      upstreamRes.on("data", (chunk: Buffer) => {
        if (firstByteMs === null) firstByteMs = sinceSent();
        try {
          frames?.push(chunk);
        } catch {
          /* timing must never affect forwarding */
        }
        try {
          sniffer.write(chunk);
        } catch {
          /* sniffing must never affect forwarding */
        }
      });
      upstreamRes.on("end", () => {
        try {
          sniffer.end();
        } catch {
          /* ignore */
        }
        if (!sessionCacheKey) return;
        try {
          const sample = costSample as CostSample | null;
          usage.recordCallTiming(sessionCacheKey, {
            at: Date.now() - sinceSent(),
            headers_ms: headersMs,
            first_byte_ms: firstByteMs,
            ...(frames ? frames.times : {}),
            ...(effort ? { effort_requested: effort.requested, effort_sent: effort.sent } : {}),
            ...(composition ? { composition } : {}),
            total_ms: sinceSent(),
            status: upstreamRes.statusCode ?? 0,
            ...(sample?.model ? { model: sample.model } : {}),
            ...(sample ? { prompt_tokens: sample.promptTokens, completion_tokens: sample.completionTokens } : {}),
            ...(sample?.generationId ? { generation_id: sample.generationId } : {}),
          });
        } catch {
          /* timing must never affect forwarding */
        }
      });
      upstreamRes.pipe(clientRes);
    };

  const wire = (req: ClientRequest): void => {
    req.on("error", (err) => {
      log.warn("cost proxy: upstream request error", { err: String(err) });
      if (!clientRes.headersSent) {
        clientRes.writeHead(502, { "content-type": "application/json" });
        clientRes.end(
          JSON.stringify({ error: { message: `cost proxy upstream error: ${String(err)}` } }),
        );
      } else {
        clientRes.end();
      }
    });
    // If openclaw hangs up, tear down the upstream call too.
    clientRes.on("close", () => {
      if (!req.destroyed) req.destroy();
    });
  };

  // Only a chat-completions POST carries a body worth rewriting. Everything else
  // (model-catalog GETs, generation lookups, …) streams straight through.
  const contentType = typeof headers["content-type"] === "string" ? headers["content-type"] : "";
  const isChatPost =
    (clientReq.method ?? "").toUpperCase() === "POST" &&
    contentType.toLowerCase().includes("application/json") &&
    targetUrl.pathname.endsWith("/chat/completions");

  if (!isChatPost) {
    const upstreamReq = forward(baseOptions, makeOnResponse(null, performance.now()));
    wire(upstreamReq);
    clientReq.on("aborted", () => {
      if (!upstreamReq.destroyed) upstreamReq.destroy();
    });
    clientReq.pipe(upstreamReq);
    return;
  }

  // Chat POST: buffer the body to (1) read `prompt_cache_key` — the session id
  // that ties every one of this turn's calls together, so the proxy can sum their
  // costs and the turn's telemetry can claim the total — and (2) inject
  // `usage: { include: true }` so OpenRouter returns the per-request cost at all
  // (openclaw doesn't ask, and OpenRouter emits it only when asked), and (3)
  // lower an output limit that would crowd the prompt out of the context window
  // (see the header). If the body isn't parseable JSON it forwards UNCHANGED with
  // no session key, and if it exceeds the cap (never for a real chat request) it
  // streams through unchanged — a request must never break for the sake of cost
  // capture.
  const chunks: Buffer[] = [];
  let size = 0;
  let streaming = false;
  let aborted = false;
  let upstreamReq: ClientRequest | null = null;

  clientReq.on("aborted", () => {
    aborted = true;
    if (upstreamReq && !upstreamReq.destroyed) upstreamReq.destroy();
  });

  clientReq.on("data", (chunk: Buffer) => {
    if (streaming) return;
    chunks.push(chunk);
    size += chunk.length;
    if (size > MAX_INJECT_BODY_BYTES) {
      // Over the cap: forward the original body (unchanged content-length),
      // without cost capture — buffered chunks first, then the streamed remainder.
      streaming = true;
      upstreamReq = forward(baseOptions, makeOnResponse(null, performance.now()));
      wire(upstreamReq);
      for (const c of chunks) upstreamReq.write(c);
      chunks.length = 0;
      clientReq.pipe(upstreamReq);
    }
  });

  clientReq.on("end", () => {
    if (streaming || aborted) return;
    const raw = Buffer.concat(chunks);
    // The boot warm-up's own model call (gateway-warmup.ts): answered here, never
    // sent to OpenRouter, so warming the gateway costs nothing.
    if (warmupMarkerIn(raw)) {
      answerWarmupCall(clientRes);
      return;
    }
    const { body, sessionCacheKey, requestKeys, outputLowered, cacheAdded, reasoningApplied, effortRequested, effortSent, composition, toolsStripped } =
      prepareChatBody(
        raw,
        env.OPENROUTER_MAX_OUTPUT_TOKENS,
        env.LLM_CACHE_RETENTION ?? "short",
        (sessionId) => resolveReasoningEffort(sessionId, env.LLM_REASONING_EFFORT),
        (sessionId) => taskToolFilters.forSessionId(sessionId),
      );
    headers["content-length"] = String(body.length);
    if (outputLowered) noteOutputLowered(outputLowered);
    if (toolsStripped) noteToolsStripped(sessionCacheKey, toolsStripped);
    log.debug("cost proxy: forwarding chat request", {
      has_session_key: Boolean(sessionCacheKey),
      injected: body !== raw,
      request_keys: requestKeys,
      max_tokens_lowered_from: outputLowered?.from ?? null,
      cache_breakpoint_added: Boolean(cacheAdded),
      reasoning_effort: reasoningApplied ?? null,
      tools_removed: toolsStripped?.removed ?? 0,
    });
    upstreamReq = forward(
      baseOptions,
      makeOnResponse(
        sessionCacheKey,
        performance.now(),
        { requested: effortRequested ?? null, sent: effortSent ?? null },
        composition,
      ),
    );
    wire(upstreamReq);
    upstreamReq.end(body);
  });
}

/** A chat body's reasoning effort, from `reasoning.effort` or `reasoning_effort`. */
function effortOf(obj: Record<string, unknown>): string | null {
  const r = obj.reasoning;
  if (r && typeof r === "object" && !Array.isArray(r) && typeof (r as { effort?: unknown }).effort === "string") {
    return (r as { effort: string }).effort;
  }
  return typeof obj.reasoning_effort === "string" ? obj.reasoning_effort : null;
}

/** Bodies up to this size get parsed + rewritten to add usage accounting; larger
 *  ones stream through unchanged. A real chat request is a few MB at most. */
const MAX_INJECT_BODY_BYTES = 8_000_000;

/** The request fields that carry a chat call's output limit. openclaw sends one
 *  of them, per the model's `compat.maxTokensField`. */
const OUTPUT_LIMIT_FIELDS = ["max_tokens", "max_completion_tokens"] as const;

/** Prompt-cache retention, as LLM_CACHE_RETENTION spells it. */
export type CacheRetention = "short" | "long" | "none";

/** Models whose prompt is cached only when the request asks: Anthropic's, by
 *  their OpenRouter id (`anthropic/claude-...`, or a `~anthropic/...` alias). */
const EXPLICIT_CACHE_MODEL = /^~?anthropic\//i;

/** Whether any part of a request already carries a `cache_control` marker. */
function hasCacheMarker(value: unknown, depth = 0): boolean {
  if (depth > 6 || !value || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some((v) => hasCacheMarker(v, depth + 1));
  const obj = value as Record<string, unknown>;
  if ("cache_control" in obj) return true;
  return Object.values(obj).some((v) => hasCacheMarker(v, depth + 1));
}

/**
 * Add OpenRouter's automatic prompt-cache breakpoint to a Claude request that
 * has none (see "Prompt caching" in the header). Returns whether it was added.
 * Mutates `obj`.
 */
export function addCacheBreakpoint(
  obj: Record<string, unknown>,
  retention: CacheRetention = "short",
): boolean {
  if (retention === "none") return false;
  if (typeof obj.model !== "string" || !EXPLICIT_CACHE_MODEL.test(obj.model)) return false;
  if ("cache_control" in obj) return false;
  if (hasCacheMarker(obj.messages) || hasCacheMarker(obj.tools) || hasCacheMarker(obj.system)) {
    return false;
  }
  obj.cache_control = retention === "long" ? { type: "ephemeral", ttl: "1h" } : { type: "ephemeral" };
  return true;
}

/** The effort the proxy should apply to one request, and whether it may
 *  replace an effort the request already carries. */
export interface ReasoningChoice {
  effort: ReasoningEffort;
  /** True for a task's own effort, which replaces the request's; false for the
   *  agent-wide default, which only fills in a missing one. */
  override: boolean;
}

/**
 * Pick the effort for a request: the running task's (bound to this openclaw
 * session id), else the agent-wide default, else none.
 */
export function resolveReasoningEffort(
  sessionId: string | null,
  agentDefault: ReasoningEffort | undefined,
): ReasoningChoice | null {
  const task = taskReasoningEfforts.forSessionId(sessionId);
  if (task) return { effort: task, override: true };
  if (agentDefault) return { effort: agentDefault, override: false };
  return null;
}

/**
 * Set OpenRouter's `reasoning.effort` on a request (see "Reasoning effort" in
 * the header). Returns whether the body changed. Mutates `obj`.
 *
 * A default (`override: false`) leaves alone a request that already asks for an
 * effort, a token budget, or no reasoning. An override replaces those: a
 * routine's explicit setting wins.
 */
export function applyReasoningEffort(
  obj: Record<string, unknown>,
  choice: ReasoningChoice | null,
): boolean {
  if (!choice) return false;
  const existing =
    obj.reasoning && typeof obj.reasoning === "object" && !Array.isArray(obj.reasoning)
      ? (obj.reasoning as Record<string, unknown>)
      : null;
  if (!choice.override) {
    if (obj.reasoning_effort !== undefined && obj.reasoning_effort !== "none") return false;
    // openclaw's `thinking=off` arrives as effort "none" (see the header): the
    // agent default replaces that. Any other effort, a budget or an explicit
    // opt-out stays as sent.
    const automaticNone = existing?.effort === "none" && !("max_tokens" in existing) && existing.enabled !== false;
    if (existing && !automaticNone && ("effort" in existing || "max_tokens" in existing || existing.enabled === false)) {
      return false;
    }
  }
  const next: Record<string, unknown> = { ...(existing ?? {}) };
  delete next.max_tokens;
  delete next.enabled;
  next.effort = choice.effort;
  obj.reasoning = next;
  delete obj.reasoning_effort;
  return true;
}

/** Sessions whose stripped tools were already logged: once per session, not
 *  on every call. Bounded, oldest dropped. */
const strippedReported = new Set<string>();

function noteToolsStripped(sessionId: string | null, stripped: ToolsStripped): void {
  const key = sessionId ?? "";
  if (strippedReported.has(key)) return;
  strippedReported.add(key);
  if (strippedReported.size > 2000) {
    const oldest = strippedReported.values().next().value;
    if (oldest !== undefined) strippedReported.delete(oldest);
  }
  log.info("cost proxy: task's turned-off tools left out of its model calls", {
    session_id: sessionId,
    tools_before: stripped.before,
    tools_removed: stripped.removed,
    chars_removed: stripped.removedChars,
  });
}

/** A chat request whose output limit the proxy lowered. */
export interface OutputLowered {
  /** The request's `model`, when it names one. */
  model: string | null;
  /** The limit the request asked for. */
  from: number;
  /** The limit it went out with. */
  to: number;
}

/** (model, requested limit) pairs already reported, so a capped model is logged
 *  once per process instead of on every call. */
const loweredReported = new Set<string>();

function noteOutputLowered(lowered: OutputLowered): void {
  const key = `${lowered.model ?? ""}\u0000${lowered.from}`;
  if (loweredReported.has(key)) return;
  loweredReported.add(key);
  log.info("cost proxy: lowered a model's max output tokens", {
    model: lowered.model,
    requested: lowered.from,
    cap: lowered.to,
  });
}

/**
 * Prepare an OpenRouter chat-completions request body: pull out
 * `prompt_cache_key` (the session id that ties a turn's calls together, so their
 * costs can be summed and attributed) and add `usage: { include: true }` (so the
 * response carries the per-request cost at all). The injection merges into any
 * existing `usage` object and leaves every other field untouched.
 *
 * A Claude call with no cache marker of its own also gets OpenRouter's
 * top-level `cache_control` per `cacheRetention` (default "short"; "none" adds
 * nothing). See "Prompt caching" in the header.
 *
 * Given `maxOutputTokens`, an output limit (`max_tokens` or
 * `max_completion_tokens`) above it is lowered to it, so the call leaves room
 * for its prompt in the context window (see the header). A smaller limit stays
 * as it is, and a request with none gets none.
 *
 * Given `reasoningFor`, the effort it picks for the request's session id is
 * applied (see applyReasoningEffort and "Reasoning effort" in the header).
 *
 * On a body that is not a JSON object — or that fails to re-serialize — returns
 * the ORIGINAL bytes and a null session key, so the request forwards unchanged
 * and simply isn't costed. A request must never break for the sake of cost.
 */
export function prepareChatBody(
  raw: Buffer,
  maxOutputTokens?: number,
  cacheRetention: CacheRetention = "short",
  reasoningFor?: (sessionId: string | null) => ReasoningChoice | null,
  toolsFor?: (sessionId: string | null) => TaskToolFilter | null | undefined,
): {
  body: Buffer;
  sessionCacheKey: string | null;
  /** Top-level request field NAMES (never values/content) — diagnostic only, to
   *  discover which field, if any, carries a per-request session identifier. */
  requestKeys: string[];
  /** Set when the forwarded body's output limit was lowered to `maxOutputTokens`. */
  outputLowered: OutputLowered | null;
  /** True when a prompt-cache breakpoint was added (a Claude call with none). */
  cacheAdded?: boolean;
  /** The reasoning effort set on the forwarded body, when one was. */
  reasoningApplied?: ReasoningEffort | null;
  /** The effort openclaw asked for, and the effort forwarded (null: none). */
  effortRequested?: string | null;
  effortSent?: string | null;
  /** What the forwarded prompt is made of, by size (prompt-composition.ts). */
  composition?: PromptComposition | null;
  /** The task's turned-off tools dropped from the body, when any were. */
  toolsStripped?: ToolsStripped | null;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString("utf8"));
  } catch {
    return { body: raw, sessionCacheKey: null, requestKeys: [], outputLowered: null };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { body: raw, sessionCacheKey: null, requestKeys: [], outputLowered: null };
  }
  const obj = parsed as Record<string, unknown>;
  const requestKeys = Object.keys(obj);
  // openclaw's session id is usually `prompt_cache_key`; `user` is the common
  // OpenAI-style fallback some setups use instead.
  const sessionCacheKey =
    (typeof obj.prompt_cache_key === "string" && obj.prompt_cache_key
      ? obj.prompt_cache_key
      : typeof obj.user === "string" && obj.user
        ? obj.user
        : null);
  const existing =
    obj.usage && typeof obj.usage === "object" && !Array.isArray(obj.usage)
      ? (obj.usage as Record<string, unknown>)
      : {};
  obj.usage = { ...existing, include: true };
  let outputLowered: OutputLowered | null = null;
  if (typeof maxOutputTokens === "number" && maxOutputTokens > 0) {
    for (const field of OUTPUT_LIMIT_FIELDS) {
      const requested = obj[field];
      if (typeof requested === "number" && Number.isFinite(requested) && requested > maxOutputTokens) {
        obj[field] = maxOutputTokens;
        outputLowered = {
          model: typeof obj.model === "string" ? obj.model : null,
          from: requested,
          to: maxOutputTokens,
        };
      }
    }
  }
  const cacheAdded = addCacheBreakpoint(obj, cacheRetention);
  const reasoning = reasoningFor ? reasoningFor(sessionCacheKey) : null;
  const effortRequested = effortOf(obj);
  const reasoningApplied = applyReasoningEffort(obj, reasoning) ? reasoning!.effort : null;
  const effortSent = effortOf(obj);
  let composition: PromptComposition | null = null;
  try {
    composition = describePrompt(obj);
  } catch {
    /* sizing is diagnostic only */
  }
  const toolsStripped = toolsFor ? stripDisabledTools(obj, toolsFor(sessionCacheKey)) : null;
  try {
    return {
      body: Buffer.from(JSON.stringify(obj), "utf8"),
      sessionCacheKey,
      requestKeys,
      outputLowered,
      cacheAdded,
      reasoningApplied,
      effortRequested,
      effortSent,
      composition,
      toolsStripped,
    };
  } catch {
    return { body: raw, sessionCacheKey, requestKeys, outputLowered: null };
  }
}

/**
 * A tiny stream-shaped adapter around the pure sniffUsageCost parser. Returns an
 * object with `write`/`end`; it feeds bytes to the parser and calls `onCost`
 * once, on end, if a usable cost was found. Deliberately NOT a real
 * stream.Writable — it must never exert backpressure on the tee.
 */
function makeSniffer(
  contentType: string | undefined,
  onCost: (sample: import("./usage-telemetry.js").CostSample) => void,
): Pick<Writable, "write" | "end"> {
  const parser = sniffUsageCost(contentType);
  return {
    write(chunk: Buffer): boolean {
      try {
        parser.push(chunk);
      } catch {
        /* fail-open */
      }
      return true;
    },
    end(): Writable {
      try {
        const sample = parser.finish();
        if (sample) onCost(sample);
        // Self-proving diagnosis of the whole cost path, logged for EVERY chat
        // response: did OpenRouter send a usage frame, did it carry a numeric
        // cost, and did we pull a sample — plus the usage frame's field NAMES
        // (never values or content) and the generation id. One deploy of this
        // answers "does cost arrive inline at all?" without inference. Debug, so
        // it's off in normal operation; a cost that lands in the DB is the real
        // signal, this is the fallback when it doesn't.
        const d = parser.diagnostics();
        log.debug("cost proxy: sniffer outcome", {
          saw_usage: d.sawUsage,
          had_cost: d.hadCost,
          got_sample: Boolean(sample),
          usage_keys: d.keys,
          gen_id: sample?.generationId ?? null,
        });
      } catch {
        /* fail-open */
      }
      // The tee never reads this return; satisfy the type only.
      return undefined as unknown as Writable;
    },
  } as Pick<Writable, "write" | "end">;
}
