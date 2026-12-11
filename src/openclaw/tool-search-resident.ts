import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { AgentEnv } from "../env.js";

/**
 * Tools that stay in the prompt when deferred tool discovery is on.
 *
 * openclaw's Tool Search (OPENCLAW_TOOL_SEARCH=tools) moves EVERY tool behind
 * `tool_search` / `tool_describe` / `tool_call`, so even an agent's everyday
 * tools cost two extra model round trips each time. With a resident list, the
 * listed tools stay loaded as ordinary tools and only the rest are deferred:
 * the rarely used ones are still there, one search away.
 *
 * OPENCLAW_TOOL_SEARCH_RESIDENT names them, space- or comma-separated: exact
 * tool names (`exec`, `odoo__queue_dashboard`) or a prefix ending in `*`
 * (`knoxville_platform__*`). The shim writes the list to RESIDENT_FILE in the
 * state dir at boot (the gateway's environment carries no OPENCLAW_* settings
 * but the state dir), and docker/patch-tool-search-resident.mjs makes the
 * gateway's openclaw keep those tools out of the search catalog. No file, or
 * Tool Search off: openclaw's own behaviour.
 */

export const RESIDENT_FILE = "knox-tool-search-resident.json";

/** At most this many patterns: a list is a hand-picked or usage-picked few dozen. */
const MAX_PATTERNS = 500;
const PATTERN = /^[A-Za-z0-9_.:-]+\*?$/;

/** The patterns in OPENCLAW_TOOL_SEARCH_RESIDENT, de-duplicated, in order. */
export function parseResidentList(raw: string | undefined): string[] {
  if (!raw) return [];
  const out: string[] = [];
  for (const part of raw.split(/[\s,]+/)) {
    const p = part.trim();
    if (!p || !PATTERN.test(p) || p === "*" || out.includes(p)) continue;
    out.push(p);
    if (out.length >= MAX_PATTERNS) break;
  }
  return out;
}

/** Whether a tool name matches a pattern list (exact, or `prefix*`). The
 *  patch in docker/ applies the same rule inside openclaw. */
export function isResident(patterns: readonly string[], name: string): boolean {
  return patterns.some((p) => (p.endsWith("*") ? name.startsWith(p.slice(0, -1)) : name === p));
}

/** The file's content, or null when there is nothing to keep resident. */
export function residentFileContent(
  env: Pick<AgentEnv, "OPENCLAW_TOOL_SEARCH" | "OPENCLAW_TOOL_SEARCH_RESIDENT">,
): { patterns: string[] } | null {
  if (env.OPENCLAW_TOOL_SEARCH !== "tools" && env.OPENCLAW_TOOL_SEARCH !== "code") return null;
  const patterns = parseResidentList(env.OPENCLAW_TOOL_SEARCH_RESIDENT);
  return patterns.length > 0 ? { patterns } : null;
}

/** Write the resident list for the gateway, or remove a stale one. */
export async function writeResidentFile(
  env: Pick<AgentEnv, "OPENCLAW_STATE_DIR" | "OPENCLAW_TOOL_SEARCH" | "OPENCLAW_TOOL_SEARCH_RESIDENT">,
): Promise<void> {
  const path = join(env.OPENCLAW_STATE_DIR, RESIDENT_FILE);
  const content = residentFileContent(env);
  if (content) await writeFile(path, JSON.stringify(content), "utf8");
  else await rm(path, { force: true });
}
