/**
 * Reasoning effort: how much a reasoning model thinks before it answers.
 *
 * OpenRouter takes it as `reasoning: { effort }` on a chat request and hands it
 * to each provider in that provider's own terms (Anthropic's
 * `output_config.effort`, OpenAI's `reasoning_effort`, …). Thinking tokens are
 * billed as output, so on a tool-heavy agent the effort is often the largest
 * part of the bill: lower effort is cheaper and faster, higher effort is for
 * genuinely hard work.
 *
 * Two levels, both applied by the cost proxy (cost-proxy.ts), the one place
 * every OpenRouter call passes through:
 *
 *   - Agent-wide: LLM_REASONING_EFFORT. Unset leaves the model's own default.
 *     Fills in an effort only where the request carries none.
 *   - Per task: the platform sends `reasoning_effort` with a task (a routine's
 *     setting). It wins over the agent-wide value for that task's calls.
 *
 * Getting the per-task value onto the right calls: the task runner knows the
 * task's openclaw session KEY (`task:<id>`), but a model request carries only
 * openclaw's session ID (as `prompt_cache_key`), and openclaw forwards no
 * custom request headers to the provider. So the knox-usage-telemetry plugin
 * reports `{session_key, session_id}` from openclaw's `before_model_resolve`
 * hook, which runs before every run's first model call, and the registry below
 * maps the id back to the task's effort. A run whose binding never arrives
 * simply falls back to the agent-wide value.
 */

export const REASONING_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

/** A valid effort, or null. Case-insensitive; anything else is null. */
export function parseReasoningEffort(value: unknown): ReasoningEffort | null {
  if (typeof value !== "string") return null;
  const v = value.trim().toLowerCase();
  return (REASONING_EFFORTS as readonly string[]).includes(v) ? (v as ReasoningEffort) : null;
}

/** openclaw may prefix a session key with `agent:<agentId>:`; the shim's own
 *  keys never carry it. Compare keys without it. */
function canonicalKey(sessionKey: string): string {
  return sessionKey.replace(/^agent:[^:]+:/, "");
}

/** Session ids kept at most. Ids are dropped when their task ends; this only
 *  bounds a leak if an end were ever missed. */
const MAX_BOUND_IDS = 2000;

/**
 * Per-task reasoning efforts, keyed by session key while the task runs, and by
 * openclaw session id once the plugin has bound one to it.
 */
export class ReasoningEffortRegistry {
  #byKey = new Map<string, ReasoningEffort>();
  #byId = new Map<string, { key: string; effort: ReasoningEffort }>();

  /** Record a task's effort for the duration of its turn. Null clears it. */
  set(sessionKey: string, effort: ReasoningEffort | null | undefined): void {
    const key = canonicalKey(sessionKey);
    if (!effort) {
      this.clear(key);
      return;
    }
    this.#byKey.set(key, effort);
  }

  /** Forget a task's effort and every session id bound to it. */
  clear(sessionKey: string): void {
    const key = canonicalKey(sessionKey);
    this.#byKey.delete(key);
    for (const [id, entry] of this.#byId) {
      if (entry.key === key) this.#byId.delete(id);
    }
  }

  /**
   * Tie an openclaw session id to a session key. Returns whether the key has an
   * effort (otherwise nothing is stored: the agent-wide value applies).
   */
  bind(sessionKey: string, sessionId: string): boolean {
    const key = canonicalKey(sessionKey);
    const effort = this.#byKey.get(key);
    if (!effort || !sessionId) return false;
    this.#byId.delete(sessionId);
    this.#byId.set(sessionId, { key, effort });
    while (this.#byId.size > MAX_BOUND_IDS) {
      const oldest = this.#byId.keys().next().value;
      if (oldest === undefined) break;
      this.#byId.delete(oldest);
    }
    return true;
  }

  /** The effort for a request's openclaw session id, if a running task set one. */
  forSessionId(sessionId: string | null | undefined): ReasoningEffort | undefined {
    if (!sessionId) return undefined;
    return this.#byId.get(sessionId)?.effort;
  }
}

/** The process-wide registry: the task runner and the internal bind route write
 *  it, the cost proxy reads it. They all run in the shim process. */
export const taskReasoningEfforts = new ReasoningEffortRegistry();
