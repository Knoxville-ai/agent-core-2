import type { IncomingMessage, ServerResponse } from "node:http";

import { log } from "../log.js";
import type { AgentEnv } from "../env.js";
import { isPluginLoopbackAuth } from "../openclaw/gateway-auth.js";
import { HttpError } from "./auth.js";
import { credentialKeyNames, type DelegatedCredentialStore } from "./delegated-credentials.js";
import { parseUsageSample, type UsageAccumulator } from "./usage-telemetry.js";
import type { ToolCallHub } from "./tool-telemetry.js";
import { readJsonBody, sendJson } from "./util.js";
import { taskReasoningEfforts, type ReasoningEffortRegistry } from "./reasoning-effort.js";
import type { TaskSessionRegistry } from "./task-session-registry.js";
import { taskToolFilters, type TaskToolFilter } from "./task-tools.js";

/**
 * Auth for every `/internal/*` route: the plugin loopback token, which only
 * the openclaw gateway process holds (see ../openclaw/gateway-auth.ts). Not
 * the console's gateway token, and not the gateway auth token in
 * openclaw.json — both of those are reachable from places the knox plugins
 * are not, and these routes serve nobody else.
 */
export function requirePluginToken(authorization: string | undefined): void {
  if (!isPluginLoopbackAuth(authorization)) {
    throw new HttpError(401, "invalid loopback token");
  }
}

/**
 * Loopback credential lookup for the openclaw `before_tool_call` plugin.
 *
 *   GET /internal/delegated-credentials?session_key=<key>
 *     -> { credentials: { ENV_KEY: value, ... } }   (empty object when none)
 *
 * This is the ONE place the shim hands the raw delegated secret values out, and
 * it does so only to the knox-delegated-credentials plugin inside the gateway,
 * which looks them up by the `ctx.sessionKey` openclaw gives the tool call and
 * merges them into that one exec call's env — never to the model.
 *
 * Both parts are required: the plugin loopback token (401 without it) and the
 * exact `session_key` (400 without it). There is no "whichever turn is live"
 * lookup: a caller only ever receives the credentials staged for the session
 * it names.
 *
 * NEVER logs the values — but it DOES log a redacted hit/miss line (session key,
 * whether the store held an entry, the credential NAMES, and the live store size)
 * so the handoff is traceable end-to-end. Returns `{}` for an unknown/expired
 * session so the caller simply injects no env.
 */
export function handleDelegatedCredentialsLookup(
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
  _env: AgentEnv,
  store: DelegatedCredentialStore,
): void {
  requirePluginToken(req.headers.authorization);
  const sessionKey = url.searchParams.get("session_key") ?? "";
  if (!sessionKey) throw new HttpError(400, "session_key required");
  const credentials = store.get(sessionKey);
  // Redacted trace: proves the plugin reached the route and whether the store
  // had this session's creds staged. Names + counts only — never the values.
  log.info("delegated credentials lookup", {
    session_key: sessionKey,
    hit: Object.keys(credentials).length > 0,
    keys: credentialKeyNames(credentials),
    store_size: store.size(),
  });
  sendJson(res, 200, { credentials });
}

/**
 * Loopback token-usage ingest for the openclaw `knox-usage-telemetry` plugin.
 *
 *   POST /internal/llm-usage
 *     { session_key: "<key>", sample: { input, output, cache_read, cache_write, ... } }
 *     -> { ok: true }
 *
 * One POST per MODEL CALL, not per turn — openclaw's `llm_output` hook fires on
 * every iteration of the agentic loop. The shim folds them into a per-turn
 * rollup and writes the totals onto the assistant row's `token_usage` when the
 * turn finalizes.
 *
 * This exists because openclaw's OpenAI-compat endpoint flattens
 * `prompt_tokens = input + cacheRead` and drops the split, so the SSE `usage`
 * frame the shim already reads cannot distinguish a cache hit from a miss.
 *
 * Authed with the plugin loopback token, like `/internal/delegated-credentials`.
 * Carries token COUNTS only — never
 * prompt text, assistant text, or tool arguments.
 *
 * Always 200s. Telemetry must never be able to fail a turn, so an unparseable
 * body is counted and dropped rather than surfaced as an error the plugin would
 * retry.
 */
export async function handleLlmUsageIngest(
  req: IncomingMessage,
  res: ServerResponse,
  env: AgentEnv,
  usage: UsageAccumulator,
): Promise<void> {
  requirePluginToken(req.headers.authorization);
  const body = await readJsonBody<Record<string, unknown>>(req).catch(() => null);
  const sessionKey = typeof body?.session_key === "string" ? body.session_key : "";
  // openclaw's session id off the llm_output event — the key the cost proxy
  // summed this turn's per-call cost under (it reads the same id as the request's
  // `prompt_cache_key`). Optional: absent from an older plugin, in which case the
  // turn keeps its token breakdown and just gets no actual cost.
  const sessionId = typeof body?.session_id === "string" ? body.session_id : undefined;
  const sample = parseUsageSample(body);
  if (!sessionKey || !sample) {
    log.debug("llm usage ingest ignored", {
      session_key: sessionKey || null,
      parsed: Boolean(sample),
    });
    sendJson(res, 200, { ok: true, recorded: false });
    return;
  }
  usage.add(sessionKey, sample, sessionId);
  sendJson(res, 200, { ok: true, recorded: true });
}

/**
 * Loopback session binding for the openclaw `knox-usage-telemetry` plugin.
 *
 *   POST /internal/session-bind
 *     { session_key: "<key>", session_id: "<openclaw session id>" }
 *     -> { ok: true, bound: boolean }
 *
 * Sent from openclaw's `before_model_resolve` hook, before a run's first model
 * call, so the cost proxy can find a task's own reasoning effort and turned-off
 * tools from the session id a model request carries (see reasoning-effort.ts,
 * task-tools.ts). `bound` is true only when the key belongs to a running task
 * that has either.
 *
 * Authed with the plugin loopback token. Carries two ids, nothing else. Always
 * 200s: a missed binding only means the agent-wide effort applies.
 */
export async function handleSessionBind(
  req: IncomingMessage,
  res: ServerResponse,
  registry: ReasoningEffortRegistry = taskReasoningEfforts,
  toolFilters: TaskSessionRegistry<TaskToolFilter> = taskToolFilters,
): Promise<void> {
  requirePluginToken(req.headers.authorization);
  const body = await readJsonBody<Record<string, unknown>>(req).catch(() => null);
  const sessionKey = typeof body?.session_key === "string" ? body.session_key : "";
  const sessionId = typeof body?.session_id === "string" ? body.session_id : "";
  const ids = Boolean(sessionKey && sessionId);
  const effortBound = ids && registry.bind(sessionKey, sessionId);
  const toolsBound = ids && toolFilters.bind(sessionKey, sessionId);
  if (effortBound || toolsBound) {
    log.info("task settings bound to session", {
      session_key: sessionKey,
      reasoning_effort: effortBound ? registry.forSessionId(sessionId) : null,
      disabled_tools: toolsBound ? (toolFilters.forSessionId(sessionId)?.entries.length ?? 0) : 0,
    });
  }
  sendJson(res, 200, { ok: true, bound: effortBound || toolsBound });
}

/**
 * Loopback tool-call ingest for the openclaw `knox-tool-telemetry` plugin.
 *
 *   POST /internal/tool-call
 *     { phase: "start", session_key, tool_name, server?, tool_call_id?, args_preview? }
 *     { phase: "end",   session_key, tool_name?, tool_call_id?, status, duration_ms? }
 *     -> { ok: true }
 *
 * OpenClaw runs the tool loop internally and the OpenAI-compat stream the shim
 * reads carries no tool calls, so this side channel is the ONLY way the shim
 * learns a tool ran. The `start` phase inserts a row into `agent_tool_calls`
 * (attributed to the live turn's conversation/task/assistant message); the `end`
 * phase enriches it with the outcome. See tool-telemetry.ts.
 *
 * Same plugin loopback token as `/internal/llm-usage`.
 * `args_preview` was already redacted + size-bounded by the plugin, inside the
 * gateway, before it crossed this route — no secret and no raw prompt text is
 * ever meant to arrive here.
 *
 * Always 200s. Telemetry must never be able to fail a tool call, so a bad body
 * is counted and dropped rather than surfaced as an error the plugin would retry.
 */
export async function handleToolCallIngest(
  req: IncomingMessage,
  res: ServerResponse,
  env: AgentEnv,
  hub: ToolCallHub,
): Promise<void> {
  requirePluginToken(req.headers.authorization);
  if (!hub.enabled) {
    sendJson(res, 200, { ok: true, recorded: false });
    return;
  }
  const body = await readJsonBody<Record<string, unknown>>(req).catch(() => null);
  const phase = typeof body?.phase === "string" ? body.phase : "";
  const sessionKey = typeof body?.session_key === "string" ? body.session_key : null;
  const toolName = typeof body?.tool_name === "string" ? body.tool_name : null;
  const toolCallId =
    typeof body?.tool_call_id === "string" ? body.tool_call_id : null;

  try {
    if (phase === "start") {
      if (!toolName) {
        sendJson(res, 200, { ok: true, recorded: false });
        return;
      }
      await hub.recordStart({
        sessionKey,
        toolName,
        server: typeof body?.server === "string" ? body.server : null,
        toolCallId,
        argsPreview: body?.args_preview ?? null,
      });
    } else if (phase === "end") {
      const status = body?.status === "error" ? "error" : "ok";
      const durationRaw = body?.duration_ms;
      await hub.recordEnd({
        sessionKey,
        toolName,
        toolCallId,
        status,
        error: typeof body?.error === "string" ? body.error : null,
        durationMs:
          typeof durationRaw === "number" && Number.isFinite(durationRaw)
            ? durationRaw
            : null,
      });
    } else {
      sendJson(res, 200, { ok: true, recorded: false });
      return;
    }
  } catch (err) {
    // Fail open — a telemetry error must never propagate to the tool call.
    log.warn("tool-call ingest threw (non-fatal)", { err: String(err) });
  }
  sendJson(res, 200, { ok: true, recorded: true });
}
