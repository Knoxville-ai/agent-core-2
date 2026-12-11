import { createServer, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it } from "vitest";

import {
  applyReasoningEffort,
  costProxyBaseUrl,
  costTrackingEnabled,
  prepareChatBody,
  resolveReasoningEffort,
  resolveUpstreamBase,
  startCostProxy,
  upstreamTarget,
} from "./cost-proxy.js";
import { taskReasoningEfforts } from "./reasoning-effort.js";
import { UsageAccumulator } from "./usage-telemetry.js";
import type { AgentEnv } from "../env.js";
import { taskToolFilter } from "./task-tools.js";

const env = (over: Partial<AgentEnv> = {}): AgentEnv =>
  ({
    LLM_PROVIDER: "openrouter",
    LLM_BASE_URL: undefined,
    OPENROUTER_COST_TRACKING: true,
    OPENROUTER_COST_PROXY_PORT: 18790,
    OPENROUTER_UPSTREAM_URL: undefined,
    ...over,
  }) as AgentEnv;

describe("costTrackingEnabled", () => {
  it("is on for OpenRouter with the flag set", () => {
    expect(costTrackingEnabled(env())).toBe(true);
  });

  it("is off for a non-OpenRouter provider (nothing to intercept)", () => {
    expect(costTrackingEnabled(env({ LLM_PROVIDER: "anthropic" }))).toBe(false);
    expect(costTrackingEnabled(env({ LLM_PROVIDER: "ollama" }))).toBe(false);
  });

  it("is off when the kill switch is set", () => {
    expect(costTrackingEnabled(env({ OPENROUTER_COST_TRACKING: false }))).toBe(false);
  });

  it("matches provider case-insensitively", () => {
    expect(costTrackingEnabled(env({ LLM_PROVIDER: "OpenRouter" }))).toBe(true);
  });
});

describe("costProxyBaseUrl", () => {
  it("is a loopback URL on the configured port", () => {
    expect(costProxyBaseUrl(env({ OPENROUTER_COST_PROXY_PORT: 9999 }))).toBe(
      "http://127.0.0.1:9999/api/v1",
    );
  });
});

describe("resolveUpstreamBase", () => {
  it("defaults to the public OpenRouter API", () => {
    expect(resolveUpstreamBase(env())).toBe("https://openrouter.ai/api/v1");
  });

  it("honors an explicit upstream override, then LLM_BASE_URL", () => {
    expect(
      resolveUpstreamBase(env({ OPENROUTER_UPSTREAM_URL: "https://gw.example/api/v1" })),
    ).toBe("https://gw.example/api/v1");
    expect(resolveUpstreamBase(env({ LLM_BASE_URL: "https://eu.openrouter.ai/api/v1/" }))).toBe(
      "https://eu.openrouter.ai/api/v1",
    );
  });
});

describe("upstreamTarget", () => {
  const base = "https://openrouter.ai/api/v1";

  it("maps a path openclaw composed WITH the /api/v1 prefix", () => {
    expect(upstreamTarget(base, "/api/v1/chat/completions")).toBe(
      "https://openrouter.ai/api/v1/chat/completions",
    );
  });

  it("maps a path openclaw composed WITHOUT the prefix", () => {
    expect(upstreamTarget(base, "/chat/completions")).toBe(
      "https://openrouter.ai/api/v1/chat/completions",
    );
  });

  it("strips a bare /v1 prefix too", () => {
    expect(upstreamTarget(base, "/v1/models")).toBe("https://openrouter.ai/api/v1/models");
  });

  it("preserves the query string", () => {
    expect(upstreamTarget(base, "/api/v1/generation?id=gen-abc")).toBe(
      "https://openrouter.ai/api/v1/generation?id=gen-abc",
    );
  });

  it("does not double-strip a path that merely contains v1 later", () => {
    expect(upstreamTarget(base, "/chat/v1beta/completions")).toBe(
      "https://openrouter.ai/api/v1/chat/v1beta/completions",
    );
  });
});

describe("prepareChatBody", () => {
  const run = (obj: unknown) => {
    const { body, sessionCacheKey, requestKeys } = prepareChatBody(
      Buffer.from(JSON.stringify(obj)),
    );
    return { parsed: JSON.parse(body.toString("utf8")), sessionCacheKey, requestKeys };
  };

  it("adds usage.include=true so OpenRouter returns per-request cost", () => {
    const { parsed } = run({ model: "qwen/qwen3.7-plus", messages: [], stream: true });
    expect(parsed.usage).toEqual({ include: true });
  });

  it("extracts prompt_cache_key as the session the cost is attributed to", () => {
    const { sessionCacheKey } = run({ messages: [], prompt_cache_key: "task:abc-123" });
    expect(sessionCacheKey).toBe("task:abc-123");
  });

  it("falls back to the `user` field when prompt_cache_key is absent", () => {
    const { sessionCacheKey } = run({ messages: [], user: "task:xyz" });
    expect(sessionCacheKey).toBe("task:xyz");
  });

  it("returns a null session key when neither prompt_cache_key nor user is set", () => {
    expect(run({ messages: [] }).sessionCacheKey).toBeNull();
  });

  it("reports the request's top-level field names (diagnostic)", () => {
    const { requestKeys } = run({ model: "m", messages: [], stream: true });
    expect(requestKeys).toEqual(expect.arrayContaining(["model", "messages", "stream"]));
  });

  it("preserves every other field of the request untouched", () => {
    const body = {
      model: "qwen/qwen3.7-plus",
      messages: [{ role: "user", content: "hi" }],
      stream: true,
      stream_options: { include_usage: true },
      temperature: 0.2,
      prompt_cache_key: "webchat:conv-1",
    };
    const { parsed } = run(body);
    expect(parsed).toEqual({ ...body, usage: { include: true } });
  });

  it("merges into an existing usage object rather than clobbering it", () => {
    const { parsed } = run({ messages: [], usage: { foo: 1 } });
    expect(parsed.usage).toEqual({ foo: 1, include: true });
  });

  it("forwards a non-JSON-object body UNCHANGED with a null session key", () => {
    for (const raw of ["not json", "[1,2,3]", '"a string"']) {
      const { body, sessionCacheKey, outputLowered } = prepareChatBody(Buffer.from(raw), 32_000);
      expect(body.toString("utf8")).toBe(raw); // untouched
      expect(sessionCacheKey).toBeNull();
      expect(outputLowered).toBeNull();
    }
  });

  describe("prompt caching", () => {
    const send = (obj: Record<string, unknown>, retention?: "short" | "long" | "none") => {
      const { body, cacheAdded } = prepareChatBody(Buffer.from(JSON.stringify(obj)), undefined, retention);
      return { parsed: JSON.parse(body.toString("utf8")) as Record<string, unknown>, cacheAdded };
    };
    const claude = {
      model: "anthropic/claude-sonnet-5.5",
      messages: [{ role: "system", content: "You are an agent." }, { role: "user", content: "hi" }],
      tools: [{ type: "function", function: { name: "t", parameters: {} } }],
      stream: true,
    };

    it("caches a Claude call by default (5 minutes)", () => {
      const { parsed, cacheAdded } = send(claude);
      expect(parsed.cache_control).toEqual({ type: "ephemeral" });
      expect(cacheAdded).toBe(true);
      expect(parsed.messages).toEqual(claude.messages); // nothing else touched
    });

    it("uses the 1 hour cache for long retention, and none for none", () => {
      expect(send(claude, "long").parsed.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
      const off = send(claude, "none");
      expect(off.parsed).not.toHaveProperty("cache_control");
      expect(off.cacheAdded).toBe(false);
    });

    it("leaves models that cache on their own alone", () => {
      for (const model of ["openai/gpt-5.6-luna", "z-ai/glm-5.3", "qwen/qwen3.7-plus", "google/gemini-3-pro"]) {
        expect(send({ ...claude, model }).parsed).not.toHaveProperty("cache_control");
      }
    });

    it("accepts the ~anthropic alias form", () => {
      expect(send({ ...claude, model: "~anthropic/claude-sonnet-latest" }).cacheAdded).toBe(true);
    });

    it("leaves a request that marks its own cache breakpoints alone", () => {
      const marked = {
        ...claude,
        messages: [
          {
            role: "system",
            content: [{ type: "text", text: "You are an agent.", cache_control: { type: "ephemeral" } }],
          },
          { role: "user", content: "hi" },
        ],
      };
      expect(send(marked).parsed).not.toHaveProperty("cache_control");
      const top = send({ ...claude, cache_control: { type: "ephemeral", ttl: "1h" } });
      expect(top.parsed.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
      expect(top.cacheAdded).toBe(false);
    });
  });

  describe("reasoning effort", () => {
    const base = {
      model: "anthropic/claude-sonnet-5.5",
      prompt_cache_key: "sess-1",
      messages: [{ role: "user", content: "hi" }],
      stream: true,
    };
    const send = (
      obj: Record<string, unknown>,
      choice: { effort: "low" | "medium" | "high" | "xhigh" | "max"; override: boolean } | null,
    ) => {
      let seen: string | null | undefined;
      const { body, reasoningApplied } = prepareChatBody(
        Buffer.from(JSON.stringify(obj)),
        undefined,
        "none",
        (sessionId) => {
          seen = sessionId;
          return choice;
        },
      );
      return { parsed: JSON.parse(body.toString("utf8")) as Record<string, unknown>, reasoningApplied, seen };
    };

    afterEach(() => {
      taskReasoningEfforts.clear("task:t1");
    });

    it("leaves the request alone when no effort is configured", () => {
      const { parsed, reasoningApplied } = send(base, null);
      expect(parsed).not.toHaveProperty("reasoning");
      expect(reasoningApplied).toBeNull();
      const plain = prepareChatBody(Buffer.from(JSON.stringify(base)), undefined, "none");
      expect(JSON.parse(plain.body.toString("utf8"))).not.toHaveProperty("reasoning");
    });

    it("fills in the agent-wide effort, looked up by the request's session id", () => {
      const { parsed, reasoningApplied, seen } = send(base, { effort: "low", override: false });
      expect(parsed.reasoning).toEqual({ effort: "low" });
      expect(reasoningApplied).toBe("low");
      expect(seen).toBe("sess-1");
      expect(parsed.messages).toEqual(base.messages);
    });

    it("does not replace an effort, budget or opt-out the request already has", () => {
      for (const reasoning of [{ effort: "high" }, { max_tokens: 4000 }, { enabled: false }]) {
        const { parsed, reasoningApplied } = send({ ...base, reasoning }, { effort: "low", override: false });
        expect(parsed.reasoning).toEqual(reasoning);
        expect(reasoningApplied).toBeNull();
      }
      const legacy = send({ ...base, reasoning_effort: "high" }, { effort: "low", override: false });
      expect(legacy.parsed.reasoning_effort).toBe("high");
      expect(legacy.parsed).not.toHaveProperty("reasoning");
    });

    it("replaces openclaw's automatic effort \"none\" (thinking=off) with the agent default", () => {
      const { parsed, reasoningApplied } = send({ ...base, reasoning: { effort: "none" } }, { effort: "low", override: false });
      expect(parsed.reasoning).toEqual({ effort: "low" });
      expect(reasoningApplied).toBe("low");
      const legacy = send({ ...base, reasoning_effort: "none" }, { effort: "low", override: false });
      expect(legacy.parsed.reasoning).toEqual({ effort: "low" });
      expect(legacy.parsed).not.toHaveProperty("reasoning_effort");
      // A deliberate opt-out or budget alongside "none" still stands.
      for (const reasoning of [{ effort: "none", enabled: false }, { effort: "none", max_tokens: 0 }]) {
        expect(send({ ...base, reasoning }, { effort: "low", override: false }).parsed.reasoning).toEqual(reasoning);
      }
    });

    it("reports the effort openclaw asked for and the one forwarded", () => {
      const raw = Buffer.from(JSON.stringify({ ...base, reasoning: { effort: "none" } }));
      const out = prepareChatBody(raw, undefined, "none", () => ({ effort: "medium", override: false }));
      expect(out.effortRequested).toBe("none");
      expect(out.effortSent).toBe("medium");
      const plain = prepareChatBody(Buffer.from(JSON.stringify(base)), undefined, "none");
      expect(plain.effortRequested).toBeNull();
      expect(plain.effortSent).toBeNull();
    });

    it("keeps other reasoning fields when filling in", () => {
      const { parsed } = send({ ...base, reasoning: { exclude: true } }, { effort: "medium", override: false });
      expect(parsed.reasoning).toEqual({ exclude: true, effort: "medium" });
    });

    it("lets a task's effort replace whatever the request carries", () => {
      const { parsed, reasoningApplied } = send(
        { ...base, reasoning: { effort: "high", max_tokens: 9000, enabled: true, exclude: true }, reasoning_effort: "high" },
        { effort: "low", override: true },
      );
      expect(parsed.reasoning).toEqual({ effort: "low", exclude: true });
      expect(parsed).not.toHaveProperty("reasoning_effort");
      expect(reasoningApplied).toBe("low");
    });

    it("applyReasoningEffort is a no-op without a choice", () => {
      const obj: Record<string, unknown> = { model: "x" };
      expect(applyReasoningEffort(obj, null)).toBe(false);
      expect(obj).toEqual({ model: "x" });
    });

    it("prefers a running task's bound effort over the agent default", () => {
      expect(resolveReasoningEffort("sess-1", undefined)).toBeNull();
      expect(resolveReasoningEffort("sess-1", "medium")).toEqual({ effort: "medium", override: false });
      taskReasoningEfforts.set("task:t1", "low");
      taskReasoningEfforts.bind("task:t1", "sess-1");
      expect(resolveReasoningEffort("sess-1", "medium")).toEqual({ effort: "low", override: true });
      expect(resolveReasoningEffort("sess-2", "medium")).toEqual({ effort: "medium", override: false });
      expect(resolveReasoningEffort(null, undefined)).toBeNull();
    });
  });

  describe("output limit", () => {
    const send = (obj: Record<string, unknown>, cap?: number) => {
      const { body, outputLowered } = prepareChatBody(Buffer.from(JSON.stringify(obj)), cap);
      return { parsed: JSON.parse(body.toString("utf8")) as Record<string, unknown>, outputLowered };
    };

    it("lowers a max_completion_tokens above the cap and reports it", () => {
      // The call that failed: GLM's listed 943,718 left ~105k of a 1M window.
      const { parsed, outputLowered } = send(
        { model: "z-ai/glm-5.2", messages: [], max_completion_tokens: 943_718 },
        32_000,
      );
      expect(parsed.max_completion_tokens).toBe(32_000);
      expect(outputLowered).toEqual({ model: "z-ai/glm-5.2", from: 943_718, to: 32_000 });
    });

    it("lowers max_tokens the same way", () => {
      const { parsed, outputLowered } = send({ model: "m", messages: [], max_tokens: 200_000 }, 32_000);
      expect(parsed.max_tokens).toBe(32_000);
      expect(outputLowered).toEqual({ model: "m", from: 200_000, to: 32_000 });
    });

    it("leaves a limit at or below the cap alone — it never raises one", () => {
      for (const limit of [8_192, 32_000]) {
        const { parsed, outputLowered } = send({ messages: [], max_tokens: limit }, 32_000);
        expect(parsed.max_tokens).toBe(limit);
        expect(outputLowered).toBeNull();
      }
    });

    it("never adds a limit to a request that has none", () => {
      const { parsed, outputLowered } = send({ messages: [] }, 32_000);
      expect(parsed).not.toHaveProperty("max_tokens");
      expect(parsed).not.toHaveProperty("max_completion_tokens");
      expect(outputLowered).toBeNull();
    });

    it("leaves the limit alone without a cap, or when it isn't a number", () => {
      expect(send({ messages: [], max_tokens: 943_718 }).parsed.max_tokens).toBe(943_718);
      expect(send({ messages: [], max_tokens: "943718" }, 32_000).parsed.max_tokens).toBe("943718");
    });

    it("changes nothing else about the request", () => {
      const request = {
        model: "z-ai/glm-5.2",
        messages: [{ role: "user", content: "hi" }],
        stream: true,
        prompt_cache_key: "webchat:conv-1",
        reasoning: { effort: "medium" },
        max_completion_tokens: 943_718,
      };
      expect(send(request, 32_000).parsed).toEqual({
        ...request,
        max_completion_tokens: 32_000,
        usage: { include: true },
      });
    });
  });
});

describe("startCostProxy", () => {
  const freePort = async (): Promise<number> => {
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const { port } = probe.address() as AddressInfo;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    return port;
  };

  /** POST through the proxy with node:http (no proxy env, no fetch quirks). */
  const post = (url: string, body: string) =>
    new Promise<{ status: number; text: string }>((resolve, reject) => {
      const req = httpRequest(url, { method: "POST", headers: { "content-type": "application/json" } }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }));
      });
      req.on("error", reject);
      req.end(body);
    });

  it("forwards a chat call with its output limit lowered to OPENROUTER_MAX_OUTPUT_TOKENS", async () => {
    const received: Array<Record<string, unknown>> = [];
    const upstream = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        received.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: "gen-1", choices: [] }));
      });
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const upstreamPort = (upstream.address() as AddressInfo).port;
    const usage = { enableCostCorrelation() {}, recordCost() {} } as unknown as UsageAccumulator;
    const handle = await startCostProxy(
      env({
        OPENROUTER_COST_PROXY_PORT: await freePort(),
        OPENROUTER_UPSTREAM_URL: `http://127.0.0.1:${upstreamPort}/api/v1`,
        OPENROUTER_MAX_OUTPUT_TOKENS: 32_000,
      }),
      usage,
    );
    try {
      expect(handle).not.toBeNull();
      const res = await post(
        `${handle!.baseUrl}/chat/completions`,
        JSON.stringify({ model: "z-ai/glm-5.2", messages: [], max_completion_tokens: 943_718 }),
      );
      expect(res.status).toBe(200);
      expect(received).toHaveLength(1);
      expect(received[0]).toMatchObject({
        model: "z-ai/glm-5.2",
        max_completion_tokens: 32_000,
        usage: { include: true },
      });
    } finally {
      await handle?.close();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });
});

describe("startCostProxy: model-call timing", () => {
  it("times a streamed call from request to first byte to end, under its session", async () => {
    const upstream = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        // OpenRouter answers at once and keeps the stream alive while the
        // model reads the prompt; the first token comes later.
        res.write(": OPENROUTER PROCESSING\n\n");
        setTimeout(() => {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "Hi" } }] })}\n\n`);
          setTimeout(() => res.end("data: [DONE]\n\n"), 60);
        }, 80);
      });
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const upstreamPort = (upstream.address() as AddressInfo).port;
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const proxyPort = (probe.address() as AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));

    const usage = new UsageAccumulator();
    const handle = await startCostProxy(
      env({ OPENROUTER_COST_PROXY_PORT: proxyPort, OPENROUTER_UPSTREAM_URL: `http://127.0.0.1:${upstreamPort}/api/v1` }),
      usage,
    );
    try {
      await new Promise<void>((resolve, reject) => {
        const req = httpRequest(
          `${handle!.baseUrl}/chat/completions`,
          { method: "POST", headers: { "content-type": "application/json" } },
          (res) => {
            res.resume();
            res.on("end", () => resolve());
          },
        );
        req.on("error", reject);
        req.end(JSON.stringify({ model: "z-ai/glm-5.2", messages: [], stream: true, prompt_cache_key: "sess-7" }));
      });

      usage.begin("webchat:c1");
      usage.add("webchat:c1", { input: 1, output: 1, cache_read: 0, cache_write: 0 }, "sess-7");
      const [timing] = usage.drain("webchat:c1")?.callTimings ?? [];
      expect(timing).toBeDefined();
      expect(timing!.status).toBe(200);
      expect(timing!.first_byte_ms).not.toBeNull();
      expect(timing!.first_byte_ms!).toBeGreaterThanOrEqual(timing!.headers_ms);
      // The first byte is the keep-alive; the text came ~80ms later.
      expect(timing!.first_text_ms).not.toBeNull();
      expect(timing!.first_text_ms! - timing!.first_byte_ms!).toBeGreaterThanOrEqual(60);
      expect(timing!.first_frame_ms).toBe(timing!.first_text_ms);
      expect(timing!.total_ms - timing!.first_text_ms!).toBeGreaterThanOrEqual(40);
      // The prompt's make-up rides along (empty here: no messages or tools).
      expect(timing!.composition).toMatchObject({ total_chars: 0, tools: { count: 0 } });
    } finally {
      await handle?.close();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });
});

describe("prepareChatBody: a task's turned-off tools", () => {
  const tool = (name: string) => ({ type: "function", function: { name, parameters: {} } });
  const raw = Buffer.from(
    JSON.stringify({
      model: "anthropic/claude-sonnet-5.5",
      prompt_cache_key: "sess-9",
      tools: [tool("exec"), tool("knoxville_platform__kb_create_page"), tool("odoo__print_area_decide")],
    }),
  );

  it("leaves them out for the task's session only", () => {
    const filter = taskToolFilter(["knoxville_platform__*"]);
    const { body, toolsStripped } = prepareChatBody(raw, undefined, "none", undefined, (id) =>
      id === "sess-9" ? filter : null,
    );
    const names = (JSON.parse(body.toString()).tools as Array<{ function: { name: string } }>).map((t) => t.function.name);
    expect(names).toEqual(["exec", "odoo__print_area_decide"]);
    expect(toolsStripped?.removed).toBe(1);

    const other = prepareChatBody(raw, undefined, "none", undefined, () => null);
    expect(JSON.parse(other.body.toString()).tools).toHaveLength(3);
    expect(other.toolsStripped).toBeNull();
  });
});

