/**
 * A running task's own settings, found again from the openclaw session id a
 * model request carries.
 *
 * The task runner knows the task's openclaw session KEY (`task:<id>`), but a
 * model request carries only openclaw's session ID (as `prompt_cache_key`), and
 * openclaw forwards no custom request headers to the provider. So the
 * knox-usage-telemetry plugin reports `{session_key, session_id}` from
 * openclaw's `before_model_resolve` hook, which runs before every run's first
 * model call (POST /internal/session-bind), and a registry maps the id back to
 * the task's setting. A run whose binding never arrives falls back to the
 * agent-wide behaviour.
 *
 * Used for a routine's reasoning effort (reasoning-effort.ts) and the tools it
 * turns off (task-tools.ts).
 */

/** openclaw may prefix a session key with `agent:<agentId>:`; the shim's own
 *  keys never carry it. Compare keys without it. */
export function canonicalSessionKey(sessionKey: string): string {
  return sessionKey.replace(/^agent:[^:]+:/, "");
}

/** Session ids kept at most. Ids are dropped when their task ends; this only
 *  bounds a leak if an end were ever missed. */
const MAX_BOUND_IDS = 2000;

/**
 * Per-task values, keyed by session key while the task runs, and by openclaw
 * session id once the plugin has bound one to it.
 */
export class TaskSessionRegistry<T> {
  #byKey = new Map<string, T>();
  #byId = new Map<string, { key: string; value: T }>();

  /** Record a task's value for the duration of its turn. Null clears it. */
  set(sessionKey: string, value: T | null | undefined): void {
    const key = canonicalSessionKey(sessionKey);
    if (value === null || value === undefined) {
      this.clear(key);
      return;
    }
    this.#byKey.set(key, value);
  }

  /** Forget a task's value and every session id bound to it. */
  clear(sessionKey: string): void {
    const key = canonicalSessionKey(sessionKey);
    this.#byKey.delete(key);
    for (const [id, entry] of this.#byId) {
      if (entry.key === key) this.#byId.delete(id);
    }
  }

  /**
   * Tie an openclaw session id to a session key. Returns whether the key has a
   * value (otherwise nothing is stored: the agent-wide behaviour applies).
   */
  bind(sessionKey: string, sessionId: string): boolean {
    const key = canonicalSessionKey(sessionKey);
    const value = this.#byKey.get(key);
    if (value === undefined || !sessionId) return false;
    this.#byId.delete(sessionId);
    this.#byId.set(sessionId, { key, value });
    while (this.#byId.size > MAX_BOUND_IDS) {
      const oldest = this.#byId.keys().next().value;
      if (oldest === undefined) break;
      this.#byId.delete(oldest);
    }
    return true;
  }

  /** The value for a session key, if a running task set one. */
  forKey(sessionKey: string | null | undefined): T | undefined {
    if (!sessionKey) return undefined;
    return this.#byKey.get(canonicalSessionKey(sessionKey));
  }

  /** The value for a request's openclaw session id, if a running task set one. */
  forSessionId(sessionId: string | null | undefined): T | undefined {
    if (!sessionId) return undefined;
    return this.#byId.get(sessionId)?.value;
  }
}
