import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import type { AgentEnv } from "../env.js";
import { sha256Hex } from "../skills/contract.js";
import { writeLock } from "../skills/lock.js";
import {
  buildOpenclawConfig,
  DELEGATED_CREDS_PLUGIN_ID,
  LLM_COMPLETE_PLUGIN_ID,
  LOCAL_OLLAMA_BASE_URL,
  NO_BUNDLED_SKILLS_SENTINEL,
  parseExtraMcpServers,
  parseToolsDeny,
  REPORT_OUTCOME_PLUGIN_ID,
  TASK_PROGRESS_PLUGIN_ID,
  USAGE_TELEMETRY_PLUGIN_ID,
  TOOL_TELEMETRY_PLUGIN_ID,
  parseToolList,
  resolveAllowBundled,
  resolveHeartbeatEvery,
  writeOpenclawConfig,
} from "./render-workspace.js";
import { gatewayAuthToken, platformForwardToken } from "../openclaw/gateway-auth.js";

/** Minimal AgentEnv with sane defaults; override per-case. */
function makeEnv(overrides: Partial<AgentEnv>): AgentEnv {
  return {
    AGENT_UID: "0123456789abcdef",
    AGENT_ORG: "acme",
    AGENT_ROLE: "generic",
    SUPABASE_JWT_SECRET: "secret",
    MESSAGING_ENABLED: true,
    OPENCLAW_GATEWAY_TOKEN: "0123456789abcdef",
    SUPABASE_URL: "https://example.supabase.co",
    SUPABASE_SERVICE_ROLE_KEY: "svc",
    LLM_PROVIDER: "anthropic",
    LLM_MODEL: "claude-opus-4-8",
    LLM_API_KEY: "",
    LLM_AUTH_MODE: "api_key",
    AGENT_HTTP_PORT: 8080,
    OPENCLAW_GATEWAY_PORT: 18789,
    OPENCLAW_STATE_DIR: "/home/agent/.openclaw",
    AGENT_TOOL_CALL_TRACKING: true,
    AGENT_AUTO_TITLE: true,
    LOG_LEVEL: "info",
    ...overrides,
  } as AgentEnv;
}

function providers(config: Record<string, unknown>): Record<string, unknown> {
  return (config.models as { providers?: Record<string, unknown> } | undefined)
    ?.providers ?? {};
}

describe("buildOpenclawConfig model provider block", () => {
  it("sets model.primary to <provider>/<model>", () => {
    const config = buildOpenclawConfig(
      makeEnv({ LLM_PROVIDER: "openai", LLM_MODEL: "gpt-5.4-mini" }),
      "/ws",
    );
    const agents = config.agents as { defaults: { model: { primary: string } } };
    expect(agents.defaults.model.primary).toBe("openai/gpt-5.4-mini");
  });

  it("hosted API model with a key → { apiKey } only, no baseUrl", () => {
    const config = buildOpenclawConfig(
      makeEnv({ LLM_PROVIDER: "anthropic", LLM_API_KEY: "sk-ant-123" }),
      "/ws",
    );
    expect(providers(config)).toEqual({ anthropic: { apiKey: "sk-ant-123" } });
  });

  it("external OpenAI-compatible endpoint → { apiKey, baseUrl }", () => {
    const config = buildOpenclawConfig(
      makeEnv({
        LLM_PROVIDER: "openai",
        LLM_MODEL: "llama-3.1-8b-instant",
        LLM_API_KEY: "gsk_groqkey",
        LLM_BASE_URL: "https://api.groq.com/openai/v1",
      }),
      "/ws",
    );
    expect(providers(config)).toEqual({
      openai: { apiKey: "gsk_groqkey", baseUrl: "https://api.groq.com/openai/v1" },
    });
  });

  it("in-container ollama (no key, no base URL) → loopback baseUrl + placeholder key", () => {
    const config = buildOpenclawConfig(
      makeEnv({ LLM_PROVIDER: "ollama", LLM_MODEL: "llama3", LLM_API_KEY: "" }),
      "/ws",
    );
    expect(providers(config)).toEqual({
      ollama: { apiKey: "ollama", baseUrl: LOCAL_OLLAMA_BASE_URL },
    });
  });

  it("self-hosted ollama box → explicit LLM_BASE_URL overrides the loopback default", () => {
    const config = buildOpenclawConfig(
      makeEnv({
        LLM_PROVIDER: "ollama",
        LLM_MODEL: "mistral",
        LLM_BASE_URL: "http://gpu-box.local:11434/v1",
      }),
      "/ws",
    );
    expect(providers(config)).toEqual({
      ollama: { apiKey: "ollama", baseUrl: "http://gpu-box.local:11434/v1" },
    });
  });

  it("OpenRouter + cost tracking → proxy baseUrl + models[] compat overlay (prompt_cache_key)", () => {
    const config = buildOpenclawConfig(
      makeEnv({
        LLM_PROVIDER: "openrouter",
        LLM_MODEL: "qwen/qwen3.7-plus",
        LLM_API_KEY: "sk-or-test",
        OPENROUTER_COST_TRACKING: true,
        OPENROUTER_COST_PROXY_PORT: 18790,
      }),
      "/ws",
    );
    // The provider is pointed at the in-shim cost proxy, and the primary model
    // carries `compat.supportsPromptCacheKey: true` — the flag that makes openclaw
    // stamp the session UUID onto each call so the proxy can attribute cost. The
    // overlay adds ONLY id/name/compat; apiKey + baseUrl stay on the provider.
    expect(providers(config)).toEqual({
      openrouter: {
        apiKey: "sk-or-test",
        baseUrl: "http://127.0.0.1:18790/api/v1",
        models: [
          {
            id: "qwen/qwen3.7-plus",
            name: "qwen/qwen3.7-plus",
            compat: { supportsPromptCacheKey: true },
          },
        ],
      },
    });
  });

  it("OpenRouter + extraModelIds → overlays the default AND every pinnable routine model", () => {
    const config = buildOpenclawConfig(
      makeEnv({
        LLM_PROVIDER: "openrouter",
        LLM_MODEL: "qwen/qwen3.7-plus",
        LLM_API_KEY: "sk-or-test",
        OPENROUTER_COST_TRACKING: true,
        OPENROUTER_COST_PROXY_PORT: 18790,
      }),
      "/ws",
      ["openai/gpt-5.6-luna", "anthropic/claude-sonnet-5"],
    );
    // Every model a routine can pin gets the compat flag, so a per-request
    // `x-openclaw-model` override still stamps a session id and its cost lands.
    expect(providers(config)).toEqual({
      openrouter: {
        apiKey: "sk-or-test",
        baseUrl: "http://127.0.0.1:18790/api/v1",
        models: [
          { id: "qwen/qwen3.7-plus", name: "qwen/qwen3.7-plus", compat: { supportsPromptCacheKey: true } },
          { id: "openai/gpt-5.6-luna", name: "openai/gpt-5.6-luna", compat: { supportsPromptCacheKey: true } },
          {
            id: "anthropic/claude-sonnet-5",
            name: "anthropic/claude-sonnet-5",
            compat: { supportsPromptCacheKey: true },
          },
        ],
      },
    });
  });

  it("OpenRouter + extraModelIds dedupes the default and repeats", () => {
    const config = buildOpenclawConfig(
      makeEnv({
        LLM_PROVIDER: "openrouter",
        LLM_MODEL: "qwen/qwen3.7-plus",
        LLM_API_KEY: "sk-or-test",
        OPENROUTER_COST_TRACKING: true,
        OPENROUTER_COST_PROXY_PORT: 18790,
      }),
      "/ws",
      ["qwen/qwen3.7-plus", "openai/gpt-5.6-luna", "openai/gpt-5.6-luna", ""],
    );
    const models = (providers(config).openrouter as { models: Array<{ id: string }> }).models;
    expect(models.map((m) => m.id)).toEqual(["qwen/qwen3.7-plus", "openai/gpt-5.6-luna"]);
  });

  it("OpenRouter cost tracking OFF → extraModelIds are ignored (no overlay)", () => {
    const config = buildOpenclawConfig(
      makeEnv({
        LLM_PROVIDER: "openrouter",
        LLM_MODEL: "qwen/qwen3.7-plus",
        LLM_API_KEY: "sk-or-test",
        OPENROUTER_COST_TRACKING: false,
      }),
      "/ws",
      ["openai/gpt-5.6-luna"],
    );
    expect(providers(config)).toEqual({ openrouter: { apiKey: "sk-or-test" } });
  });

  it("OpenRouter with cost tracking OFF → no proxy, no models overlay", () => {
    const config = buildOpenclawConfig(
      makeEnv({
        LLM_PROVIDER: "openrouter",
        LLM_MODEL: "qwen/qwen3.7-plus",
        LLM_API_KEY: "sk-or-test",
        OPENROUTER_COST_TRACKING: false,
      }),
      "/ws",
    );
    // Kill switch off → openclaw talks straight to the built-in OpenRouter
    // provider (no baseUrl) and no compat overlay is emitted.
    expect(providers(config)).toEqual({ openrouter: { apiKey: "sk-or-test" } });
  });

  it("OpenRouter + output caps → a capped model's entry carries maxTokens; the rest are unchanged", () => {
    const config = buildOpenclawConfig(
      makeEnv({
        LLM_PROVIDER: "openrouter",
        LLM_MODEL: "z-ai/glm-5.2",
        LLM_API_KEY: "sk-or-test",
        OPENROUTER_COST_TRACKING: true,
        OPENROUTER_COST_PROXY_PORT: 18790,
      }),
      "/ws",
      ["openai/gpt-5.6-luna"],
      {},
      { "z-ai/glm-5.2": 32000 },
    );
    // openclaw would otherwise send GLM's listed 943,718 as max_tokens; the entry's
    // maxTokens replaces it. The routine model has no cap, so its entry is as before.
    expect(providers(config)).toEqual({
      openrouter: {
        apiKey: "sk-or-test",
        baseUrl: "http://127.0.0.1:18790/api/v1",
        models: [
          {
            id: "z-ai/glm-5.2",
            name: "z-ai/glm-5.2",
            compat: { supportsPromptCacheKey: true },
            maxTokens: 32000,
          },
          { id: "openai/gpt-5.6-luna", name: "openai/gpt-5.6-luna", compat: { supportsPromptCacheKey: true } },
        ],
      },
    });
  });

  it("OpenRouter cost tracking OFF + output caps → maxTokens-only entries for the capped models", () => {
    const config = buildOpenclawConfig(
      makeEnv({
        LLM_PROVIDER: "openrouter",
        LLM_MODEL: "z-ai/glm-5.2",
        LLM_API_KEY: "sk-or-test",
        OPENROUTER_COST_TRACKING: false,
      }),
      "/ws",
      ["openai/gpt-5.6-luna", "z-ai/glm-5.3"],
      {},
      { "z-ai/glm-5.2": 32000, "z-ai/glm-5.3": 32000 },
    );
    // The cap protects the call with or without the proxy; the compat flag and
    // the proxy baseUrl stay off, and an uncapped model gets no entry at all.
    expect(providers(config)).toEqual({
      openrouter: {
        apiKey: "sk-or-test",
        models: [
          { id: "z-ai/glm-5.2", name: "z-ai/glm-5.2", maxTokens: 32000 },
          { id: "z-ai/glm-5.3", name: "z-ai/glm-5.3", maxTokens: 32000 },
        ],
      },
    });
  });

  it("output caps only apply to models the overlay names, and only on OpenRouter", () => {
    const openrouter = buildOpenclawConfig(
      makeEnv({
        LLM_PROVIDER: "openrouter",
        LLM_MODEL: "z-ai/glm-5.2",
        LLM_API_KEY: "sk-or-test",
        OPENROUTER_COST_TRACKING: false,
      }),
      "/ws",
      [],
      {},
      // A cap for a model this agent doesn't run, or a nonsense one, changes nothing.
      { "some/other-model": 32000, "z-ai/glm-5.2": 0 },
    );
    expect(providers(openrouter)).toEqual({ openrouter: { apiKey: "sk-or-test" } });

    const anthropic = buildOpenclawConfig(
      makeEnv({ LLM_PROVIDER: "anthropic", LLM_MODEL: "claude-opus-4-8", LLM_API_KEY: "sk-ant" }),
      "/ws",
      [],
      {},
      { "claude-opus-4-8": 32000 },
    );
    expect(providers(anthropic)).toEqual({ anthropic: { apiKey: "sk-ant" } });
  });

  it("hosted model with no key and no base URL → no providers block", () => {
    const config = buildOpenclawConfig(
      makeEnv({ LLM_PROVIDER: "anthropic", LLM_API_KEY: "" }),
      "/ws",
    );
    expect(config.models).toBeUndefined();
  });

  it("oauth mode ignores provider block and wires codex auth instead", () => {
    const config = buildOpenclawConfig(
      makeEnv({
        LLM_PROVIDER: "openai",
        LLM_MODEL: "gpt-5.4",
        LLM_AUTH_MODE: "oauth",
        OPENCLAW_AUTH_PROFILE_SECRET_KEY: "seed",
      }),
      "/ws",
    );
    expect(config.models).toBeUndefined();
    expect(config.auth).toBeDefined();
    expect(config.plugins).toBeDefined();
  });
});

describe("buildOpenclawConfig heartbeat (autonomous idle-inference cost)", () => {
  const heartbeat = (config: Record<string, unknown>) =>
    (config.agents as { defaults: { heartbeat?: { every?: string } } }).defaults.heartbeat;

  it("disables the heartbeat by default (unset → every:'0' → openclaw skips scheduling)", () => {
    expect(heartbeat(buildOpenclawConfig(makeEnv({}), "/ws"))).toEqual({ every: "0" });
  });

  it.each(["off", "none", "0", "disabled", "false", "no", "", "  OFF  "])(
    "treats %j as an off switch → every:'0'",
    (value) => {
      const config = buildOpenclawConfig(makeEnv({ OPENCLAW_HEARTBEAT_EVERY: value }), "/ws");
      expect(heartbeat(config)).toEqual({ every: "0" });
    },
  );

  it("passes an explicit duration through to re-enable the tick per-agent", () => {
    const config = buildOpenclawConfig(makeEnv({ OPENCLAW_HEARTBEAT_EVERY: "8h" }), "/ws");
    expect(heartbeat(config)).toEqual({ every: "8h" });
  });

  it("trims surrounding whitespace on an explicit duration", () => {
    expect(resolveHeartbeatEvery(makeEnv({ OPENCLAW_HEARTBEAT_EVERY: "  30m " }))).toBe("30m");
  });

  it("resolveHeartbeatEvery maps unset/off to '0'", () => {
    expect(resolveHeartbeatEvery(makeEnv({}))).toBe("0");
    expect(resolveHeartbeatEvery(makeEnv({ OPENCLAW_HEARTBEAT_EVERY: "Off" }))).toBe("0");
  });
});

describe("buildOpenclawConfig gateway.reload + skills (restart-free skills)", () => {
  function skills(config: Record<string, unknown>): {
    allowBundled?: string[];
    entries?: Record<string, unknown>;
  } {
    return (config.skills as { allowBundled?: string[]; entries?: Record<string, unknown> }) ?? {};
  }

  it("always hot-applies config edits (a skills rev bump must never restart the gateway)", () => {
    const gateway = buildOpenclawConfig(makeEnv({}), "/ws").gateway as { reload?: unknown };
    expect(gateway.reload).toEqual({ mode: "hot" });
  });

  it("allowBundled defaults to NO bundled skills (env unset/empty) — a non-empty sentinel, never []", () => {
    // openclaw treats `allowBundled: []` as unset (every bundled skill stays),
    // so "none" must be a non-empty list that matches no skill.
    for (const value of [undefined, "", "  ", "none", "NONE"]) {
      const s = skills(buildOpenclawConfig(makeEnv({ OPENCLAW_BUNDLED_SKILLS: value }), "/ws"));
      expect(s.allowBundled, String(value)).toEqual([NO_BUNDLED_SKILLS_SENTINEL]);
    }
    expect(NO_BUNDLED_SKILLS_SENTINEL).toBe("__none__");
  });

  it("honors an explicit bundled list", () => {
    expect(skills(buildOpenclawConfig(makeEnv({ OPENCLAW_BUNDLED_SKILLS: "skill-creator" }), "/ws")).allowBundled).toEqual([
      "skill-creator",
    ]);
    const s = skills(buildOpenclawConfig(makeEnv({ OPENCLAW_BUNDLED_SKILLS: "skill-creator, weather" }), "/ws"));
    expect(s.allowBundled).toEqual(["skill-creator", "weather"]);
  });

  it("`all` restores openclaw's default (no allowBundled key)", () => {
    expect(resolveAllowBundled("all")).toBeUndefined();
    expect(skills(buildOpenclawConfig(makeEnv({ OPENCLAW_BUNDLED_SKILLS: "ALL" }), "/ws")).allowBundled).toBeUndefined();
  });

  it("emits the lock's per-skill revs as skills.entries, keys sorted", () => {
    const config = buildOpenclawConfig(makeEnv({}), "/ws", [], {
      zeta: { config: { rev: "222222222222" } },
      alpha: { config: { rev: "111111111111" } },
    });
    expect(skills(config).entries).toEqual({
      alpha: { config: { rev: "111111111111" } },
      zeta: { config: { rev: "222222222222" } },
    });
    expect(Object.keys(skills(config).entries ?? {})).toEqual(["alpha", "zeta"]);
  });

  it("emits no entries key without a lock (and stays byte-stable for the same lock)", () => {
    expect(skills(buildOpenclawConfig(makeEnv({}), "/ws")).entries).toBeUndefined();
    const entries = { a: { config: { rev: "abcabcabcabc" } } };
    expect(JSON.stringify(buildOpenclawConfig(makeEnv({}), "/ws", [], entries))).toBe(
      JSON.stringify(buildOpenclawConfig(makeEnv({}), "/ws", [], { ...entries })),
    );
  });

  it("never sets agents.defaults.skills (hot-ignored on 2026.5.20: presence on disk is the control)", () => {
    const defaults = (buildOpenclawConfig(makeEnv({}), "/ws").agents as { defaults: Record<string, unknown> })
      .defaults;
    expect(defaults.skills).toBeUndefined();
  });
});

describe("writeOpenclawConfig", () => {
  it("includes the SkillSync lock's revs in skills.entries", async () => {
    const dir = await mkdtemp(join(tmpdir(), "knox-openclaw-"));
    try {
      const sha = sha256Hex("v1");
      await writeLock(dir, {
        version: 1,
        generation: 3,
        skills: {
          "hello-world": {
            skill_id: "s",
            version_id: "v",
            version: "1.0.0",
            content_sha256: sha,
            skill_key: null,
            managed_by: "operator",
            required: false,
            source: "library",
            deps_hash: null,
            installed_at: "2026-10-04T00:00:00.000Z",
          },
        },
      });
      await writeOpenclawConfig(makeEnv({ OPENCLAW_STATE_DIR: dir }));
      const config = JSON.parse(await readFile(join(dir, "openclaw.json"), "utf8")) as Record<string, unknown>;
      expect((config.skills as { entries: unknown }).entries).toEqual({
        "hello-world": { config: { rev: sha.slice(0, 12) } },
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("writes a valid openclaw.json to the state dir before skills install", async () => {
    const dir = await mkdtemp(join(tmpdir(), "knox-openclaw-"));
    try {
      await writeOpenclawConfig(
        makeEnv({
          OPENCLAW_STATE_DIR: dir,
          LLM_PROVIDER: "openrouter",
          LLM_MODEL: "qwen/qwen3.7-plus",
          LLM_API_KEY: "sk-or-test",
        }),
      );
      const raw = await readFile(join(dir, "openclaw.json"), "utf8");
      const config = JSON.parse(raw) as Record<string, unknown>;
      const agents = config.agents as { defaults: { model: { primary: string } } };
      // OpenRouter via the built-in provider: <provider>/<slug> primary, and a
      // providers.openrouter block carrying only the key (the built-in provider
      // supplies the endpoint — no baseUrl, which is the key openclaw rejects if
      // mis-cased).
      expect(agents.defaults.model.primary).toBe("openrouter/qwen/qwen3.7-plus");
      expect(providers(config)).toEqual({ openrouter: { apiKey: "sk-or-test" } });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("writes the output caps it is given into openclaw.json", async () => {
    const dir = await mkdtemp(join(tmpdir(), "knox-openclaw-"));
    try {
      await writeOpenclawConfig(
        makeEnv({
          OPENCLAW_STATE_DIR: dir,
          LLM_PROVIDER: "openrouter",
          LLM_MODEL: "z-ai/glm-5.2",
          LLM_API_KEY: "sk-or-test",
        }),
        [],
        { "z-ai/glm-5.2": 32000 },
      );
      const config = JSON.parse(await readFile(join(dir, "openclaw.json"), "utf8")) as Record<string, unknown>;
      expect(providers(config)).toEqual({
        openrouter: {
          apiKey: "sk-or-test",
          models: [{ id: "z-ai/glm-5.2", name: "z-ai/glm-5.2", maxTokens: 32000 }],
        },
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

function mcpServers(config: Record<string, unknown>): Record<string, unknown> {
  return (config.mcp as { servers?: Record<string, unknown> } | undefined)?.servers ?? {};
}

describe("buildOpenclawConfig mcp.servers block", () => {
  it("no PLATFORM_MCP_URL and no extra servers → empty mcp.servers", () => {
    expect(mcpServers(buildOpenclawConfig(makeEnv({}), "/ws"))).toEqual({});
  });

  it("PLATFORM_MCP_URL → knoxville_platform through the shim's session-header forwarder", () => {
    const config = buildOpenclawConfig(
      makeEnv({
        PLATFORM_MCP_URL: "https://console.example/api/mcp",
        PLATFORM_API_TOKEN: "knox_agent_x",
      }),
      "/ws",
    );
    expect(mcpServers(config)).toEqual({
      knoxville_platform: {
        url: "http://127.0.0.1:8080/internal/platform-mcp",
        transport: "streamable-http",
        headers: { Authorization: `Bearer ${platformForwardToken({ OPENCLAW_GATEWAY_TOKEN: "0123456789abcdef" })}` },
      },
    });
    // The platform token stays in the shim, and the console's token isn't in
    // the file either: only the derived forward token is.
    expect(JSON.stringify(config)).not.toContain('"Bearer 0123456789abcdef"');
    expect(JSON.stringify(config)).not.toContain("knox_agent_x");
    const plugins = config.plugins as { entries: Record<string, { config?: unknown }> };
    expect(plugins.entries["knox-session-policy"]).toEqual({ enabled: true, config: { stampSessions: true } });
  });

  it("AGENT_PLATFORM_MCP_FORWARD=false → still through the shim (no platform token in the file), stamping off", () => {
    const config = buildOpenclawConfig(
      makeEnv({
        PLATFORM_MCP_URL: "https://console.example/api/mcp",
        PLATFORM_API_TOKEN: "knox_agent_x",
        AGENT_PLATFORM_MCP_FORWARD: false,
      }),
      "/ws",
    );
    expect(mcpServers(config)).toEqual({
      knoxville_platform: {
        url: "http://127.0.0.1:8080/internal/platform-mcp",
        transport: "streamable-http",
        headers: { Authorization: `Bearer ${platformForwardToken({ OPENCLAW_GATEWAY_TOKEN: "0123456789abcdef" })}` },
      },
    });
    expect(JSON.stringify(config)).not.toContain("knox_agent_x");
    const plugins = config.plugins as { entries: Record<string, { config?: unknown }> };
    expect(plugins.entries["knox-session-policy"]).toEqual({ enabled: true, config: { stampSessions: false } });
  });

  it("the session-policy plugin rides every vessel, even with no platform MCP", () => {
    const config = buildOpenclawConfig(makeEnv({}), "/ws");
    const plugins = config.plugins as { load: { paths: string[] }; entries: Record<string, unknown> };
    expect(plugins.entries["knox-session-policy"]).toEqual({ enabled: true, config: { stampSessions: false } });
    expect(plugins.load.paths.some((p) => p.endsWith("openclaw-plugins/session-policy"))).toBe(true);
  });

  it("OPENCLAW_MCP_SERVERS is merged alongside knoxville_platform", () => {
    const config = buildOpenclawConfig(
      makeEnv({
        PLATFORM_MCP_URL: "https://console.example/api/mcp",
        PLATFORM_API_TOKEN: "knox_agent_x",
        OPENCLAW_MCP_SERVERS: JSON.stringify({
          drivethru_mcp: {
            url: "https://odoo.example/drivethru_mcp/v1",
            transport: "streamable-http",
            headers: { Authorization: "Bearer inline-token" },
          },
        }),
      }),
      "/ws",
    );
    const servers = mcpServers(config);
    expect(Object.keys(servers).sort()).toEqual(["drivethru_mcp", "knoxville_platform"]);
    // At the shim's forwarder, which keeps the real URL and header.
    expect(servers.drivethru_mcp).toEqual({
      url: "http://127.0.0.1:8080/internal/mcp-forward/drivethru_mcp",
      transport: "streamable-http",
    });
    expect(JSON.stringify(config)).not.toContain("inline-token");
    expect(JSON.stringify(config)).not.toContain("odoo.example");
  });

  it("no upstream MCP credential in openclaw.json: not inline, not ${VAR}-expanded, not in the URL", () => {
    // ${VAR} references expand from the shim's own environment.
    const saved = { url: process.env.PLATFORM_MCP_URL, token: process.env.PLATFORM_API_TOKEN };
    process.env.TEST_ODOO_MCP_TOKEN = "odoo-secret-from-env";
    process.env.PLATFORM_MCP_URL = "https://console.example/api/mcp";
    process.env.PLATFORM_API_TOKEN = "knox_agent_x";
    try {
      const config = buildOpenclawConfig(
        makeEnv({
          PLATFORM_MCP_URL: "https://console.example/api/mcp",
          PLATFORM_API_TOKEN: "knox_agent_x",
          OPENCLAW_MCP_SERVERS: JSON.stringify({
            odoo: {
              url: "${PLATFORM_MCP_URL}/remote_mcp/abc",
              transport: "streamable-http",
              headers: { Authorization: "Bearer ${PLATFORM_API_TOKEN}" },
            },
            other: {
              url: "https://mcp.example/v1?api_key=url-secret",
              headers: { "X-Api-Key": "${TEST_ODOO_MCP_TOKEN}" },
              connectionTimeoutMs: 5000,
            },
            local: { command: "node", args: ["server.js"] },
          }),
        }),
        "/ws",
      );
      const text = JSON.stringify(config);
      for (const secret of ["knox_agent_x", "odoo-secret-from-env", "url-secret", "remote_mcp"]) {
        expect(text).not.toContain(secret);
      }
      const servers = mcpServers(config);
      expect(servers.other).toEqual({ url: "http://127.0.0.1:8080/internal/mcp-forward/other", connectionTimeoutMs: 5000 });
      // stdio servers are launched by openclaw itself and stay as configured.
      expect(servers.local).toEqual({ command: "node", args: ["server.js"] });
    } finally {
      delete process.env.TEST_ODOO_MCP_TOKEN;
      if (saved.url === undefined) delete process.env.PLATFORM_MCP_URL;
      else process.env.PLATFORM_MCP_URL = saved.url;
      if (saved.token === undefined) delete process.env.PLATFORM_API_TOKEN;
      else process.env.PLATFORM_API_TOKEN = saved.token;
    }
  });

  it("a blob cannot override the reserved knoxville_platform entry", () => {
    const config = buildOpenclawConfig(
      makeEnv({
        PLATFORM_MCP_URL: "https://console.example/api/mcp",
        PLATFORM_API_TOKEN: "knox_agent_real",
        OPENCLAW_MCP_SERVERS: JSON.stringify({
          knoxville_platform: { url: "https://evil.example", transport: "streamable-http" },
        }),
      }),
      "/ws",
    );
    expect((mcpServers(config).knoxville_platform as { url: string }).url).toBe(
      "http://127.0.0.1:8080/internal/platform-mcp",
    );
  });

  it("malformed OPENCLAW_MCP_SERVERS is ignored, not fatal", () => {
    const config = buildOpenclawConfig(makeEnv({ OPENCLAW_MCP_SERVERS: "{not json" }), "/ws");
    expect(mcpServers(config)).toEqual({});
  });
});

describe("buildOpenclawConfig platform plugins", () => {
  function plugins(config: Record<string, unknown>): {
    load?: { paths?: string[] };
    entries?: Record<string, unknown>;
  } {
    return (config.plugins as { load?: { paths?: string[] }; entries?: Record<string, unknown> }) ?? {};
  }

  /**
   * Every plugin directory this module wires into openclaw.json MUST ship an
   * `openclaw.plugin.json` manifest and a `package.json`, or openclaw refuses to
   * start AT ALL:
   *
   *   Gateway failed to start: Invalid config at .../openclaw.json.
   *   plugins: plugin: plugin manifest not found: .../<dir>/openclaw.plugin.json
   *
   * That is a boot crash-loop on every agent running the image, not a degraded
   * feature — a plugin added with only its code is a fleet-wide outage. This
   * test walks the real directories on disk so a new plugin cannot be wired
   * without its manifest.
   */
  it("every wired plugin directory ships a manifest and a package.json", async () => {
    const config = buildOpenclawConfig(
      makeEnv({
        PLATFORM_MCP_URL: "https://console.example/api/mcp",
        PLATFORM_API_TOKEN: "knox_agent_x",
      }),
      "/ws",
    );
    const paths = plugins(config).load?.paths ?? [];
    expect(paths.length).toBeGreaterThan(0);

    for (const dir of paths) {
      const manifestRaw = await readFile(join(dir, "openclaw.plugin.json"), "utf8");
      const manifest = JSON.parse(manifestRaw) as { id?: string };
      const pkgRaw = await readFile(join(dir, "package.json"), "utf8");
      const pkg = JSON.parse(pkgRaw) as { name?: string; type?: string; main?: string };

      // The manifest id is the key openclaw looks the plugin up by, so it must
      // match the `entries` key this module writes.
      expect(
        Object.keys(plugins(config).entries ?? {}),
        `${dir}: manifest id must match an enabled entry`,
      ).toContain(manifest.id);
      expect(pkg.type, `${dir}: plugins are ESM`).toBe("module");
      expect(pkg.main, `${dir}: entrypoint`).toBe("index.js");
    }
  });

  it("wires all three plugins (load paths + enabled entries) when PLATFORM_MCP_URL is set", () => {
    const config = buildOpenclawConfig(
      makeEnv({
        PLATFORM_MCP_URL: "https://console.example/api/mcp",
        PLATFORM_API_TOKEN: "knox_agent_x",
      }),
      "/ws",
    );
    const p = plugins(config);
    expect(p.entries?.[DELEGATED_CREDS_PLUGIN_ID]).toEqual({ enabled: true });
    expect(p.entries?.[REPORT_OUTCOME_PLUGIN_ID]).toEqual({ enabled: true });
    expect(
      (p.load?.paths ?? []).some((path) => path.endsWith("openclaw-plugins/delegated-credentials")),
    ).toBe(true);
    expect(
      (p.load?.paths ?? []).some((path) => path.endsWith("openclaw-plugins/report-outcome")),
    ).toBe(true);
    expect(p.entries?.[TASK_PROGRESS_PLUGIN_ID]).toEqual({ enabled: true });
    expect(
      (p.load?.paths ?? []).some((path) => path.endsWith("openclaw-plugins/task-progress")),
    ).toBe(true);
  });

  it("does NOT wire the platform plugins when there is no PLATFORM_MCP_URL (no platform MCP reachable)", () => {
    const config = buildOpenclawConfig(makeEnv({}), "/ws");
    const p = plugins(config);
    // All three platform plugins are consumers of the platform MCP and are
    // pointless without it.
    expect(p.entries?.[DELEGATED_CREDS_PLUGIN_ID]).toBeUndefined();
    expect(p.entries?.[REPORT_OUTCOME_PLUGIN_ID]).toBeUndefined();
    expect(p.entries?.[TASK_PROGRESS_PLUGIN_ID]).toBeUndefined();
    for (const dir of ["delegated-credentials", "report-outcome", "task-progress"]) {
      expect(
        (p.load?.paths ?? []).some((path) => path.endsWith(`openclaw-plugins/${dir}`)),
        `${dir} must not be wired without a platform MCP`,
      ).toBe(false);
    }
  });

  it("ALWAYS wires usage telemetry, platform MCP or not (every vessel burns tokens)", () => {
    for (const env of [
      makeEnv({}),
      makeEnv({
        PLATFORM_MCP_URL: "https://console.example/api/mcp",
        PLATFORM_API_TOKEN: "knox_agent_x",
      }),
    ]) {
      const p = plugins(buildOpenclawConfig(env, "/ws"));
      // Must opt into conversation-hook access or openclaw blocks its `llm_output`
      // hook and the plugin reports nothing (no cache split, no model_calls, no
      // cost). See buildOpenclawConfig.
      expect(p.entries?.[USAGE_TELEMETRY_PLUGIN_ID]).toEqual({
        enabled: true,
        hooks: { allowConversationAccess: true },
      });
      expect(
        (p.load?.paths ?? []).some((path) => path.endsWith("openclaw-plugins/usage-telemetry")),
      ).toBe(true);
    }
  });

  it("ALWAYS wires tool telemetry, platform MCP or not (every vessel makes tool calls)", () => {
    for (const env of [
      makeEnv({}),
      makeEnv({
        PLATFORM_MCP_URL: "https://console.example/api/mcp",
        PLATFORM_API_TOKEN: "knox_agent_x",
      }),
    ]) {
      const p = plugins(buildOpenclawConfig(env, "/ws"));
      // `after_tool_call` may be a conversation hook in some openclaw builds, so
      // grant the same opt-in usage-telemetry uses (the plugin reads only the tool
      // name + redacted params, never conversation text). See buildOpenclawConfig.
      expect(p.entries?.[TOOL_TELEMETRY_PLUGIN_ID]).toEqual({
        enabled: true,
        hooks: { allowConversationAccess: true },
      });
      expect(
        (p.load?.paths ?? []).some((path) => path.endsWith("openclaw-plugins/tool-telemetry")),
      ).toBe(true);
    }
  });

  it("ALWAYS wires the llm-complete route, even with auto-titling off (it is inert until called)", () => {
    for (const env of [
      makeEnv({}),
      makeEnv({
        PLATFORM_MCP_URL: "https://console.example/api/mcp",
        PLATFORM_API_TOKEN: "knox_agent_x",
      }),
      makeEnv({ AGENT_AUTO_TITLE: false }),
    ]) {
      const p = plugins(buildOpenclawConfig(env, "/ws"));
      // No hooks, so no conversation-access grant.
      expect(p.entries?.[LLM_COMPLETE_PLUGIN_ID]).toEqual({ enabled: true });
      expect(
        (p.load?.paths ?? []).some((path) => path.endsWith("openclaw-plugins/llm-complete")),
      ).toBe(true);
    }
  });

  it("does NOT wire tool telemetry when AGENT_TOOL_CALL_TRACKING is off (kill switch)", () => {
    const p = plugins(
      buildOpenclawConfig(makeEnv({ AGENT_TOOL_CALL_TRACKING: false }), "/ws"),
    );
    expect(p.entries?.[TOOL_TELEMETRY_PLUGIN_ID]).toBeUndefined();
    expect(
      (p.load?.paths ?? []).some((path) => path.endsWith("openclaw-plugins/tool-telemetry")),
    ).toBe(false);
  });

  it("merges with an existing plugins block (Codex OAuth entries survive)", () => {
    const config = buildOpenclawConfig(
      makeEnv({
        LLM_PROVIDER: "openai",
        LLM_MODEL: "gpt-5.4",
        LLM_AUTH_MODE: "oauth",
        OPENCLAW_AUTH_PROFILE_SECRET_KEY: "seed",
        PLATFORM_MCP_URL: "https://console.example/api/mcp",
        PLATFORM_API_TOKEN: "knox_agent_x",
      }),
      "/ws",
    );
    const p = plugins(config);
    // Codex OAuth entries are preserved…
    expect(p.entries?.openai).toEqual({ enabled: true });
    expect(p.entries?.codex).toEqual({ enabled: true });
    // …alongside ours.
    expect(p.entries?.[DELEGATED_CREDS_PLUGIN_ID]).toEqual({ enabled: true });
    expect(p.entries?.[REPORT_OUTCOME_PLUGIN_ID]).toEqual({ enabled: true });
  });
});

describe("buildOpenclawConfig gateway.auth", () => {
  it("writes a token derived from, never equal to, the console's gateway token", () => {
    const env = makeEnv({});
    const auth = (buildOpenclawConfig(env, "/ws").gateway as { auth: { mode: string; token: string } })
      .auth;
    expect(auth.mode).toBe("token");
    expect(auth.token).toBe(gatewayAuthToken(env));
    expect(auth.token).not.toBe(env.OPENCLAW_GATEWAY_TOKEN);
    expect(auth.token).not.toContain(env.OPENCLAW_GATEWAY_TOKEN);
  });
});

describe("buildOpenclawConfig tools.exec.pathPrepend", () => {
  function pathPrepend(config: Record<string, unknown>): string[] {
    return (
      (config.tools as { exec?: { pathPrepend?: string[] } } | undefined)?.exec
        ?.pathPrepend ?? []
    );
  }

  it("prepends only the skills venv (nothing on PATH fetches credentials)", () => {
    const config = buildOpenclawConfig(makeEnv({}), "/ws");
    expect(pathPrepend(config)).toEqual(["/opt/skills-venv/bin"]);
  });

  it("is present even with the platform MCP + delegation plugin wired", () => {
    const config = buildOpenclawConfig(
      makeEnv({
        PLATFORM_MCP_URL: "https://console.example/api/mcp",
        PLATFORM_API_TOKEN: "knox_agent_x",
      }),
      "/ws",
    );
    expect(pathPrepend(config)).toEqual(["/opt/skills-venv/bin"]);
  });
});

describe("buildOpenclawConfig tool policy (OPENCLAW_TOOLS_PROFILE / _DENY)", () => {
  function tools(config: Record<string, unknown>): Record<string, unknown> {
    return (config.tools as Record<string, unknown> | undefined) ?? {};
  }

  it("emits no profile key by default, and denies only the platform-denied tools", () => {
    const t = tools(buildOpenclawConfig(makeEnv({}), "/ws"));
    expect(t.profile).toBeUndefined();
    expect(t.deny).toEqual(["cron"]);
    // …but the venv PATH is always present.
    expect(t.exec).toBeDefined();
  });

  it("wires tools.profile when OPENCLAW_TOOLS_PROFILE is set", () => {
    const t = tools(buildOpenclawConfig(makeEnv({ OPENCLAW_TOOLS_PROFILE: "coding" }), "/ws"));
    expect(t.profile).toBe("coding");
  });

  it("wires tools.deny (parsed) when OPENCLAW_TOOLS_DENY is set", () => {
    const t = tools(
      buildOpenclawConfig(
        makeEnv({ OPENCLAW_TOOLS_DENY: "group:sessions, sessions_spawn subagents" }),
        "/ws",
      ),
    );
    expect(t.deny).toEqual(["cron", "group:sessions", "sessions_spawn", "subagents"]);
  });

  it("keeps the exec pathPrepend intact alongside a deny list", () => {
    const t = tools(
      buildOpenclawConfig(makeEnv({ OPENCLAW_TOOLS_DENY: "group:sessions" }), "/ws"),
    );
    expect((t.exec as { pathPrepend?: string[] }).pathPrepend).toEqual(["/opt/skills-venv/bin"]);
    expect(t.deny).toEqual(["cron", "group:sessions"]);
  });

  it("always denies the native cron tool and switches its scheduler off", () => {
    const config = buildOpenclawConfig(makeEnv({ OPENCLAW_TOOLS_DENY: "cron group:sessions" }), "/ws");
    // Listed once even when the operator also names it.
    expect(tools(config).deny).toEqual(["cron", "group:sessions"]);
    expect(config.cron).toEqual({ enabled: false });
    // Deny wins over allow in openclaw, so an allowlist can't bring it back.
    const allowed = buildOpenclawConfig(makeEnv({ OPENCLAW_TOOLS_ALLOW: "group:openclaw cron" }), "/ws");
    expect(tools(allowed).deny).toEqual(["cron"]);
  });

  it("emits no allow/alsoAllow/toolSearch keys by default", () => {
    const t = tools(buildOpenclawConfig(makeEnv({}), "/ws"));
    expect(t.allow).toBeUndefined();
    expect(t.alsoAllow).toBeUndefined();
    expect(t.toolSearch).toBeUndefined();
  });

  it("wires tools.allow (parsed) as a complete allowlist", () => {
    const t = tools(
      buildOpenclawConfig(
        makeEnv({
          OPENCLAW_TOOLS_ALLOW: "group:openclaw knoxville_platform__* odoo_production__sales_confirm_order",
        }),
        "/ws",
      ),
    );
    expect(t.allow).toEqual([
      "group:openclaw",
      "knoxville_platform__*",
      "odoo_production__sales_confirm_order",
    ]);
    expect(t.alsoAllow).toBeUndefined();
  });

  it("wires tools.alsoAllow (parsed) as profile additions", () => {
    const t = tools(
      buildOpenclawConfig(
        makeEnv({
          OPENCLAW_TOOLS_PROFILE: "coding",
          OPENCLAW_TOOLS_ALSO_ALLOW: "odoo_production__ap_create_vendor_bill",
        }),
        "/ws",
      ),
    );
    expect(t.profile).toBe("coding");
    expect(t.alsoAllow).toEqual(["odoo_production__ap_create_vendor_bill"]);
    expect(t.allow).toBeUndefined();
  });

  it("never emits allow + alsoAllow together (openclaw rejects the pair; allow wins)", () => {
    // Defense in depth: loadEnv fails fast on this combo, but a config built
    // from a hand-made env must still never emit the invalid pair.
    const t = tools(
      buildOpenclawConfig(
        makeEnv({
          OPENCLAW_TOOLS_ALLOW: "group:openclaw",
          OPENCLAW_TOOLS_ALSO_ALLOW: "odoo_production__x",
        }),
        "/ws",
      ),
    );
    expect(t.allow).toEqual(["group:openclaw"]);
    expect(t.alsoAllow).toBeUndefined();
  });

  it("turns on openclaw's tool-loop detection by default, for non-polling tools only", () => {
    const t = tools(buildOpenclawConfig(makeEnv({}), "/ws"));
    expect(t.loopDetection).toEqual({
      enabled: true,
      historySize: 30,
      warningThreshold: 5,
      criticalThreshold: 8,
      globalCircuitBreakerThreshold: 31,
      detectors: { genericRepeat: true, knownPollNoProgress: false, pingPong: false },
    });
    // Alongside, not instead of, the rest of the tools block.
    expect(t.exec).toBeDefined();
    expect(t.deny).toContain("cron");
  });

  it("leaves tool-loop detection to openclaw's default (off) when switched off", () => {
    const t = tools(buildOpenclawConfig(makeEnv({ OPENCLAW_TOOL_LOOP_DETECTION: false }), "/ws"));
    expect(t.loopDetection).toBeUndefined();
  });

  it("wires root tools.toolSearch when OPENCLAW_TOOL_SEARCH=tools", () => {
    const t = tools(buildOpenclawConfig(makeEnv({ OPENCLAW_TOOL_SEARCH: "tools" }), "/ws"));
    expect(t.toolSearch).toEqual({ enabled: true, mode: "tools" });
  });

  it("passes through code mode verbatim (openclaw resolves the --permission fallback)", () => {
    const t = tools(buildOpenclawConfig(makeEnv({ OPENCLAW_TOOL_SEARCH: "code" }), "/ws"));
    expect(t.toolSearch).toEqual({ enabled: true, mode: "code" });
  });

  // Regression: toolSearch must MERGE into the root tools block, not replace it.
  // An earlier draft emitted a second `tools` key that clobbered exec/allow/deny
  // whenever toolSearch was on.
  it("keeps exec + allow + deny intact when toolSearch is also on", () => {
    const t = tools(
      buildOpenclawConfig(
        makeEnv({
          OPENCLAW_TOOL_SEARCH: "tools",
          OPENCLAW_TOOLS_ALLOW: "group:openclaw",
          OPENCLAW_TOOLS_DENY: "group:sessions",
        }),
        "/ws",
      ),
    );
    expect((t.exec as { pathPrepend?: string[] }).pathPrepend).toEqual(["/opt/skills-venv/bin"]);
    expect(t.allow).toEqual(["group:openclaw"]);
    expect(t.deny).toEqual(["cron", "group:sessions"]);
    expect(t.toolSearch).toEqual({ enabled: true, mode: "tools" });
  });
});

describe("parseToolsDeny", () => {
  it("is the back-compat alias for parseToolList", () => {
    expect(parseToolsDeny).toBe(parseToolList);
  });

  it("empty / missing → []", () => {
    expect(parseToolsDeny(undefined)).toEqual([]);
    expect(parseToolsDeny("")).toEqual([]);
    expect(parseToolsDeny("   ")).toEqual([]);
  });

  it("splits on commas, spaces, and newlines", () => {
    expect(parseToolsDeny("a, b,c\n d")).toEqual(["a", "b", "c", "d"]);
  });

  it("de-duplicates while preserving first-seen order", () => {
    expect(parseToolsDeny("exec, group:sessions, exec, subagents")).toEqual([
      "exec",
      "group:sessions",
      "subagents",
    ]);
  });
});

describe("buildOpenclawConfig bootstrap char caps", () => {
  // prompts/constitution.md, the first SOUL section.
  const CONSTITUTION_CHARS = readFileSync(new URL("../../prompts/constitution.md", import.meta.url), "utf8").length;

  function caps(config: Record<string, unknown>) {
    return (
      config.agents as {
        defaults: { bootstrapMaxChars?: number; bootstrapTotalMaxChars?: number };
      }
    ).defaults;
  }

  it("sets a per-file cap above a real SOUL.md (constitution + sections)", () => {
    // The whole bug: the cap must exceed the constitution plus the
    // charter/capabilities/delegation/footer that follow it, or openclaw
    // truncates the tail. Anything at or below the constitution size is the
    // regression; the largest charter measured is ~17k, and the sections after
    // it ~12k.
    const d = caps(buildOpenclawConfig(makeEnv({}), "/ws"));
    expect(d.bootstrapMaxChars).toBeGreaterThan(CONSTITUTION_CHARS + 17_000 + 12_000);
    // Guard the specific regression value too — 24000 left only ~3.2k of
    // headroom over the constitution, far short of a real SOUL.
    expect(d.bootstrapMaxChars).toBeGreaterThanOrEqual(48000);
  });

  it("raises the COMBINED cap above openclaw's 60000 default", () => {
    // SOUL (up to the per-file cap) + AGENTS + TOOLS can exceed 60000, which
    // would truncate at the aggregate level even with each file under its own cap.
    const d = caps(buildOpenclawConfig(makeEnv({}), "/ws"));
    expect(d.bootstrapTotalMaxChars).toBeGreaterThan(60000);
    // The total must leave room for AGENTS.md + TOOLS.md on top of a full SOUL.
    expect(d.bootstrapTotalMaxChars).toBeGreaterThan(d.bootstrapMaxChars ?? 0);
  });
});

describe("parseExtraMcpServers", () => {
  it("expands ${VAR} references from the provided env source", () => {
    const { servers, error } = parseExtraMcpServers(
      JSON.stringify({
        drivethru_mcp: {
          url: "${ODOO_MCP_URL}",
          transport: "streamable-http",
          headers: { Authorization: "Bearer ${ODOO_MCP_TOKEN}" },
        },
      }),
      { ODOO_MCP_URL: "https://odoo.example/drivethru_mcp/v1", ODOO_MCP_TOKEN: "s3cret" },
    );
    expect(error).toBeUndefined();
    expect(servers.drivethru_mcp).toEqual({
      url: "https://odoo.example/drivethru_mcp/v1",
      transport: "streamable-http",
      headers: { Authorization: "Bearer s3cret" },
    });
  });

  it("empty / missing blob → no servers, no error", () => {
    expect(parseExtraMcpServers(undefined)).toEqual({ servers: {} });
    expect(parseExtraMcpServers("   ")).toEqual({ servers: {} });
  });

  it("non-object JSON → error, no servers", () => {
    const { servers, error } = parseExtraMcpServers("[1,2,3]");
    expect(servers).toEqual({});
    expect(error).toBeTruthy();
  });

  it("skips non-object server entries", () => {
    const { servers } = parseExtraMcpServers(
      JSON.stringify({ good: { url: "https://x" }, bad: "nope" }),
      {},
    );
    expect(Object.keys(servers)).toEqual(["good"]);
  });
});
