/**
 * Tools a task turns off: a routine's "tools for this routine" setting.
 *
 * The platform sends `disabled_tools` with a task: openclaw tool ids or
 * patterns, as the model sees tools —
 *
 *   knoxville_platform__kb_create_page   one console tool
 *   knoxville_platform__*                every console tool
 *   odoo_production__*                   one MCP server's tools
 *   group:web                            an openclaw built-in group (below)
 *   web_fetch                            one built-in tool
 *
 * openclaw lists its tools once for every session (its MCP client calls
 * tools/list without a session, and no plugin hook can change a run's tool
 * list), so a task's own list is applied in two places:
 *
 *   - the cost proxy (cost-proxy.ts) drops the turned-off tools' definitions
 *     from each model request of that task's session. That is the point: a
 *     single-purpose routine stops paying, on every call, for tool schemas it
 *     never uses. The session id is matched to the task the same way as its
 *     reasoning effort (task-session-registry.ts).
 *   - the session-policy route (routes-policy.ts) refuses a call to one, in
 *     case the model names a tool it was not shown.
 *
 * The tools a routine run's frame relies on (reporting its outcome, claiming
 * work, escalating, its learning loop) stay on whatever the list says.
 */

import { TaskSessionRegistry } from "./task-session-registry.js";

/** Console tools a routine run always keeps: the run frame tells the agent to
 *  use them. Matched by bare name, with or without the server prefix. */
export const ALWAYS_KEPT_TOOLS: ReadonlySet<string> = new Set([
  "report_outcome",
  "report_task_progress",
  "claim_work",
  "report_backlog",
  "record_work",
  "list_work_ledger",
  "escalate_to_human",
  // The run frame's learning loop (console lib/routines/dispatch.ts) tells
  // every run to call these.
  "check_rules",
  "get_feedback",
  "ask_question",
  "submit_for_review",
  "propose_rule",
  // Legacy names of check_rules and propose_rule, kept for one release.
  "check_lessons",
  "propose_lesson",
]);

/** The server prefix of the console's own MCP tools (render-workspace.ts). */
const PLATFORM_PREFIX = "knoxville_platform__";

/** openclaw's built-in tool groups (its tools.deny `group:` names, per the
 *  pinned runtime's docs/gateway/config-tools.md). */
export const BUILTIN_TOOL_GROUPS: Readonly<Record<string, readonly string[]>> = {
  runtime: ["exec", "bash", "process", "code_execution"],
  fs: ["read", "write", "edit", "apply_patch"],
  sessions: [
    "sessions_list",
    "sessions_history",
    "sessions_send",
    "sessions_spawn",
    "sessions_yield",
    "subagents",
    "session_status",
  ],
  memory: ["memory_search", "memory_get"],
  web: ["web_search", "x_search", "web_fetch"],
  ui: ["browser", "canvas"],
  automation: ["heartbeat_respond", "cron", "gateway"],
  messaging: ["message"],
  nodes: ["nodes"],
  agents: ["agents_list", "update_plan"],
  media: ["image", "image_generate", "music_generate", "video_generate", "tts"],
};

/** At most this many entries are kept from a task's list. */
export const MAX_DISABLED_TOOLS = 500;

const ENTRY = /^[A-Za-z0-9_.:*-]{1,200}$/;

/**
 * A task's `disabled_tools`, cleaned: strings of tool-id characters only,
 * deduped, capped. Anything else is dropped (never an error: a bad entry must
 * not stop the task). Null when nothing usable is left.
 */
export function parseDisabledTools(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const v of value) {
    if (typeof v !== "string") continue;
    const entry = v.trim();
    if (!ENTRY.test(entry) || seen.has(entry)) continue;
    seen.add(entry);
    out.push(entry);
    if (out.length >= MAX_DISABLED_TOOLS) break;
  }
  return out.length > 0 ? out : null;
}

/** Whether a tool id is one a routine run always keeps. */
export function isAlwaysKept(toolName: string): boolean {
  const bare = toolName.startsWith(PLATFORM_PREFIX) ? toolName.slice(PLATFORM_PREFIX.length) : toolName;
  return ALWAYS_KEPT_TOOLS.has(bare);
}

function globToRegExp(glob: string): RegExp {
  const body = glob
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${body}$`);
}

/** A task's turned-off tools, ready to match tool ids against. */
export interface TaskToolFilter {
  /** The entries as the task sent them. */
  readonly entries: readonly string[];
  /** Whether this tool id is turned off (never true for an always-kept tool). */
  disables(toolName: string): boolean;
}

/** Build the matcher for a task's entries; null when there are none. */
export function taskToolFilter(entries: readonly string[] | null | undefined): TaskToolFilter | null {
  if (!entries || entries.length === 0) return null;
  const exact = new Set<string>();
  const globs: RegExp[] = [];
  for (const entry of entries) {
    if (entry.startsWith("group:")) {
      for (const name of BUILTIN_TOOL_GROUPS[entry.slice("group:".length)] ?? []) exact.add(name);
    } else if (entry.includes("*")) {
      globs.push(globToRegExp(entry));
    } else {
      exact.add(entry);
    }
  }
  return {
    entries,
    disables(toolName: string): boolean {
      if (!toolName || isAlwaysKept(toolName)) return false;
      return exact.has(toolName) || globs.some((g) => g.test(toolName));
    },
  };
}

/** The name of one entry of a chat request's `tools` (OpenAI function shape,
 *  or a bare `{ name }`). */
function toolEntryName(tool: unknown): string | null {
  if (!tool || typeof tool !== "object") return null;
  const t = tool as Record<string, unknown>;
  const fn = t.function;
  if (fn && typeof fn === "object" && typeof (fn as Record<string, unknown>).name === "string") {
    return (fn as Record<string, unknown>).name as string;
  }
  return typeof t.name === "string" ? t.name : null;
}

/** What dropping a task's turned-off tools did to one request. */
export interface ToolsStripped {
  /** Tool definitions the request carried. */
  before: number;
  /** Definitions dropped. */
  removed: number;
  /** JSON characters of the dropped definitions (what no longer goes out). */
  removedChars: number;
}

/**
 * Drop the definitions of a task's turned-off tools from a chat request.
 * Mutates `obj`; null when there was nothing to do. A `tool_choice` that names
 * a dropped tool is removed with it; a request left with no tools loses
 * `tools`, `tool_choice` and `parallel_tool_calls`.
 */
export function stripDisabledTools(
  obj: Record<string, unknown>,
  filter: TaskToolFilter | null | undefined,
): ToolsStripped | null {
  if (!filter || !Array.isArray(obj.tools)) return null;
  const tools = obj.tools as unknown[];
  const kept: unknown[] = [];
  const dropped = new Set<string>();
  let removedChars = 0;
  for (const tool of tools) {
    const name = toolEntryName(tool);
    if (name && filter.disables(name)) {
      dropped.add(name);
      removedChars += JSON.stringify(tool)?.length ?? 0;
    } else {
      kept.push(tool);
    }
  }
  if (dropped.size === 0) return null;
  const choice = obj.tool_choice;
  if (choice && typeof choice === "object") {
    const chosen = toolEntryName(choice);
    if (chosen && dropped.has(chosen)) delete obj.tool_choice;
  }
  if (kept.length > 0) {
    obj.tools = kept;
  } else {
    delete obj.tools;
    delete obj.tool_choice;
    delete obj.parallel_tool_calls;
  }
  return { before: tools.length, removed: tools.length - kept.length, removedChars };
}

/** The process-wide registry of running tasks' filters: the task runner and
 *  the internal bind route write it; the cost proxy and the tool-policy route
 *  read it. */
export const taskToolFilters = new TaskSessionRegistry<TaskToolFilter>();
