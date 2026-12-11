import { z } from "zod";
import { REASONING_EFFORTS } from "./shim/reasoning-effort.js";

const BaseSchema = z.object({
  // Agent identity
  AGENT_UID: z.string().regex(/^[0-9a-f]{16}$/, "AGENT_UID must be 16-char lowercase hex"),
  AGENT_ORG: z.string().min(1),
  AGENT_ROLE: z.string().min(1).default("generic"),

  // Shim ↔ console auth. Legacy: the shared HS256 secret the console used to
  // sign user and A2A bearers. Optional now — platform tokens are ES256 and
  // verified against the console's public keys (PLATFORM_JWKS_URL), so the
  // container holds nothing that can mint a token. Leave unset on new agents.
  SUPABASE_JWT_SECRET: z.string().optional().default(""),
  // Console JWKS for platform tokens. Defaults to the PLATFORM_MCP_URL origin
  // + /api/agent-auth/jwks when unset (see shim/auth.ts platformJwksUrl).
  PLATFORM_JWKS_URL: z.string().url().optional(),
  // Which bearers the shim's HTTP surface accepts (see shim/auth.ts).
  //   legacy-org-check (default) — platform tokens, plus the pre-platform
  //     forms an older console still sends: a Supabase session token (only
  //     for a member of AGENT_ORG, on every route) and the legacy HS256
  //     shared-secret tokens (while SUPABASE_JWT_SECRET is set). Task routes
  //     also take a platform token that is not bound to the task.
  //   platform-only — console-minted platform tokens only, and the task
  //     start/cancel routes need a token bound to that task. The console
  //     writes this on the fleet once it mints platform tokens for every call.
  // Removal: once every console sends platform tokens (AGENT_TOKEN_SIGNING_KEY
  // set and the fleet re-synced), make platform-only the default and delete
  // the legacy verifiers in shim/auth.ts.
  AGENT_BEARER_POLICY: z
    .enum(["legacy-org-check", "platform-only"])
    .default("legacy-org-check"),
  MESSAGING_ENABLED: z
    .string()
    .optional()
    .transform((v) => v === "true" || v === "1"),

  // Shim ↔ openclaw auth
  OPENCLAW_GATEWAY_TOKEN: z.string().min(16),

  // Supabase. SUPABASE_URL is public (project URL; also where the shim finds
  // the project JWKS). The service-role key is only needed while the console
  // does not offer the agent data API: when PLATFORM_AGENT_DATA_URL and
  // PLATFORM_API_TOKEN are set, every data path goes through that API, scoped
  // to this agent, and the key is unused (see agent-data/client.ts).
  SUPABASE_URL: z.string().url(),
  SUPABASE_SERVICE_ROLE_KEY: z.string().optional().default(""),
  // Console agent data API (POST, authenticated by PLATFORM_API_TOKEN). Set by
  // the console when it offers the API.
  PLATFORM_AGENT_DATA_URL: z.string().url().optional(),

  // Model
  LLM_PROVIDER: z.string().min(1),
  LLM_MODEL: z.string().min(1),
  LLM_API_KEY: z.string().optional().default(""),

  // Optional provider base URL override. When set it is written into
  // openclaw.json as models.providers.<LLM_PROVIDER>.baseUrl so the agent
  // can talk to ANY OpenAI-compatible endpoint instead of the provider's
  // hosted default. Two uses:
  //   - external cheap inference (Groq / DeepSeek / Together / OpenRouter /
  //     a self-hosted Ollama box) — set to that endpoint's /v1 URL.
  //   - in-container Ollama (LLM_PROVIDER=ollama) — left unset here and
  //     defaulted to the loopback Ollama server by buildOpenclawConfig.
  LLM_BASE_URL: z.string().url().optional(),

  // Explicit input-modality overrides, set by the console from the model
  // catalog (public.models.multimodal / file_input). Tri-state: unset =
  // undefined = fall back to the static (provider, model) table in
  // model-capabilities.ts; "true"/"1" = force-enable; anything else = force-
  // disable. Lets a runtime-added model the static table can't know about
  // (e.g. an OpenRouter vision model behind LLM_PROVIDER=openai) still get its
  // images/files forwarded. See resolveCapabilities.
  LLM_MULTIMODAL: z
    .string()
    .optional()
    .transform((v) =>
      v === undefined || v === "" ? undefined : v === "true" || v === "1",
    ),
  LLM_FILE_INPUT: z
    .string()
    .optional()
    .transform((v) =>
      v === undefined || v === "" ? undefined : v === "true" || v === "1",
    ),

  // Model auth mode. "api_key" (default) uses LLM_API_KEY. "oauth" wires
  // the OpenClaw OpenAI-Codex (ChatGPT) OAuth profile instead — the token
  // itself is NOT an env var; it lives in OpenClaw's encrypted auth-profile
  // store, minted on the running container (see routes-oauth) and persisted
  // to Supabase Storage so it survives redeploys.
  LLM_AUTH_MODE: z.enum(["api_key", "oauth"]).optional().default("api_key"),

  // Stable seed OpenClaw derives its auth-profile encryption key from
  // (sha256("openclaw:auth-profile-oauth:" + seed)). Set as a stable
  // per-agent secret so the encrypted OAuth store is portable: a store
  // persisted to Storage can be restored AND decrypted on a fresh
  // container. Passed straight through to the gateway child, which reads
  // this exact env var name. Required when LLM_AUTH_MODE=oauth.
  OPENCLAW_AUTH_PROFILE_SECRET_KEY: z.string().optional(),

  // Platform MCP — the console's MCP server. URL is optional; when
  // missing the agent simply has no outbound A2A (and no bundle). The
  // token authenticates THIS agent (knox_agent_* form) and is required
  // whenever the URL is set — without it the bundle fetch would 401 and
  // the agent would silently boot with no capabilities.
  PLATFORM_MCP_URL: z.string().url().optional(),
  PLATFORM_API_TOKEN: z.string().optional(),

  // Operator-configured MCP servers, delivered as a JSON blob so an agent can
  // be wired to ANY number of remote MCP servers from the console without a
  // vessel code change. Shape mirrors openclaw's mcp.servers:
  //   { "<name>": { "url": "https://…", "transport": "streamable-http",
  //                 "headers": { "Authorization": "Bearer ${SOME_TOKEN}" } } }
  // String values may reference other env vars as ${VAR} (expanded at boot),
  // so a secret lives in its own credential-bound env var rather than inline.
  // Parsed + merged into mcp.servers by buildOpenclawConfig; a malformed blob
  // is logged and skipped rather than failing boot. The reserved server name
  // "knoxville_platform" cannot be overridden here.
  OPENCLAW_MCP_SERVERS: z.string().optional(),

  // Phone / voice calls (the official @openclaw/voice-call plugin, baked into
  // the image). A JSON blob the console's Phone tab writes; unset = no phone.
  // Rendered into openclaw.json -> plugins.entries.voice-call at boot by
  // ../provision/voice-call.ts, so it survives every redeploy and nothing on
  // the volume has to be hand-edited. Secrets are NOT in the blob: the plugin
  // reads TELNYX_API_KEY / TELNYX_CONNECTION_ID / TELNYX_PUBLIC_KEY and
  // OPENAI_API_KEY (realtime voice) from the container env. A malformed blob is
  // logged and the phone stays off; it never fails boot. Shape:
  // VoiceCallSpecSchema in ../provision/voice-call.ts.
  OPENCLAW_VOICE_CALL: z.string().optional(),
  // Public base URL of this agent's voice webhook domain — the Railway domain
  // that targets port 3334 (VOICE_CALL_PORT), e.g.
  // https://<svc>-production-xxxx.up.railway.app. The spec's `publicUrl` wins
  // when both are set. `/voice/webhook` is appended when no path is given.
  // Kept a plain string (validated in voice-call.ts) so a typo can't brick boot.
  VOICE_PUBLIC_URL: z.string().optional(),

  // Optional per-agent tool policy, passed through to openclaw's
  // `tools.profile` / `tools.deny`. Default is unset → openclaw's own default
  // (no restriction), so leaving these blank changes nothing.
  //
  // Use them to constrain SINGLE-PURPOSE provider/SME agents (e.g. a SanMar or
  // Sports Inc agent that only runs one skill). Weaker models otherwise reach
  // for the wrong tool — spawning a local sub-agent (`sessions_spawn`) or
  // introspecting — instead of just running the skill. Removing those footguns
  // makes `exec` the obvious path. NOTE: openclaw's session/sub-agent tools are
  // LOCAL to this gateway and are NOT how Knoxville agents delegate to each
  // other (that goes through the knoxville_platform MCP), so denying them does
  // not affect real A2A delegation.
  //   OPENCLAW_TOOLS_PROFILE — one of minimal|coding|messaging|full (base allowlist).
  //   OPENCLAW_TOOLS_DENY    — comma/space-separated tool ids or groups, e.g.
  //                            "group:sessions" or "sessions_spawn,subagents".
  OPENCLAW_TOOLS_PROFILE: z.enum(["minimal", "coding", "messaging", "full"]).optional(),
  OPENCLAW_TOOLS_DENY: z.string().optional(),
  //   OPENCLAW_TOOLS_ALLOW — comma/space/newline-separated allowlist → tools.allow.
  //   OPENCLAW_TOOLS_ALSO_ALLOW — additive entries → tools.alsoAllow.
  //
  // MUTUALLY EXCLUSIVE: openclaw rejects a scope that sets both allow and
  // alsoAllow (loadEnv fails fast if you set both). Two valid shapes:
  //   • OPENCLAW_TOOLS_ALLOW alone            — a COMPLETE allowlist.
  //   • OPENCLAW_TOOLS_PROFILE + _ALSO_ALLOW  — a base profile plus additions.
  //
  // This is the surgical lever for the big cost problem: an agent bound to the
  // Odoo MCP ships ~127 tool schemas (~40k tokens) on EVERY model call. A
  // single-purpose agent that uses a handful of them can hard-restrict its
  // surface here, cutting the per-call tool block dramatically.
  //
  // openclaw's policy semantics (verified against the pinned runtime — read
  // these before setting an allowlist, they are full of footguns):
  //   1. DENY WINS. A tool matching `deny` is denied even if it also matches
  //      `allow`. You cannot "deny odoo_production__* then re-allow one".
  //   2. An EMPTY allow list is fail-open (all tools allowed, minus deny). Only
  //      a NON-empty allow list restricts.
  //   3. A non-empty allow list is COMPLETE: every tool NOT matched is denied.
  //      So an allowlist MUST also include the tools the agent needs to
  //      function — core (`group:openclaw`, `group:plugins`) and the platform
  //      MCP (`knoxville_platform__*`) — or delegation, memory, outcome
  //      reporting and exec all silently vanish and the agent bricks.
  //   4. Globs work: `odoo_production__*` matches the whole MCP namespace;
  //      `group:...` expands to a tool group.
  //
  // Safe recipe for a single-purpose Odoo agent (keep core+platform, expose
  // only the Odoo tools it really calls):
  //   OPENCLAW_TOOLS_ALLOW="group:openclaw group:plugins knoxville_platform__* \
  //     odoo_production__sales_confirm_order odoo_production__ap_create_vendor_bill"
  //
  // Prefer OPENCLAW_TOOLS_DENY for coarse cuts ("this agent needs zero Odoo":
  // `deny=odoo_production__*`) — it cannot brick the agent by omission the way a
  // too-narrow allowlist can. Reserve ALLOW for deliberate lockdown. The
  // console-managed per-agent policy table (agent_mcp_tool_policies) will drive
  // this automatically with a complete, fail-open allowlist; until then this is
  // an expert, per-Railway-service lever.
  OPENCLAW_TOOLS_ALLOW: z.string().optional(),
  OPENCLAW_TOOLS_ALSO_ALLOW: z.string().optional(),
  //   OPENCLAW_TOOL_SEARCH — deferred tool discovery (openclaw tools.toolSearch).
  //     off (default) | tools | code
  //
  // When on, openclaw pulls the bulk of the tool schemas OUT of the prompt and
  // exposes a search interface instead; the model calls it to load a tool's
  // spec on demand. This is the article's "deferred discovery" and it DOES work
  // on the openai-completions transport (unlike prompt caching).
  //
  // OFF by default on purpose. openclaw's generic deferral is ALL-OR-NOTHING:
  // it catalogs every functional tool (including exec and the platform MCP),
  // leaving only the search control tools resident — there is no "keep core
  // resident" split on this path. On weaker models (the qwen fleet already
  // reaches for the wrong tool) forcing a search->describe->call dance for
  // every action is a real behavioral risk and adds round trips. Turn it on for
  // ONE agent, eval it, then widen. `code` mode needs the node `--permission`
  // flag (absent in our image) and silently falls back to `tools`, so prefer
  // `tools` explicitly.
  OPENCLAW_TOOL_SEARCH: z.enum(["off", "tools", "code"]).default("off"),
  //   OPENCLAW_TOOL_SEARCH_RESIDENT — with Tool Search on, the tools that stay
  //     in the prompt as ordinary tools; everything else is deferred behind
  //     search. Space/comma-separated exact names or `prefix*` patterns, e.g.
  //     "exec read knoxville_platform__get_feedback odoo__queue_dashboard".
  //     Pick them from the agent's own usage: the everyday tools stay one step
  //     away, the long tail one search away. Unset = openclaw's all-or-nothing
  //     deferral. See src/openclaw/tool-search-resident.ts. Gateway start only.
  OPENCLAW_TOOL_SEARCH_RESIDENT: z.string().optional(),
  //   OPENCLAW_TOOLS_ESCALATE — comma/space-separated tool ids the console flagged
  //                            as requiring human approval before use. Listed in
  //                            SOUL.md's `# TOOL APPROVALS` (prompt/assemble.ts)
  //                            and enforced at call time: a console-hosted
  //                            connector checks the approval itself; a server
  //                            reached directly is held by the runtime until a
  //                            person approves that exact call
  //                            (shim/tool-approvals.ts, SEC-019).
  OPENCLAW_TOOLS_ESCALATE: z.string().optional(),

  // Per-session tool rules (SEC-021 / SEC-023, src/shim/session-policy.ts): a
  // session driven by someone outside the org (public chat, SMS, anonymous
  // MCP, a stranger's email) or a phone caller who hasn't said their PIN keeps
  // a minimal, read-only toolset. "audit" logs what would be refused and
  // allows it; "off" turns the rules off. Trusted sessions are unaffected in
  // every mode.
  AGENT_SESSION_TOOL_POLICY: z.enum(["enforce", "audit", "off"]).default("enforce"),
  // Operator opt-ins for those sessions, beyond the minimal set and the
  // console's per-agent opt-ins (0280): comma-separated tool names, each
  // optionally prefixed with its channel (`public:exec`, `email:write`,
  // `phone:start_task`); a bare name applies to every untrusted channel.
  AGENT_UNTRUSTED_SESSION_TOOLS: z.string().optional(),
  // Route openclaw's console MCP traffic through the shim, which adds the
  // console's per-session headers (X-Agent-Session-Conversation / -Task) to
  // each platform tool call. Default on; false points openclaw straight at
  // the console again (no session headers).
  AGENT_PLATFORM_MCP_FORWARD: z
    .string()
    .optional()
    .default("true")
    .transform((v) => {
      const s = v.trim().toLowerCase();
      return s !== "false" && s !== "0" && s !== "no" && s !== "off";
    }),

  // Where the per-turn `# DYNAMIC CONTEXT` system block goes in the outgoing
  // message array. Default "tail" (appended after the history).
  //
  // Prompt caches match token-by-token from the FRONT of the prompt, so a block
  // whose bytes change every turn — this one is rebuilt from recent memories,
  // caller context, and a 30s-TTL knowledge index — destroys the whole cached
  // prefix when it sits at index 0. Appending it keeps the stable history
  // cacheable and leaves only the tail to recompute.
  //
  // Set to "lead" to restore the historical prepend behavior without a code
  // release (see routes-messages.ts for the full rationale).
  AGENT_DYNAMIC_CONTEXT_POSITION: z.enum(["lead", "tail"]).default("tail"),

  // Prompt-cache retention hint forwarded to openclaw as a per-agent stream
  // param (`agents.defaults.params.cacheRetention`).
  //
  //   short — provider default TTL (Anthropic: 5m)
  //   long  — extended TTL where the endpoint supports it (Anthropic: 1h)
  //   none  — do not request cache breakpoints at all
  //
  // openclaw emits `cache_control` breakpoints itself ONLY on its
  // `anthropic-messages` transport. On the `openai-completions` path (how this
  // vessel reaches OpenRouter and OpenAI) it sends none, so for OpenRouter the
  // cost proxy adds the breakpoint instead: every Claude (`anthropic/...`) call
  // with no marker of its own gets OpenRouter's top-level `cache_control`.
  // Unset means "short" there, so Claude agents cache by default; "none" turns
  // it off. Other models cache implicitly and are left alone. openclaw.json
  // still gets the param only when this is set explicitly.
  LLM_CACHE_RETENTION: z.enum(["short", "long", "none"]).optional(),

  // How much a reasoning model thinks before answering, applied by the cost
  // proxy as OpenRouter's `reasoning: { effort }` (see shim/reasoning-effort.ts).
  // Thinking is billed as output, so this is usually the biggest cost lever on
  // a tool-heavy agent. Unset = the model's own default. Fills in an effort only
  // where a request carries none; a task's own `reasoning_effort` (a routine's
  // setting) wins over it for that task. Some models cannot stop reasoning, so
  // there is no "none". Empty = unset.
  LLM_REASONING_EFFORT: z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? undefined : typeof v === "string" ? v.trim().toLowerCase() : v),
    z.enum(REASONING_EFFORTS).optional(),
  ),

  // Autonomous heartbeat cadence → openclaw.json agents.defaults.heartbeat.every.
  //
  // openclaw runs a periodic "heartbeat" turn on the default (`main`) agent: a
  // FULL model inference (the entire system prompt + every tool schema replayed
  // for a tiny "nothing to do" ack, whose delivery target defaults to "none").
  // It is ON by default at 30m for the default agent EVEN WHEN IDLE, so a vessel
  // that no one is messaging still bills ~one full input every 30 minutes,
  // around the clock — the overnight/weekend inference cost with no user-visible
  // output. These agents are reactive (all conversation arrives via the shim),
  // so that autonomous tick is pure waste here. We therefore DISABLE it by
  // default (see resolveHeartbeatEvery) and expose this per-agent opt-in:
  //   unset / "" / "off" / "0" / "none" / "disabled" → heartbeat disabled
  //   any openclaw duration ("8h", "2h", "30m", …)   → re-enabled at that cadence
  // Emitting every:"0" makes openclaw's heartbeat runner skip scheduling
  // (resolveHeartbeatIntervalMs → null → "heartbeat: disabled"); a bad duration
  // parses to null and stays safely disabled rather than failing boot.
  OPENCLAW_HEARTBEAT_EVERY: z.string().optional(),

  // ── Skills ────────────────────────────────────────────────────────────────
  //
  // OpenClaw's own bundled skills the agent may see → openclaw.json
  // skills.allowBundled. Without an allowlist the gateway advertises EVERY
  // eligible bundled skill (notion, weather, taskflow, canvas, meme-maker, … —
  // 14–19 nobody installed, ~4–6k chars) in the system prompt of every model
  // call. Comma/space-separated skill names:
  //   unset / "" / "none" → no bundled skills at all (the default; emitted as a
  //                         non-empty sentinel because openclaw treats
  //                         `allowBundled: []` as "all")
  //   "skill-creator, …"  → just those
  //   "all"               → openclaw's default, no allowlist
  // None by default: an agent's skills come from the platform library, and the
  // bundled `skill-creator` teaches an agent to write skill folders itself —
  // which SkillSync quarantines and the constitution forbids (agents write
  // skills through the platform's create_skill / edit_skill / publish_skill
  // tools instead). Read at gateway start only; a change needs a redeploy. Platform-library skills are not affected — they live in
  // workspace/skills/.
  OPENCLAW_BUNDLED_SKILLS: z.string().optional().default("none"),

  // SkillSync safety poll: how often (ms) the vessel asks the platform for its
  // skill plan (`get_skill_sync_plan` with `if_generation` — a one-row no-op
  // when nothing changed). Covers nudges missed while the vessel was down or
  // unreachable; normal changes arrive at once through POST /skills/sync.
  // 0 disables the poll; other values below 10s are raised to 10s.
  SKILL_SYNC_POLL_MS: z
    .string()
    .optional()
    .default("300000")
    .transform((v) => {
      const n = Number.parseInt(v, 10);
      if (!Number.isFinite(n) || n < 0) return 300_000;
      return n === 0 ? 0 : Math.max(10_000, n);
    }),

  // ── Long-running tasks (console migration 0047) ──────────────────────────
  //
  // How many tasks this vessel executes at once. Tasks run detached from any
  // HTTP request, so this is the real throughput knob — and the real cost knob,
  // since every lane is a concurrent model stream.
  //
  // NOTE the separate credential lane below: this cap governs ordinary tasks.
  AGENT_MAX_CONCURRENT_TASKS: z
    .string()
    .optional()
    .default("3")
    .transform((v) => Math.max(1, Number.parseInt(v, 10) || 3)),

  // How credential-carrying (delegated) tasks share the vessel.
  //
  //   parallel (default) — they run like any other task, up to
  //     AGENT_MAX_CONCURRENT_TASKS. Correct because the openclaw
  //     `before_tool_call` plugin injects credentials keyed by ctx.sessionKey,
  //     so every concurrent task gets exactly its own caller's secrets. This is
  //     what an SME agent whose whole job is accepting delegations needs.
  //
  //   serial — at most ONE credential-carrying task at a time, for operators
  //     who want delegated work serialized. Credentials are still injected only
  //     by the plugin, per session; there is no session-less fallback.
  //
  // If skills report missing credentials, the plugin path is not firing (check
  // the `[knox-delegated-credentials] exec hook` log lines). See
  // CONSOLE_INTEGRATION.md "Credentials on a delegated task".
  AGENT_DELEGATED_TASK_MODE: z
    .enum(["parallel", "serial"])
    .optional()
    .default("parallel"),

  // Tasks accepted but not yet started. A full queue rejects new starts with a
  // 429 so the platform fails the task loudly instead of silently sitting on it.
  AGENT_MAX_QUEUED_TASKS: z
    .string()
    .optional()
    .default("50")
    .transform((v) => Math.max(1, Number.parseInt(v, 10) || 50)),

  // How often a running task reports proof-of-life to the platform. Must stay
  // comfortably under the console's TASK_HEARTBEAT_GRACE_SECONDS (default 300s)
  // or healthy tasks get reaped as dead.
  AGENT_TASK_HEARTBEAT_SECONDS: z
    .string()
    .optional()
    .default("30")
    .transform((v) => Math.max(5, Number.parseInt(v, 10) || 30)),

  // ── Gateway memory ────────────────────────────────────────────────────────
  //
  // The openclaw gateway's V8 heap ceiling, in MB (see
  // openclaw/gateway-heap.ts). Unset: half the container's memory, between
  // 1 GB and 16 GB (V8's own default is about 4 GB however big the container
  // is). 0: leave it to V8, or to a --max-old-space-size in NODE_OPTIONS.
  OPENCLAW_GATEWAY_HEAP_MB: z
    .string()
    .optional()
    .transform((v) => {
      if (v === undefined || v.trim() === "") return undefined;
      const n = Number.parseInt(v, 10);
      return Number.isFinite(n) && n >= 0 ? n : undefined;
    }),

  // Restart the gateway in place, while the agent is idle, once its resident
  // memory passes this many MB (see openclaw/gateway-recycle.ts). The gateway
  // keeps memory from every session it serves, so without this it eventually
  // reaches its heap ceiling mid-run and takes every running task with it.
  // Unset: 3072 (openclaw's own "critical" mark), or 60% of the heap ceiling
  // when that is lower. 0: never recycle. Never on an agent with a phone,
  // whose calls run inside the gateway.
  OPENCLAW_GATEWAY_RECYCLE_MB: z
    .string()
    .optional()
    .transform((v) => {
      if (v === undefined || v.trim() === "") return undefined;
      const n = Number.parseInt(v, 10);
      return Number.isFinite(n) && n >= 0 ? n : undefined;
    }),

  // ── Tool-call tracking (console migration 0120) ─────────────────────────────
  // Records every tool call the agent makes (name + redacted args + outcome) to
  // `agent_tool_calls` via the knox-tool-telemetry openclaw plugin, so tool use
  // is surfaced live in the session and available for audit and per-tool-call
  // billing. On by default; every vessel makes tool calls and the capture cost is
  // one fire-and-forget loopback POST per call plus one row insert.
  //
  // Kill switch: set to false to skip wiring the plugin (render-workspace) and
  // make the loopback route a no-op — no rows written, no per-call overhead.
  AGENT_TOOL_CALL_TRACKING: z
    .string()
    .optional()
    .default("true")
    .transform((v) => {
      const s = v.trim().toLowerCase();
      return s !== "false" && s !== "0" && s !== "no" && s !== "off";
    }),

  // ── Gateway warm-up ─────────────────────────────────────────────────────────
  // Once the gateway is ready, send it one throwaway turn so the first person
  // to message the agent after a restart doesn't pay openclaw's one-time
  // start-up (~4-5 s). Its model call is answered by the cost proxy, so it is
  // free; skipped when the proxy isn't running. See shim/gateway-warmup.ts.
  OPENCLAW_GATEWAY_WARMUP: z
    .string()
    .optional()
    .default("true")
    .transform((v) => {
      const s = v.trim().toLowerCase();
      return s !== "false" && s !== "0" && s !== "no" && s !== "off";
    }),

  // ── Tool-loop guard ─────────────────────────────────────────────────────────
  // openclaw's tool-loop detection (tools.loopDetection, off by default in
  // openclaw). On here: a run that calls one tool with the same arguments and
  // gets the same result again and again is told it is stuck and that call is
  // blocked, rather than looping until the reply is useless (a chat turn once
  // ran 180 calls of `exec true` over 8 minutes). Other calls still run. See
  // provision/render-workspace.ts for the thresholds. Read at gateway start.
  //
  // Kill switch: false turns openclaw's detection back off.
  OPENCLAW_TOOL_LOOP_DETECTION: z
    .string()
    .optional()
    .default("true")
    .transform((v) => {
      const s = v.trim().toLowerCase();
      return s !== "false" && s !== "0" && s !== "no" && s !== "off";
    }),

  // ── Conversation titles ─────────────────────────────────────────────────────
  // When a person writes in an untitled direct conversation, the shim names it
  // in the background with one small call to this agent's own model (see
  // shim/conversation-title.ts). On by default; the call is a few hundred tokens
  // per new conversation.
  //
  // Kill switch: set to false and the vessel never names a conversation; the
  // console then falls back to its own first-message heuristic.
  AGENT_AUTO_TITLE: z
    .string()
    .optional()
    .default("true")
    .transform((v) => {
      const s = v.trim().toLowerCase();
      return s !== "false" && s !== "0" && s !== "no" && s !== "off";
    }),

  // ── Live turn delivery ──────────────────────────────────────────────────────
  // A chat turn is not tied to the HTTP request that started it (see
  // shim/turn-live.ts): its text is saved to the assistant row as it streams,
  // and its token deltas are published on the private Supabase Realtime topic
  // `conversation:<id>`, so any client — including one that reconnects
  // mid-turn — can follow it.
  //
  // Kill switch: set to false to stop publishing deltas. The row is still
  // saved as it streams, so clients fall back to following it at that cadence.
  AGENT_TURN_BROADCAST: z
    .string()
    .optional()
    .default("true")
    .transform((v) => {
      const s = v.trim().toLowerCase();
      return s !== "false" && s !== "0" && s !== "no" && s !== "off";
    }),

  // Ports
  AGENT_HTTP_PORT: z
    .string()
    .optional()
    .default("8080")
    .transform((v) => Number.parseInt(v, 10)),
  OPENCLAW_GATEWAY_PORT: z
    .string()
    .optional()
    .default("18789")
    .transform((v) => Number.parseInt(v, 10)),

  // ── OpenRouter cost tracking ───────────────────────────────────────────────
  // The live fleet runs on OpenRouter, which returns the real, discount-inclusive
  // charge in every response's `usage.cost`. openclaw discards it before the shim
  // can see it, so we intercept it with a transparent loopback proxy in front of
  // OpenRouter (see shim/cost-proxy.ts) and store the actual cost per turn.
  //
  // Kill switch: set to false to point openclaw straight at OpenRouter with no
  // interception (cost falls back to the console's token×rate estimate). Inert
  // for non-OpenRouter providers — there is nothing to intercept.
  OPENROUTER_COST_TRACKING: z
    .string()
    .optional()
    .default("true")
    .transform((v) => {
      const s = v.trim().toLowerCase();
      return s !== "false" && s !== "0" && s !== "no" && s !== "off";
    }),
  // Loopback port the cost proxy binds. openclaw's OpenRouter baseUrl points here.
  OPENROUTER_COST_PROXY_PORT: z
    .string()
    .optional()
    .default("18790")
    .transform((v) => Number.parseInt(v, 10)),
  // Where the proxy forwards to. Defaults to the public OpenRouter API; honors an
  // explicit override, then LLM_BASE_URL (a pinned regional/gateway host), so the
  // proxy targets the same endpoint openclaw would have called directly.
  OPENROUTER_UPSTREAM_URL: z.string().url().optional(),

  // Most output tokens an OpenRouter call may reserve. openclaw sends a model's
  // listed max output as each call's max_tokens, and OpenRouter rejects any call
  // whose prompt + max_tokens exceeds the context window. Some listings reserve
  // nearly all of it (z-ai/glm-5.2 lists 943,718 of a 1,048,576 window), leaving
  // ~105k tokens for the prompt: a long session then fails every call with a
  // "context overflow" that compaction can't fix. The vessel lowers any larger
  // limit to this one, in openclaw.json for the models it overlays and in the
  // cost proxy for every call; a model's own smaller limit is never raised.
  // 32000 is the ceiling openclaw already applies to Anthropic models when no
  // limit is requested. Values below 1024 are raised to 1024.
  OPENROUTER_MAX_OUTPUT_TOKENS: z
    .string()
    .optional()
    .default("32000")
    .transform((v) => {
      const n = Number.parseInt(v, 10);
      return Number.isFinite(n) && n > 0 ? Math.max(1024, n) : 32_000;
    }),

  // openclaw state directory (where openclaw.json + workspace live).
  // Distinct from openclaw's own OPENCLAW_HOME env var, which it treats
  // as the user-home equivalent and appends `.openclaw` to.
  OPENCLAW_STATE_DIR: z.string().default("/home/agent/.openclaw"),

  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).optional().default("info"),
});

const Schema = BaseSchema.superRefine((env, ctx) => {
  if (!env.SUPABASE_SERVICE_ROLE_KEY && !(env.PLATFORM_AGENT_DATA_URL && env.PLATFORM_API_TOKEN)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["SUPABASE_SERVICE_ROLE_KEY"],
      message:
        "required unless the console provides the agent data API (PLATFORM_AGENT_DATA_URL + PLATFORM_API_TOKEN)",
    });
  }
  if (env.LLM_AUTH_MODE === "oauth" && !env.OPENCLAW_AUTH_PROFILE_SECRET_KEY) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["OPENCLAW_AUTH_PROFILE_SECRET_KEY"],
      message:
        "required when LLM_AUTH_MODE=oauth (stable seed that keeps the encrypted OAuth store portable across redeploys)",
    });
  }
  // openclaw rejects a tools policy that sets BOTH allow and alsoAllow in the
  // same scope (verified against the pinned runtime's `config validate`). Catch
  // it here with an actionable message instead of letting the vessel emit a
  // config openclaw refuses at boot — which would be a crash loop, not a hint.
  // Valid shapes: `allow` alone (complete allowlist), or `profile` + `alsoAllow`
  // (base profile plus additions).
  const hasAllow = (env.OPENCLAW_TOOLS_ALLOW ?? "").trim().length > 0;
  const hasAlsoAllow = (env.OPENCLAW_TOOLS_ALSO_ALLOW ?? "").trim().length > 0;
  if (hasAllow && hasAlsoAllow) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["OPENCLAW_TOOLS_ALSO_ALLOW"],
      message:
        "cannot be set together with OPENCLAW_TOOLS_ALLOW (openclaw forbids allow+alsoAllow in one scope). Use OPENCLAW_TOOLS_ALLOW alone as a complete allowlist, or OPENCLAW_TOOLS_PROFILE + OPENCLAW_TOOLS_ALSO_ALLOW to extend a base profile.",
    });
  }
});

export type AgentEnv = z.infer<typeof Schema>;

/** Every variable name the vessel itself declares: platform configuration,
 *  never customer data. ../openclaw/child-env.ts withholds these from the
 *  processes the shim starts unless it lists one as needed there, so a new
 *  platform variable added above stays out of exec commands by default. */
export const AGENT_ENV_KEYS: readonly string[] = Object.freeze(Object.keys(BaseSchema.shape));

export function loadEnv(): AgentEnv {
  const parsed = Schema.safeParse(process.env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `  ${i.path.join(".")}: ${i.message}`)
      .join("\n");
    throw new Error(`Invalid environment:\n${issues}`);
  }
  return parsed.data;
}
