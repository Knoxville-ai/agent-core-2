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

import { TaskSessionRegistry } from "./task-session-registry.js";

export const REASONING_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

/** A valid effort, or null. Case-insensitive; anything else is null. */
export function parseReasoningEffort(value: unknown): ReasoningEffort | null {
  if (typeof value !== "string") return null;
  const v = value.trim().toLowerCase();
  return (REASONING_EFFORTS as readonly string[]).includes(v) ? (v as ReasoningEffort) : null;
}

/**
 * Per-task reasoning efforts (task-session-registry.ts): keyed by session key
 * while the task runs, and by openclaw session id once the plugin has bound one.
 */
export class ReasoningEffortRegistry extends TaskSessionRegistry<ReasoningEffort> {}

/** The process-wide registry: the task runner and the internal bind route write
 *  it, the cost proxy reads it. They all run in the shim process. */
export const taskReasoningEfforts = new ReasoningEffortRegistry();
