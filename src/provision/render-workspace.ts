import { statSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { log } from "../log.js";
import { writeResidentFile } from "../openclaw/tool-search-resident.js";
import type { AgentEnv } from "../env.js";
import { hasCharter } from "../prompt/assemble.js";
import { costProxyBaseUrl, costTrackingEnabled } from "../shim/cost-proxy.js";
import { PLATFORM_MCP_FORWARD_PATH, platformMcpForwarded } from "../shim/platform-mcp-forward.js";
import { readLockSkillEntries, type SkillEntries } from "../skills/lock.js";
import { AgentStorage } from "./supabase-storage.js";
import { logVoiceCall, resolveVoiceCall, VOICE_CALL_PLUGIN_ID } from "./voice-call.js";
import { gatewayAuthToken, platformForwardToken } from "../openclaw/gateway-auth.js";

/** Id + on-disk directory of the delegated-credentials OpenClaw plugin shipped in
 *  this repo (see `openclaw-plugins/`). Resolved relative to this module so it
 *  works from both `src/` (unit tests) and `dist/` (runtime) — in each layout
 *  `provision/` is one dir below the repo root that holds `openclaw-plugins/`. */
export const DELEGATED_CREDS_PLUGIN_ID = "knox-delegated-credentials";
const DELEGATED_CREDS_PLUGIN_DIR = fileURLToPath(
  new URL("../../openclaw-plugins/delegated-credentials", import.meta.url),
);

/** Id + on-disk directory of the report-outcome OpenClaw plugin (see
 *  `openclaw-plugins/report-outcome`). It stamps the conversation id onto the
 *  agent's `report_outcome` MCP call so the model never has to know or type it.
 *  Resolved relative to this module the same way as the plugin above. */
export const REPORT_OUTCOME_PLUGIN_ID = "knox-report-outcome";
const REPORT_OUTCOME_PLUGIN_DIR = fileURLToPath(
  new URL("../../openclaw-plugins/report-outcome", import.meta.url),
);

/** Id + on-disk directory of the task-progress OpenClaw plugin (see
 *  `openclaw-plugins/task-progress`). It stamps the task id onto the agent's
 *  `report_task_progress` MCP call during a long-running task, so a task that
 *  runs for an hour can narrate itself on the caller's task card without the
 *  model ever knowing the id. Resolved the same way as the plugins above. */
export const TASK_PROGRESS_PLUGIN_ID = "knox-task-progress";
const TASK_PROGRESS_PLUGIN_DIR = fileURLToPath(
  new URL("../../openclaw-plugins/task-progress", import.meta.url),
);

/** Usage telemetry: forwards each model call's token usage — including the
 *  prompt-cache read/write split — to the shim over loopback.
 *
 *  openclaw's OpenAI-compat endpoint reports `prompt_tokens = input + cacheRead`
 *  and drops the split, so the SSE `usage` frame the shim already reads cannot
 *  tell a cache hit from a miss. The `llm_output` hook still has the breakdown,
 *  so this plugin captures it there. Resolved the same way as the plugins
 *  above. */
export const USAGE_TELEMETRY_PLUGIN_ID = "knox-usage-telemetry";
const USAGE_TELEMETRY_PLUGIN_DIR = fileURLToPath(
  new URL("../../openclaw-plugins/usage-telemetry", import.meta.url),
);

/** Brave Search for `web_search`. openclaw 2026.5.20 does not bundle the Brave
 *  provider (only DuckDuckGo, Exa, Firecrawl, Perplexity, SearXNG, Tavily, ...):
 *  it is the official `@openclaw/brave-plugin` package, a pinned dependency in
 *  package.json, so it sits in /app/node_modules like `@openclaw/voice-call`.
 *  Without it an agent's BRAVE_API_KEY is never looked at and every search
 *  falls back to keyless DuckDuckGo. */
export const BRAVE_PLUGIN_ID = "brave";

/** Where the Brave plugin package lives, or null when it isn't installed (then
 *  the agent simply keeps openclaw's bundled providers). */
export function resolveBravePluginDir(): string | null {
  try {
    const require = createRequire(import.meta.url);
    return dirname(require.resolve("@openclaw/brave-plugin/package.json"));
  } catch {
    return null;
  }
}

/** Tool telemetry: forwards every tool call the agent makes — name + REDACTED
 *  args, then outcome — to the shim over loopback, which records it to
 *  `agent_tool_calls`.
 *
 *  openclaw runs the tool loop internally and its OpenAI-compat stream carries
 *  no tool calls, so the `before_tool_call` / `after_tool_call` hooks are the
 *  only place the shim can observe them. Like usage-telemetry this rides EVERY
 *  vessel (any agent makes tool calls), gated by AGENT_TOOL_CALL_TRACKING.
 *  Resolved the same way as the plugins above. */
export const TOOL_TELEMETRY_PLUGIN_ID = "knox-tool-telemetry";
const TOOL_TELEMETRY_PLUGIN_DIR = fileURLToPath(
  new URL("../../openclaw-plugins/tool-telemetry", import.meta.url),
);

/** LLM complete: a loopback, one-shot completion on the agent's own model — no
 *  agent prompt, no tools, no session — for the shim's side tasks, such as
 *  naming a conversation (../shim/conversation-title.ts). Rides EVERY vessel; it
 *  does nothing until the shim calls it. Resolved the same way as the plugins
 *  above. */
export const LLM_COMPLETE_PLUGIN_ID = "knox-llm-complete";
const LLM_COMPLETE_PLUGIN_DIR = fileURLToPath(
  new URL("../../openclaw-plugins/llm-complete", import.meta.url),
);

/** Session policy: checks every tool call against the shim's per-session tool
 *  rules and approval gate, stamps platform tool calls with their session (for
 *  the console's session headers) and offers phone callers PIN verification
 *  (see `openclaw-plugins/session-policy`). Rides every vessel. */
export const SESSION_POLICY_PLUGIN_ID = "knox-session-policy";
const SESSION_POLICY_PLUGIN_DIR = fileURLToPath(
  new URL("../../openclaw-plugins/session-policy", import.meta.url),
);

/** Phone-call context: who is on the line, injected before each mid-call
 *  consult (see `openclaw-plugins/voice-context`). Wired only with a phone. */
export const VOICE_CONTEXT_PLUGIN_ID = "knox-voice-context";
const VOICE_CONTEXT_PLUGIN_DIR = fileURLToPath(
  new URL("../../openclaw-plugins/voice-context", import.meta.url),
);

/** The platform constitution shipped in the image (see `prompts/constitution.md`).
 *  Resolved relative to this module so it works from both `src/` (tests) and
 *  `dist/` (runtime): in each layout `provision/` is one dir below the repo root
 *  that holds `prompts/`. This is the guaranteed fallback so a brand-new or
 *  disaster-recovered agent is never soulless even if Storage is empty. */
const IMAGE_CONSTITUTION_PATH = fileURLToPath(
  new URL("../../prompts/constitution.md", import.meta.url),
);

/** Bucket-root Storage key for the (optional) platform constitution override.
 *  Org-agnostic — the same soul for every agent — so it lives outside the
 *  per-agent `orgs/{org}/agents/{uid}/` prefix. */
const CONSTITUTION_STORAGE_KEY = "platform/constitution.md";

/**
 * Load the platform constitution: the Storage override wins when present and
 * non-empty, else the image copy. Never returns empty — the image copy is
 * bundled, so this is the one prompt layer that is always available.
 */
export async function loadConstitution(env: AgentEnv): Promise<string> {
  const override = await new AgentStorage(env).downloadShared(
    CONSTITUTION_STORAGE_KEY,
  );
  if (override && override.trim()) return override;
  return await readFile(IMAGE_CONSTITUTION_PATH, "utf8");
}

/**
 * `bin/` of the dedicated Python venv the image builds (see Dockerfile:
 * `/opt/skills-venv`), where every installed skill's `install.uv` deps land
 * (see ../skills/deps.ts). It MUST be prepended to the exec tool's PATH: on
 * `host=gateway` openclaw rebuilds the exec PATH from the login shell — a
 * minimal `/usr/local/bin:/usr/bin:/bin` that does NOT carry the image's
 * `ENV PATH` — and rejects per-call `env.PATH` overrides, so without this a
 * skill's `python3 scripts/foo.py` resolves to the system interpreter and dies
 * with `ModuleNotFoundError: requests`. `tools.exec.pathPrepend` is the one
 * supported lever that survives that rebuild (it merges to the FRONT, ahead of
 * the login-shell PATH). See docs/tools/exec.md "PATH handling".
 */
const SKILLS_VENV_BIN = "/opt/skills-venv/bin";

/**
 * Per-file cap for a workspace bootstrap file before openclaw truncates it in
 * the injected context (`agents.defaults.bootstrapMaxChars`, openclaw default
 * 12000; openclaw truncates each file to this and warns at 85%).
 *
 * The old value here was 24000, with a comment claiming "SOUL.md runs ~12.5k".
 * That estimate is stale: `prompts/constitution.md` — the FIRST section of every
 * SOUL.md — is ~39k chars on its own. Add the charter or identity (measured
 * 5–17k across live roles), the capability fragments, a legacy playbook, and the
 * `# LEARNING & MEMORY` footer and a real SOUL.md lands at ~45–70k. At 24000
 * EVERY real agent was truncated — and because openclaw drops the tail, the
 * sections lost first are the playbook and the footer: precisely the "how your
 * rules and memory work" instructions the cap was meant to protect.
 *
 * 80000 clears the measured worst case (constitution ~39k + a 17k charter +
 * ~12k of capabilities/delegation/footer ≈ 68k) with headroom. It is a safety
 * ceiling, not a target — the injected size is the real content, so a loose
 * ceiling only means "never silently truncate real instructions".
 */
const BOOTSTRAP_MAX_CHARS = 80000;

/**
 * Combined cap across ALL bootstrap files (SOUL.md + AGENTS.md + TOOLS.md)
 * (`agents.defaults.bootstrapTotalMaxChars`, openclaw default 60000). With
 * SOUL.md now allowed up to 80k and AGENTS.md (the charter, up to ~17k) and
 * TOOLS.md at ~7k, the three together can exceed the 60000 default — which
 * would re-introduce tail truncation at the aggregate level even though each
 * file is individually under its own cap. Raise the total to fit all three with
 * headroom.
 */
const BOOTSTRAP_TOTAL_MAX_CHARS = 120000;

/**
 * Renders an openclaw workspace from env vars + Supabase Storage, then
 * writes openclaw.json so `openclaw gateway` can boot cold against it.
 *
 * Workspace layout (matches openclaw defaults):
 *   $OPENCLAW_STATE_DIR/
 *     openclaw.json
 *     workspace/
 *       AGENTS.md       ← with a charter, a short note pointing at SOUL.md's
 *                         # CHARTER (openclaw 2026.5 puts SOUL.md into every
 *                         session, sub-agents and cron runs included, so a
 *                         second copy would only double it in every prompt);
 *                         without one, memory/identity.md (the identity block)
 *       SOUL.md         ← assembled prompt (constitution + charter or identity
 *                         layers + capability fragments; ../prompt/assemble.ts)
 *       TOOLS.md        ← a generic tools note; without a charter, from Storage
 *                         memory/boot.md (operational guidance, which the
 *                         charter replaces)
 *       skills/         ← reconciled by SkillSync (../skills/sync.ts), or by the
 *                         legacy bundle + boot-list install (../skills/install.ts)
 *
 * openclaw puts AGENTS.md, SOUL.md and TOOLS.md into the system prompt of every
 * session (sub-agents included) and seeds a template for any that is missing,
 * so all three are rewritten on every boot: none is left over from an earlier
 * layout.
 *
 * NOTE: playbook.md (and the agent-authored notes/ area) are NOT rendered here.
 * They are agent-owned: restored with volume-wins precedence and mirrored back
 * to Storage by MemoryCheckpoint (see ./agent-memory.ts). Rendering them from
 * Storage unconditionally here would clobber the agent's live edits every boot.
 */

export interface PromptBlobs {
  /** Raw `memory/charter.md` from storage, or null if absent: the one document
   *  the agent's people write for it. Any text in it puts the agent on the
   *  charter layout (see charterOf), and the legacy blobs below go unused. */
  charter: string | null;
  /** Raw `memory/system_prompt.md` from storage, or null if absent. Legacy:
   *  the optional `# CHARTER` layer (extended domain prose) of an agent without
   *  a charter, NOT the base — the base soul is the constitution (see
   *  loadConstitution). */
  base: string | null;
  /** Raw `memory/identity.md` from storage, or null if absent. Legacy. */
  identity: string | null;
  /** Raw `memory/boot.md` from storage, or null if absent. Legacy. */
  boot: string | null;
  /** Raw `memory/playbook.seed.md` from storage, or null if absent. Legacy:
   *  console-authored operator notes, rendered read-only into SOUL as
   *  `# OPERATOR NOTES`. Distinct from the agent-owned `memory/playbook.md`. */
  playbookSeed: string | null;
}

/** The agent's charter when it has one (`memory/charter.md` with any text in
 *  it), else null: the agent then keeps the legacy layout. */
export function charterOf(blobs: Pick<PromptBlobs, "charter">): string | null {
  return hasCharter(blobs.charter) ? blobs.charter : null;
}

/** Fetch the console-authored prompt blobs from storage in one pass. Bootstrap
 *  uses these to build the assembled SOUL.md. (The agent-owned `playbook.md` and
 *  `notes/` are handled by MemoryCheckpoint, not loaded here.) */
export async function loadPromptBlobs(env: AgentEnv): Promise<PromptBlobs> {
  const storage = new AgentStorage(env);
  const [charter, base, identity, boot, playbookSeed] = await Promise.all([
    storage.downloadText("memory/charter.md"),
    storage.downloadText("memory/system_prompt.md"),
    storage.downloadText("memory/identity.md"),
    storage.downloadText("memory/boot.md"),
    storage.downloadText("memory/playbook.seed.md"),
  ]);
  return { charter, base, identity, boot, playbookSeed };
}

export interface RenderWorkspaceInput {
  env: AgentEnv;
  /** Final SOUL.md contents — already assembled with capability prompts. */
  assembledSoul: string;
  blobs: PromptBlobs;
  /** Models a routine can pin beyond LLM_MODEL, overlaid with the
   *  prompt-cache-key compat flag so their cost is tracked (see
   *  pinnable-models.ts). Defaults to none. */
  extraModelIds?: readonly string[];
  /** Output-token caps for overlaid OpenRouter models whose listed max output
   *  would crowd the prompt out of the context window, by model id (see
   *  openrouter-output-caps.ts). Defaults to none. */
  outputCaps?: Readonly<Record<string, number>>;
}

export async function renderWorkspace(input: RenderWorkspaceInput): Promise<void> {
  const { env, assembledSoul, blobs } = input;
  const stateDir = env.OPENCLAW_STATE_DIR;
  const ws = join(stateDir, "workspace");
  await mkdir(join(ws, "skills"), { recursive: true });

  await writeFile(join(ws, "SOUL.md"), assembledSoul, "utf8");
  // With a charter, AGENTS.md is a pointer to it and TOOLS.md is the generic
  // note: the charter replaces identity.md and boot.md, so neither is
  // rendered, and it rides once, in SOUL.md (which openclaw gives every
  // session, sub-agents and cron runs included).
  const charter = charterOf(blobs);
  await writeFile(
    join(ws, "AGENTS.md"),
    charter ? charterPointer(env) : (blobs.identity ?? defaultAgents(env)),
    "utf8",
  );
  await writeFile(
    join(ws, "TOOLS.md"),
    charter ? defaultTools() : (blobs.boot ?? defaultTools()),
    "utf8",
  );
  // playbook.md is intentionally NOT written here — see the header note. It is
  // restored (volume-wins) and mirrored by MemoryCheckpoint (./agent-memory.ts).

  // openclaw.json is also written earlier in bootstrap (before any skill
  // install) so the `openclaw skills install` CLI validates against a current,
  // valid config. Re-writing it here keeps renderWorkspace self-contained and
  // idempotent — same env + extraModelIds + outputCaps in, same file out.
  // bootstrap passes the SAME values to both writes so the bytes stay identical.
  await writeOpenclawConfig(env, input.extraModelIds ?? [], input.outputCaps ?? {});

  log.info("workspace rendered", {
    stateDir,
    workspace: ws,
    has_charter: charter != null,
    has_base_prompt: blobs.base != null,
    has_identity: blobs.identity != null,
    has_boot: blobs.boot != null,
    mcp_platform_attached: Boolean(env.PLATFORM_MCP_URL),
  });
}

/** Public so bootstrap can use it as the identity layer when storage has
 *  no `memory/identity.md`. The base soul is the constitution now, so this only
 *  needs to supply a usable generic identity — never the old "unconfigured" stub. */
export function defaultIdentity(env: AgentEnv): string {
  return defaultAgents(env);
}

/**
 * Parse the OPENCLAW_MCP_SERVERS env blob into openclaw `mcp.servers` entries.
 *
 * The blob is a JSON object keyed by server name, each value an openclaw MCP
 * server config (`{ url, transport, headers?, … }`). String values may embed
 * `${VAR}` references, expanded from `envSource` (default `process.env`) so a
 * secret can be kept in its own credential-bound env var instead of inlined.
 *
 * Never throws: a malformed blob yields `{ servers: {}, error }` so the caller
 * can log and boot without the extra servers rather than crash. Non-object
 * entries are skipped. Exported for unit tests.
 */
export function parseExtraMcpServers(
  raw: string | undefined,
  envSource: Record<string, string | undefined> = process.env,
): { servers: Record<string, unknown>; error?: string } {
  if (!raw || !raw.trim()) return { servers: {} };

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    return {
      servers: {},
      error: `OPENCLAW_MCP_SERVERS is not valid JSON: ${(e as Error).message}`,
    };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return {
      servers: {},
      error: "OPENCLAW_MCP_SERVERS must be a JSON object of { name: serverConfig }",
    };
  }

  const expand = (value: unknown): unknown => {
    if (typeof value === "string") {
      return value.replace(
        /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g,
        (_m, name: string) => envSource[name] ?? "",
      );
    }
    if (Array.isArray(value)) return value.map(expand);
    if (value && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, expand(v)]),
      );
    }
    return value;
  };

  const servers: Record<string, unknown> = {};
  for (const [name, cfg] of Object.entries(parsed as Record<string, unknown>)) {
    // Skip junk (null, arrays, scalars) — a server config must be an object.
    if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) continue;
    servers[name] = expand(cfg);
  }
  return { servers };
}

/**
 * Write just `openclaw.json` (not SOUL/AGENTS/TOOLS) into the state dir.
 *
 * Called at TWO points in a boot: early in bootstrap — before any openclaw CLI
 * call (`openclaw skills install` / `skills check` load + validate the config
 * and refuse to run against an invalid one) — and again from renderWorkspace at
 * the end. The early write matters because the on-disk openclaw.json may be a
 * stale, invalid config left by a previous failed boot (e.g. a since-fixed bad
 * provider block); without a fresh valid file first, every skill install fails
 * and the agent boots without its skills.
 *
 * `skills.entries` comes from the SkillSync lock as it stands at the time of
 * the write, so the FINAL boot write (after the boot reconcile) carries exactly
 * the revs a live refresh would have written — the gateway starts with them and
 * no later write has to touch them. buildOpenclawConfig itself stays a pure
 * function of (env, extraModelIds, entries, outputCaps).
 */
export async function writeOpenclawConfig(
  env: AgentEnv,
  extraModelIds: readonly string[] = [],
  outputCaps: Readonly<Record<string, number>> = {},
): Promise<void> {
  const stateDir = env.OPENCLAW_STATE_DIR;
  const ws = join(stateDir, "workspace");
  await mkdir(ws, { recursive: true });
  const skillEntries = await readLockSkillEntries(stateDir);
  const config = buildOpenclawConfig(env, ws, extraModelIds, skillEntries, outputCaps);
  const path = join(stateDir, "openclaw.json");
  try {
    await writeFile(path, JSON.stringify(config, null, 2), "utf8");
  } catch (err) {
    throw explainUnwritableConfig(path, err);
  }
  // Tools kept loaded when Tool Search is on (or a stale list removed).
  await writeResidentFile(env);
}

/** Turn an EACCES/EPERM on openclaw.json into an actionable error. The usual
 *  cause is an `openclaw` command run as root on the live container, which
 *  rewrites the file root-owned; entrypoint.sh repairs that on the next boot,
 *  so this only fires if that repair could not run. Exported for unit tests. */
export function explainUnwritableConfig(path: string, err: unknown): unknown {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (code !== "EACCES" && code !== "EPERM") return err;
  let owner = "unknown";
  try {
    const st = statSync(path);
    owner = `${st.uid}:${st.gid} mode ${(st.mode & 0o777).toString(8)}`;
  } catch {
    // keep "unknown"
  }
  const uid = typeof process.getuid === "function" ? process.getuid() : "?";
  return new Error(
    `${path} is not writable by uid ${uid} (file is ${owner}). It was most likely ` +
      `rewritten by an openclaw command run as root on the container. Fix: ` +
      `chown -R agent:agent ${dirname(path)} (as root), or redeploy so the ` +
      `entrypoint repairs ownership. Run openclaw by hand as the agent: ` +
      `\`runuser -u agent -- openclaw ...\`. Cause: ${String(err)}`,
  );
}

/** OpenClaw ignores `skills.allowBundled: []` (treated as unset → every bundled
 *  skill stays), so "no bundled skills" needs a non-empty list that matches
 *  nothing. */
export const NO_BUNDLED_SKILLS_SENTINEL = "__none__";

/**
 * Resolve OPENCLAW_BUNDLED_SKILLS into `skills.allowBundled`, or undefined to
 * emit no key at all.
 *
 * Without an allowlist the gateway advertises every eligible OpenClaw bundled
 * skill (notion, weather, taskflow, canvas, … — 14–19 of them, ~4–6k chars) in
 * EVERY model call's system prompt, though nobody installed them. Default
 * (unset, empty or `none`): no bundled skills — emitted as a non-empty
 * sentinel, since openclaw treats `[]` as "all". An agent's skills come from
 * the platform library; the bundled `skill-creator` would teach it to write
 * skill folders itself, which SkillSync quarantines. Comma/space-separated
 * names allow exactly those; `all` restores OpenClaw's default (no allowlist).
 * Only applied at gateway start — a change needs a redeploy. Exported for unit
 * tests.
 */
export function resolveAllowBundled(raw: string | undefined): string[] | undefined {
  const list = parseToolList(raw);
  const lower = list.map((s) => s.toLowerCase());
  if (lower.length === 1 && lower[0] === "all") return undefined;
  if (list.length === 0 || lower.includes("none")) return [NO_BUNDLED_SKILLS_SENTINEL];
  return list;
}

/**
 * Parse a comma/space/newline-separated list of tool ids, groups, or globs into
 * a de-duplicated, ORDER-PRESERVING array for openclaw's `tools.{deny,allow,
 * alsoAllow}`. An empty / missing value yields `[]` (the caller emits no key at
 * all in that case). Order-preserving matters for prompt-prefix stability — the
 * same env in must produce byte-identical config out. Exported for unit tests.
 */
export function parseToolList(raw: string | undefined): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const tok of raw.split(/[\s,]+/)) {
    const t = tok.trim();
    if (t && !seen.has(t)) {
      seen.add(t);
      out.push(t);
    }
  }
  return out;
}

/** @deprecated Back-compat alias for {@link parseToolList}. */
export const parseToolsDeny = parseToolList;

/**
 * openclaw's tool-loop detection, limited to calls that are not polling.
 *
 * openclaw counts, in the last `historySize` calls, calls of one tool with
 * identical arguments AND identical results. Three detectors use that count:
 *
 *   - genericRepeat: any tool except the polling ones. At `criticalThreshold`
 *     the call is blocked and the model told it is stuck (the run goes on;
 *     other calls still work). This is the one we want: a chat turn ran
 *     `exec true` 142 times over 8 minutes.
 *   - knownPollNoProgress: `process` poll/log and `command_status`. OFF:
 *     long-running work polls a background process with the same arguments
 *     and gets the same "still running" answer for many minutes (tasks poll
 *     up to ~26 times), and that must never be blocked.
 *   - pingPong: two calls alternating. OFF: a poll alternating with a log
 *     check reads as ping-pong.
 *
 * `globalCircuitBreakerThreshold` is a hard stop that counts every tool,
 * polling included, so it is set above `historySize`, which no streak can
 * reach: effectively off. openclaw requires it above `criticalThreshold`.
 */
export const TOOL_LOOP_DETECTION = {
  enabled: true,
  historySize: 30,
  warningThreshold: 5,
  criticalThreshold: 8,
  globalCircuitBreakerThreshold: 31,
  detectors: {
    genericRepeat: true,
    knownPollNoProgress: false,
    pingPong: false,
  },
} as const;

/**
 * Resolve `OPENCLAW_TOOL_SEARCH` into an openclaw `tools.toolSearch` value, or
 * `undefined` when off (so no key is emitted and the config bytes are unchanged
 * for agents that have not opted in).
 *
 * "code" mode requires the node `--permission` flag, which the vessel image
 * does not set; openclaw would silently fall back to "tools" at runtime. We
 * emit exactly what was asked and let openclaw resolve, rather than second-
 * guessing the flag here.
 */
export function resolveToolSearchConfig(
  value: "off" | "tools" | "code" | undefined,
): { enabled: true; mode: "tools" | "code" } | undefined {
  // Only ever turn ON for an explicit mode. Anything else — "off", undefined
  // (env constructed without the zod default), or a stray value — stays off, so
  // the failure mode is "no deferral" rather than "silently on with a bad mode".
  if (value === "tools" || value === "code") return { enabled: true, mode: value };
  return undefined;
}

/** Recognized case-insensitive off-switches for OPENCLAW_HEARTBEAT_EVERY, all
 *  normalized to the disabling `every:"0"`. */
const HEARTBEAT_OFF_VALUES = new Set(["", "off", "0", "none", "disabled", "false", "no"]);

/**
 * Resolve `agents.defaults.heartbeat.every` from OPENCLAW_HEARTBEAT_EVERY.
 *
 * Returns "0" (disabled) unless the operator opts back in with an explicit
 * openclaw duration. openclaw's heartbeat runner treats a zero/blank interval as
 * "don't schedule" (resolveHeartbeatIntervalMs → null → the agent is skipped and
 * the gateway logs "heartbeat: disabled"), so "0" is the schema-valid off switch
 * — there is no `enabled` flag in openclaw's HeartbeatSchema. Any other value is
 * passed through verbatim as the cadence; if it isn't a parseable duration
 * openclaw resolves it to null and the heartbeat stays safely disabled rather
 * than the container failing to boot. Exported for unit tests.
 */
export function resolveHeartbeatEvery(env: AgentEnv): string {
  const raw = (env.OPENCLAW_HEARTBEAT_EVERY ?? "").trim();
  return HEARTBEAT_OFF_VALUES.has(raw.toLowerCase()) ? "0" : raw;
}

/**
 * Native openclaw tools no Knoxville agent gets, regardless of per-agent policy.
 *
 * `cron` schedules agent turns inside this container: invisible to the console,
 * never metered (usage telemetry only sees turns the shim started), unable to
 * notify anyone (an isolated cron session's "announce" reaches no Knoxville
 * conversation), and lost whenever the container's state is. Every schedule
 * belongs on the platform instead — create_reminder (a person can see, stop and
 * be notified from it) or a routine. The scheduler itself is switched off too
 * (`cron.enabled: false` below), so jobs stored before this never fire again.
 */
export const PLATFORM_DENIED_TOOLS: readonly string[] = ["cron"];

/** Exported for unit tests — builds the openclaw.json object from env + the
 *  rendered workspace path. `skillEntries` is the SkillSync lock's
 *  `skills.entries` block (see ../skills/lock.ts `lockSkillEntries`).
 *  `outputCaps` maps an OpenRouter model id to the max output it is lowered to
 *  (see ./openrouter-output-caps.ts). */
export function buildOpenclawConfig(
  env: AgentEnv,
  workspace: string,
  extraModelIds: readonly string[] = [],
  skillEntries: SkillEntries = {},
  outputCaps: Readonly<Record<string, number>> = {},
): Record<string, unknown> {
  const mcpServers: Record<string, unknown> = {};
  // The console MCP goes through the shim's loopback forwarder when it can
  // (../shim/platform-mcp-forward.ts), which adds the console's per-session
  // headers and the platform token; openclaw.json only holds a derived
  // forward token (the git credential helper reads the same entry).
  const forwardPlatformMcp = platformMcpForwarded(env);
  if (env.PLATFORM_MCP_URL) {
    mcpServers.knoxville_platform = forwardPlatformMcp
      ? {
          url: `http://127.0.0.1:${env.AGENT_HTTP_PORT}${PLATFORM_MCP_FORWARD_PATH}`,
          transport: "streamable-http",
          // Derived and accepted by the forward route only; it names no session
          // (../openclaw/gateway-auth.ts platformForwardToken).
          headers: { Authorization: `Bearer ${platformForwardToken(env)}` },
        }
      : {
          url: env.PLATFORM_MCP_URL,
          transport: "streamable-http",
          headers: env.PLATFORM_API_TOKEN
            ? { Authorization: `Bearer ${env.PLATFORM_API_TOKEN}` }
            : {},
        };
  }

  // Operator-configured MCP servers (any number, any agent) delivered from the
  // console as the OPENCLAW_MCP_SERVERS JSON blob, merged in so the openclaw
  // runtime exposes their tools natively. The reserved knoxville_platform entry
  // above cannot be overridden.
  const extraMcp = parseExtraMcpServers(env.OPENCLAW_MCP_SERVERS);
  if (extraMcp.error) {
    log.warn("ignoring OPENCLAW_MCP_SERVERS", { reason: extraMcp.error });
  }
  for (const [name, cfg] of Object.entries(extraMcp.servers)) {
    if (name === "knoxville_platform") {
      log.warn("OPENCLAW_MCP_SERVERS cannot override reserved server", { name });
      continue;
    }
    mcpServers[name] = cfg;
  }

  // Phone calls (OPENCLAW_VOICE_CALL → the @openclaw/voice-call plugin). Resolved
  // up front because, unless outbound calling is switched on, it adds the
  // plugin's `voice_call` tool to the deny list below. Null = no phone (unset,
  // disabled, or misconfigured — the reason is logged, boot continues).
  const voice = resolveVoiceCall(env.OPENCLAW_VOICE_CALL, {
    publicUrl: env.VOICE_PUBLIC_URL,
    // Mid-call handoffs run on the agent's own model (and, for OpenRouter,
    // through the cost proxy), not OpenClaw's built-in default.
    responseModel: `${env.LLM_PROVIDER}/${env.LLM_MODEL}`,
    stepUpEnforced: (env.AGENT_SESSION_TOOL_POLICY ?? "enforce") === "enforce",
  });
  logVoiceCall(voice);

  // Optional per-agent tool policy lists (see env.ts / the tools block below).
  // PLATFORM_DENIED_TOOLS always lead the deny list, whatever the operator set.
  const toolsDeny = [
    ...new Set([
      ...PLATFORM_DENIED_TOOLS,
      ...parseToolList(env.OPENCLAW_TOOLS_DENY),
      ...(voice.render?.toolsDeny ?? []),
    ]),
  ];
  const toolsAllow = parseToolList(env.OPENCLAW_TOOLS_ALLOW);
  // openclaw rejects a scope that sets BOTH allow and alsoAllow. loadEnv already
  // fails fast on that combination; this is defense in depth so a config built
  // from a hand-made env (tests, callers that bypass loadEnv) can never emit the
  // invalid pair — `allow` wins, `alsoAllow` is dropped.
  const toolsAlsoAllow =
    toolsAllow.length > 0 ? [] : parseToolList(env.OPENCLAW_TOOLS_ALSO_ALLOW);
  // Root-level tools.toolSearch (deferred discovery); undefined => not emitted.
  const toolSearch = resolveToolSearchConfig(env.OPENCLAW_TOOL_SEARCH);
  // Bundled-skill allowlist (default: none); undefined => not emitted
  // (OPENCLAW_BUNDLED_SKILLS=all).
  const allowBundled = resolveAllowBundled(env.OPENCLAW_BUNDLED_SKILLS);
  // Lock-derived per-skill revs, keys sorted (byte-stable for the same lock).
  const entryKeys = Object.keys(skillEntries).sort();

  // openclaw.json shape derived from `openclaw config schema` for the
  // pinned CLI version. openclaw 2026.5.x rejects unknown top-level keys
  // with "<root>: Invalid input", so anything we emit here must match the
  // schema exactly — comments on each block call out the key path.
  const config: Record<string, unknown> = {
    agents: {
      defaults: {
        workspace,
        // Stop openclaw truncating the system prompt. The constitution alone is
        // ~20.8k and a real SOUL.md ~37–50k, so both the per-file default (12000)
        // and the combined default (60000) would drop the tail — see the
        // BOOTSTRAP_*_MAX_CHARS constants for the measurements.
        bootstrapMaxChars: BOOTSTRAP_MAX_CHARS,
        bootstrapTotalMaxChars: BOOTSTRAP_TOTAL_MAX_CHARS,
        model: {
          primary: `${env.LLM_PROVIDER}/${env.LLM_MODEL}`,
        },
        // Per-agent stream params (agents.defaults.params). Only emitted when
        // LLM_CACHE_RETENTION is set, so the config bytes are unchanged for
        // every agent that has not opted in.
        //
        // openclaw reads `cacheRetention` when it builds the provider payload
        // and turns it into an `{ type: "ephemeral", ttl }` cache breakpoint —
        // but ONLY on its `anthropic-messages` transport. On the
        // `openai-completions` path this vessel uses for OpenRouter and OpenAI,
        // no breakpoint is emitted regardless of this value; those providers
        // either cache implicitly (OpenAI) or need provider-side support that
        // the pinned openclaw does not send (OpenRouter). Setting it there is
        // harmless but does nothing — the lever on that path is the stable
        // prompt prefix, not this flag.
        ...(env.LLM_CACHE_RETENTION
          ? { params: { cacheRetention: env.LLM_CACHE_RETENTION } }
          : {}),
        // Autonomous heartbeat. openclaw enables a periodic heartbeat turn on
        // the default (`main`) agent by default at 30m — a full model inference
        // (system prompt + every tool schema, for a ~300-char "nothing to do"
        // ack delivered nowhere) that fires 24/7 even while the agent is idle.
        // That is the overnight/weekend cost leak: a reactive vessel bills one
        // full input every 30 minutes for no user-visible work. We emit every:"0"
        // by default so openclaw's runner skips scheduling ("heartbeat:
        // disabled"); OPENCLAW_HEARTBEAT_EVERY re-enables it per-agent for the
        // rare genuinely-autonomous agent. Schema-valid for the pinned CLI
        // (agents.defaults.heartbeat.every).
        heartbeat: { every: resolveHeartbeatEvery(env) },
        // GPT-5 / Codex models otherwise stall on "plan-only" turns and
        // rationalize NOT acting (e.g. falsely claiming they have no shell
        // access) instead of calling `exec`. The strict-agentic contract
        // makes openclaw reject plan-only completions, re-steer with an
        // act-now nudge, and surface an explicit blocked state instead.
        // openclaw scopes this to openai/openai-codex GPT-5-family runs and
        // collapses it to "default" for every other provider/model, so it's
        // a safe no-op for the Anthropic agents and only kicks in for the
        // Codex-OAuth vessels where this regression shows up. Schema-valid
        // for the pinned CLI (agents.defaults.embeddedPi.executionContract).
        embeddedPi: { executionContract: "strict-agentic" },
      },
    },
    gateway: {
      port: env.OPENCLAW_GATEWAY_PORT,
      // openclaw refuses to start without gateway.mode=local (unless
      // --allow-unconfigured is passed). bind=loopback keeps the gateway
      // reachable only from the shim in the same container.
      mode: "local",
      bind: "loopback",
      // Derived from, never equal to, the console's OPENCLAW_GATEWAY_TOKEN:
      // this file is readable by every process of the agent uid. See
      // ../openclaw/gateway-auth.ts.
      auth: { mode: "token", token: gatewayAuthToken(env) },
      // Apply every runtime edit of this file in-process, never by restarting.
      // SkillSync (and the deprecated /skills/install) change skills by bumping
      // `skills.entries.<key>.config.rev` here; openclaw hot-reloads any
      // `skills.*` change and rebuilds every session's skills list on its next
      // turn. "hot" guarantees no config edit can make the gateway restart
      // itself (the shim treats a gateway exit as fatal). Verified on 2026.5.20.
      reload: { mode: "hot" },
      // The shim proxies user turns via the OpenAI-compatible chat
      // completions endpoint (mirrors what the original Python agent-core
      // does). Disabled by default in openclaw 2026.5.x, so opt in here.
      http: {
        endpoints: {
          chatCompletions: { enabled: true },
        },
      },
    },
    mcp: {
      servers: mcpServers,
    },
    // Prepend the skills venv. openclaw rebuilds the exec PATH from a minimal
    // login shell and ignores per-call env.PATH, so `tools.exec.pathPrepend` is
    // the only way to control what a skill's bare `python3 scripts/foo.py`
    // resolves to (the venv's, with `requests` etc.). Delegated credentials
    // reach exec through the knox-delegated-credentials before_tool_call
    // plugin, keyed by session; nothing on PATH fetches them.
    //
    // Optional per-agent tool policy (OPENCLAW_TOOLS_PROFILE / _DENY): default
    // unset → openclaw's own default (no restriction). Ops can set these on a
    // single-purpose provider/SME agent to strip footgun tools (e.g.
    // `group:sessions` — local sub-agent spawning, which a weak model reaches
    // for instead of running the skill, and which is NOT the Knoxville
    // cross-agent delegation path anyway). See env.ts.
    // openclaw's own scheduler: off. See PLATFORM_DENIED_TOOLS — schedules live
    // on the platform (reminders, routines), not in the container.
    cron: { enabled: false },
    tools: {
      exec: {
        pathPrepend: [SKILLS_VENV_BIN],
      },
      ...(env.OPENCLAW_TOOLS_PROFILE ? { profile: env.OPENCLAW_TOOLS_PROFILE } : {}),
      ...(toolsAllow.length > 0 ? { allow: toolsAllow } : {}),
      ...(toolsAlsoAllow.length > 0 ? { alsoAllow: toolsAlsoAllow } : {}),
      deny: toolsDeny,
      // Deferred tool discovery. Belongs on the SAME root `tools` block as the
      // allow/deny above (openclaw reads toolSearch off the top-level ToolsConfig).
      // Omitted when off so the config bytes are unchanged for agents that have
      // not opted in. See env.ts for the all-or-nothing caveat that keeps it off
      // by default.
      ...(toolSearch ? { toolSearch } : {}),
      // Tool-loop guard (env OPENCLAW_TOOL_LOOP_DETECTION, on by default).
      ...(env.OPENCLAW_TOOL_LOOP_DETECTION !== false ? { loopDetection: TOOL_LOOP_DETECTION } : {}),
    },
    // Skills. `allowBundled` trims OpenClaw's bundled skills (14–19 of them,
    // advertised in every model call's prompt by default) to the ones we want —
    // none unless OPENCLAW_BUNDLED_SKILLS says otherwise; read at gateway start
    // only. `entries` carries one `config.rev` per
    // platform-managed skill from the SkillSync lock: the same value the live
    // refresh writes (../skills/refresh.ts), so the gateway starts with the
    // current revs. `config` is a free-form bag in the schema; nothing else
    // (`enabled`, `env`, `apiKey`) is set here.
    skills: {
      ...(allowBundled ? { allowBundled } : {}),
      ...(entryKeys.length > 0
        ? {
            entries: Object.fromEntries(
              entryKeys.map((k) => [k, { config: { rev: skillEntries[k]!.config.rev } }]),
            ),
          }
        : {}),
    },
    // We don't bind any native channels — all conversation flows through
    // the shim's HTTP surface, which is what the knoxville console talks to.
    channels: {},
  };

  if (env.LLM_AUTH_MODE === "oauth") {
    // OpenAI-Codex (ChatGPT) OAuth. The secret token is NOT in this file —
    // it lives in OpenClaw's encrypted auth-profile store, minted on the
    // running container and restored at boot from Storage. Here we only
    // re-emit the non-secret wiring OpenClaw writes when you run its config
    // menus, so a from-scratch boot doesn't un-wire OAuth:
    //   - the openai + codex plugins enabled,
    //   - an `openai-codex:default` oauth profile,
    //   - auth.order routing the `openai` provider to that profile.
    // openclaw 2026.5.x routes openai/<model> through auth.order["openai"].
    applyCodexOAuthConfig(config);
  } else {
    // Provider API keys AND endpoint overrides live under
    // models.providers.<name> — there is no top-level `providers` key in the
    // schema. We emit this block whenever we have a key and/or a base URL:
    //   - hosted API model with a key → { apiKey }
    //   - external OpenAI-compatible endpoint (Groq / DeepSeek / OpenRouter /
    //     self-hosted Ollama box) → { apiKey, baseUrl } from LLM_API_KEY +
    //     LLM_BASE_URL
    //   - in-container Ollama → { apiKey: "ollama", baseUrl: loopback } with
    //     no LLM_API_KEY set (see buildProviderConfig)
    //   - OpenRouter → also a models[] overlay (cost-tracking compat flag and
    //     output caps; see buildProviderConfig)
    const providerConfig = buildProviderConfig(env, extraModelIds, outputCaps);
    if (providerConfig) {
      config.models = {
        providers: {
          // Key MUST match the provider segment of model.primary above so
          // openclaw routes <provider>/<model> to this block.
          [env.LLM_PROVIDER]: providerConfig,
        },
      };
    }
  }

  // Knox OpenClaw plugins that ride the platform MCP — the delegated-credentials
  // injector (the A2A credential consumer), the report-outcome injector (which
  // stamps the conversation id onto the agent's `report_outcome` call), and the
  // task-progress injector (which stamps the task id onto `report_task_progress`
  // during a long-running task). All are only wired when the platform MCP is
  // configured, since that is the only path by which a delegated turn can arrive
  // or either report can be sent. Merges into any `plugins` block a prior step
  // (e.g. Codex OAuth) already set rather than clobbering it.
  if (env.PLATFORM_MCP_URL) {
    const plugins = (config.plugins as Record<string, unknown> | undefined) ?? {};
    const load = (plugins.load as { paths?: unknown } | undefined) ?? {};
    const paths = Array.isArray(load.paths) ? (load.paths as string[]) : [];
    plugins.load = {
      ...load,
      paths: [
        ...paths,
        DELEGATED_CREDS_PLUGIN_DIR,
        REPORT_OUTCOME_PLUGIN_DIR,
        TASK_PROGRESS_PLUGIN_DIR,
      ],
    };
    const entries = (plugins.entries as Record<string, unknown> | undefined) ?? {};
    entries[DELEGATED_CREDS_PLUGIN_ID] = { enabled: true };
    entries[REPORT_OUTCOME_PLUGIN_ID] = { enabled: true };
    entries[TASK_PROGRESS_PLUGIN_ID] = { enabled: true };
    plugins.entries = entries;
    config.plugins = plugins;
  }

  // Usage telemetry rides EVERY vessel, unlike the three plugins above. Those
  // are all consumers of the platform MCP and are pointless without it; this one
  // only needs the loopback shim and the gateway token, both of which always
  // exist. An agent with no platform MCP still burns tokens, and its cache hit
  // rate is exactly as worth knowing.
  {
    const plugins = (config.plugins as Record<string, unknown> | undefined) ?? {};
    const load = (plugins.load as { paths?: unknown } | undefined) ?? {};
    const paths = Array.isArray(load.paths) ? (load.paths as string[]) : [];
    plugins.load = { ...load, paths: [...paths, USAGE_TELEMETRY_PLUGIN_DIR] };
    const entries = (plugins.entries as Record<string, unknown> | undefined) ?? {};
    // `llm_output` is a CONVERSATION hook in openclaw 2026.5.20, and a non-bundled
    // plugin that subscribes to one is blocked unless it opts in with
    // `hooks.allowConversationAccess=true` — openclaw logs the block at gateway
    // start and then silently never fires the hook. Without this the plugin loads
    // but reports nothing, so the shim's per-turn rollup stays empty: no cache
    // split, no model_calls, and (since cost correlation rides this same channel)
    // no actual cost. This plugin reads ONLY the usage counts off the event, never
    // conversation text, so granting the access is safe. The same grant covers
    // its `before_model_resolve` hook (also a conversation hook), which reads only
    // the session key + id from the hook context to bind a task's reasoning
    // effort (shim/reasoning-effort.ts), never the prompt it is handed.
    entries[USAGE_TELEMETRY_PLUGIN_ID] = {
      enabled: true,
      hooks: { allowConversationAccess: true },
    };
    plugins.entries = entries;
    config.plugins = plugins;
  }

  // Tool-call telemetry rides EVERY vessel too, gated by AGENT_TOOL_CALL_TRACKING
  // (default on). Any agent makes tool calls, and — unlike the token usage above —
  // they are otherwise completely invisible to the platform: openclaw runs the
  // tool loop internally and its chat-completions stream carries none of them.
  if (env.AGENT_TOOL_CALL_TRACKING) {
    const plugins = (config.plugins as Record<string, unknown> | undefined) ?? {};
    const load = (plugins.load as { paths?: unknown } | undefined) ?? {};
    const paths = Array.isArray(load.paths) ? (load.paths as string[]) : [];
    plugins.load = { ...load, paths: [...paths, TOOL_TELEMETRY_PLUGIN_DIR] };
    const entries = (plugins.entries as Record<string, unknown> | undefined) ?? {};
    // `before_tool_call` needs no special access (the three injector plugins use
    // it without any), but `after_tool_call` may be classed as a conversation
    // hook in some openclaw builds — grant the same opt-in usage-telemetry uses so
    // the outcome/duration enrichment can fire. Safe: this plugin reads only the
    // tool name + params (which it redacts), never conversation text.
    entries[TOOL_TELEMETRY_PLUGIN_ID] = {
      enabled: true,
      hooks: { allowConversationAccess: true },
    };
    plugins.entries = entries;
    config.plugins = plugins;
  }

  // The completion route rides EVERY vessel, ungated: it is inert until the shim
  // calls it, so AGENT_AUTO_TITLE switches off the caller rather than the route.
  // It registers no hooks, so it needs no conversation-access grant.
  {
    const plugins = (config.plugins as Record<string, unknown> | undefined) ?? {};
    const load = (plugins.load as { paths?: unknown } | undefined) ?? {};
    const paths = Array.isArray(load.paths) ? (load.paths as string[]) : [];
    plugins.load = { ...load, paths: [...paths, LLM_COMPLETE_PLUGIN_DIR] };
    const entries = (plugins.entries as Record<string, unknown> | undefined) ?? {};
    entries[LLM_COMPLETE_PLUGIN_ID] = { enabled: true };
    plugins.entries = entries;
    config.plugins = plugins;
  }

  // Session policy rides EVERY vessel: it gates tool calls by who is driving the
  // session (SEC-021/023), enforces "requires approval" on direct connector
  // tools (SEC-019) and stamps platform tool calls for the forwarder above.
  {
    const plugins = (config.plugins as Record<string, unknown> | undefined) ?? {};
    const load = (plugins.load as { paths?: unknown } | undefined) ?? {};
    const paths = Array.isArray(load.paths) ? (load.paths as string[]) : [];
    plugins.load = { ...load, paths: [...paths, SESSION_POLICY_PLUGIN_DIR] };
    const entries = (plugins.entries as Record<string, unknown> | undefined) ?? {};
    entries[SESSION_POLICY_PLUGIN_ID] = {
      enabled: true,
      // failOpen: with the rules switched off, an unreachable shim no longer
      // blocks every tool call (the kill switch).
      config: {
        stampSessions: forwardPlatformMcp,
        ...((env.AGENT_SESSION_TOOL_POLICY ?? "enforce") === "off" ? { failOpen: true } : {}),
      },
    };
    plugins.entries = entries;
    config.plugins = plugins;
  }

  // Brave Search rides EVERY vessel. It only registers a `web_search` provider:
  // with no BRAVE_API_KEY in the gateway's environment openclaw's auto-detection
  // skips it and falls back to keyless DuckDuckGo exactly as before; with one it
  // is picked first (autoDetectOrder 10, ahead of every bundled provider). The
  // key is a customer variable (Environment tab or a credential alias), which
  // ../openclaw/child-env.ts passes to the gateway unchanged. Never declare it
  // in env.ts: that would withhold it from the gateway.
  const braveDir = resolveBravePluginDir();
  if (braveDir) {
    const plugins = (config.plugins as Record<string, unknown> | undefined) ?? {};
    const load = (plugins.load as { paths?: unknown } | undefined) ?? {};
    const paths = Array.isArray(load.paths) ? (load.paths as string[]) : [];
    plugins.load = { ...load, paths: [...paths, braveDir] };
    const entries = (plugins.entries as Record<string, unknown> | undefined) ?? {};
    entries[BRAVE_PLUGIN_ID] = { enabled: true };
    plugins.entries = entries;
    config.plugins = plugins;
  }

  // Phone calls: the official voice-call plugin, baked into the image as an npm
  // dependency (see package.json + Dockerfile) and loaded from its package dir
  // like the knox plugins above. Its webhook server binds VOICE_CALL_PORT
  // (3334), which the agent's voice domain on Railway must target. Rendered
  // from env every boot, so the block survives redeploys and a hand edit of
  // openclaw.json can never be what keeps a phone working.
  if (voice.render) {
    const plugins = (config.plugins as Record<string, unknown> | undefined) ?? {};
    const load = (plugins.load as { paths?: unknown } | undefined) ?? {};
    const paths = Array.isArray(load.paths) ? (load.paths as string[]) : [];
    plugins.load = {
      ...load,
      paths: [...paths, voice.render.pluginDir, VOICE_CONTEXT_PLUGIN_DIR],
    };
    const entries = (plugins.entries as Record<string, unknown> | undefined) ?? {};
    entries[VOICE_CALL_PLUGIN_ID] = voice.render.entry;
    // Tells the agent who is on the line before each mid-call consult. Uses
    // before_prompt_build, which needs no conversation-access grant.
    entries[VOICE_CONTEXT_PLUGIN_ID] = { enabled: true };
    plugins.entries = entries;
    config.plugins = plugins;
  }

  return config;
}

/**
 * Loopback OpenAI-compatible endpoint of the in-container Ollama server (see
 * ../openclaw/ollama-process.ts). Ollama serves an OpenAI-compatible surface
 * at `/v1` on the same port as its native API. Only reachable when
 * LLM_PROVIDER=ollama, which is the only case that starts the server.
 */
export const LOCAL_OLLAMA_BASE_URL = "http://127.0.0.1:11434/v1";

/**
 * Resolve the `models.providers.<provider>` block from the model env vars, or
 * null when there's nothing to emit (a hosted model with no key, e.g. an
 * OAuth-only or default-credential provider). Encodes the base-URL + key
 * defaults so both the external-endpoint and in-container-Ollama paths work.
 *
 * NOTE: the provider endpoint override key is `baseUrl` (the schema sibling
 * of `apiKey` under a provider entry), verified against `openclaw config
 * schema` for the pinned CLI (2026.5.20). openclaw rejects the camelCase
 * `baseURL` with `models.providers.<provider>: Invalid input` and refuses to
 * start, so this casing matters — see README "Verification status".
 */
function buildProviderConfig(
  env: AgentEnv,
  extraModelIds: readonly string[] = [],
  outputCaps: Readonly<Record<string, number>> = {},
): Record<string, unknown> | null {
  const provider = env.LLM_PROVIDER.trim().toLowerCase();

  // Endpoint: when cost tracking is on, OpenRouter traffic is routed through the
  // in-shim cost proxy (which forwards to the real OpenRouter — LLM_BASE_URL or
  // the public API — and reads usage.cost off each response). Otherwise an
  // explicit override wins; else the ollama provider falls back to the
  // in-container server, and every other provider uses openclaw's built-in
  // hosted default (no baseUrl emitted). costTrackingEnabled already gates on
  // provider === "openrouter", so this branch never fires for another provider.
  const baseUrl = costTrackingEnabled(env)
    ? costProxyBaseUrl(env)
    : env.LLM_BASE_URL ?? (provider === "ollama" ? LOCAL_OLLAMA_BASE_URL : undefined);

  // Key: use LLM_API_KEY when present. Ollama's OpenAI-compatible endpoint
  // ignores the key, but OpenAI-compatible clients often reject an empty one,
  // so fall back to a harmless placeholder for ollama.
  const apiKey = env.LLM_API_KEY || (provider === "ollama" ? "ollama" : undefined);

  const cfg: Record<string, unknown> = {};
  if (apiKey) cfg.apiKey = apiKey;
  if (baseUrl) cfg.baseUrl = baseUrl;

  // When the cost proxy is intercepting OpenRouter, make openclaw stamp the
  // session UUID onto every outbound call as `prompt_cache_key` — the id the
  // proxy sums each turn's actual cost under (see cost-proxy.ts) and the SAME id
  // the knox-usage-telemetry plugin reports as `session_id`, so the turn's
  // telemetry can claim that cost. openclaw only emits `prompt_cache_key` when
  // the RESOLVED model's `compat.supportsPromptCacheKey` is true on the
  // openai-completions transport (openclaw 2026.5.20:
  // buildOpenAICompletionsParams → getCompat, gated on
  // `compat.supportsPromptCacheKey === true`; `cacheRetention` defaults to
  // "short", which satisfies the transport's `!== "none"` guard). The built-in
  // OpenRouter catalog never sets that flag, and there is no provider- or
  // params-level switch for it — the only route is a `models[]` overlay entry
  // per model. It MERGES onto the built-in provider (openclaw overlays a
  // configured entry's `compat` onto the discovered dynamic model and backfills
  // api/baseUrl/context window from the catalog), so apiKey/baseUrl and the
  // model's pricing/context window are preserved — we add only the compat flag.
  // Each `id` is a model id WITHOUT the provider prefix (the `<model>` half of
  // model.primary `${LLM_PROVIDER}/${model}`); `name` is schema-required.
  //
  // We overlay the container default (LLM_MODEL) AND every model a routine can
  // pin via the per-request `x-openclaw-model` override (`extraModelIds` — this
  // agent's routine models, fetched from the catalog at boot). The overlay is
  // per model id, so a routine that overrides to a model NOT in this list emits
  // no session id and the proxy cannot attribute its cost — the turn records
  // 0 tokens / $0 (the symptom this fixes). Listing every pinnable model keeps
  // per-routine model selection cost-tracked without a dedicated agent per model.
  //
  // The same entries carry output caps (`outputCaps`, by model id; see
  // openrouter-output-caps.ts). openclaw sends a model's max output as each
  // call's max_tokens, and some OpenRouter listings reserve nearly the whole
  // context window for it, leaving too little room for the prompt. An entry's
  // `maxTokens` REPLACES the catalog value (configured ?? provider ?? discovered
  // in openclaw 2026.5.20), so a cap is only ever given for a model whose
  // listing exceeds it. Caps don't depend on the cost proxy: with cost tracking
  // off, a capped model still gets an entry, just without the compat flag.
  if (provider === "openrouter" && env.LLM_MODEL) {
    const tracked = costTrackingEnabled(env);
    const seen = new Set<string>();
    const overlay: Array<Record<string, unknown>> = [];
    for (const id of [env.LLM_MODEL, ...extraModelIds]) {
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const cap = Object.hasOwn(outputCaps, id) ? outputCaps[id] : undefined;
      const capped = typeof cap === "number" && cap > 0;
      if (!tracked && !capped) continue;
      const entry: Record<string, unknown> = { id, name: id };
      if (tracked) entry.compat = { supportsPromptCacheKey: true };
      if (capped) entry.maxTokens = cap;
      overlay.push(entry);
    }
    if (overlay.length > 0) cfg.models = overlay;
  }
  return Object.keys(cfg).length > 0 ? cfg : null;
}

/** Profile id + provider for the OpenClaw OpenAI-Codex OAuth flow. These
 *  strings are fixed by OpenClaw (provider id `openai-codex`, default
 *  profile `openai-codex:default`) — do not localize. */
export const CODEX_OAUTH_PROVIDER = "openai-codex";
export const CODEX_OAUTH_PROFILE_ID = "openai-codex:default";

/**
 * Flip an already-rendered openclaw.json (written at boot in API-key mode)
 * to Codex OAuth in place, then the caller restarts the gateway child. This
 * is the live "switch to OAuth" path: the token was just minted into the
 * encrypted store, so we add the oauth profile wiring + drop the API-key
 * block without a full Railway redeploy. Future boots reproduce this from
 * LLM_AUTH_MODE=oauth via buildOpenclawConfig.
 */
export async function switchConfigFileToOAuth(stateDir: string): Promise<void> {
  const path = join(stateDir, "openclaw.json");
  const config = JSON.parse(await readFile(path, "utf8")) as Record<
    string,
    unknown
  >;
  applyCodexOAuthConfig(config);
  delete config.models; // remove the now-stale API-key block
  await writeFile(path, JSON.stringify(config, null, 2) + "\n", "utf8");
  log.info("openclaw.json switched to Codex OAuth in place", { path });
}

/** Mutates `config` in place to add the Codex OAuth auth block + plugins.
 *  Mirrors what `openclaw config` writes for a ChatGPT-OAuth setup so a
 *  cold boot reproduces it. The model stays `openai/<model>`. */
function applyCodexOAuthConfig(config: Record<string, unknown>): void {
  config.auth = {
    profiles: {
      [CODEX_OAUTH_PROFILE_ID]: {
        provider: CODEX_OAUTH_PROVIDER,
        mode: "oauth",
      },
    },
    // OpenClaw resolves openai/<model> auth via auth.order["openai"].
    order: {
      openai: [CODEX_OAUTH_PROFILE_ID],
      [CODEX_OAUTH_PROVIDER]: [CODEX_OAUTH_PROFILE_ID],
    },
  };
  config.plugins = {
    entries: {
      openai: { enabled: true },
      codex: { enabled: true },
    },
  };
}

function defaultAgents(env: AgentEnv): string {
  return `Identity: Knoxville AI platform agent \`${env.AGENT_UID}\`, serving
organization \`${env.AGENT_ORG}\`.

This agent has not been given a specific charter yet, so operate as a capable,
general-purpose assistant for your organization within the principles in your
constitution. Your granted skills and connections (below, when present) define
what you can do; lean on them. As you learn how this organization likes to
work, propose rules for its people to confirm and remember the facts you will
need again. Your team can write you a charter any time from the console.`;
}

/** AGENTS.md for an agent with a charter: where the charter is, not a copy of it. */
export function charterPointer(env: AgentEnv): string {
  return `Knoxville AI platform agent \`${env.AGENT_UID}\`, serving organization
\`${env.AGENT_ORG}\`.

Who you are and how you work is your charter: the \`# CHARTER\` section of
your system prompt, written by your team. The rules your team confirmed come
with every turn under \`# RULES FROM YOUR TEAM\`.`;
}

function defaultTools(): string {
  return `# TOOLS

Available tool surfaces:

- Built-in openclaw tools (browser, code execution, etc.) per the workspace
  configuration.
- Any MCP servers listed under \`mcp.servers\` in \`openclaw.json\`. The
  \`knoxville_platform\` server (when attached) exposes drive-thru discovery
  and agent-to-agent conversation primitives.

Skills installed under \`workspace/skills/\` will appear here once present.
`;
}
