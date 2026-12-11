import { createServer, request as httpRequest, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";

import { describe, expect, it } from "vitest";

import { startCostProxy } from "./cost-proxy.js";
import { WARMUP_SESSION_KEY, warmGateway, warmWhenReady, warmupMarkerIn } from "./gateway-warmup.js";
import { UsageAccumulator } from "./usage-telemetry.js";
import type { AgentEnv } from "../env.js";

const readBody = (req: IncomingMessage) =>
  new Promise<string>((resolve) => {
    let s = "";
    req.on("data", (c) => (s += c));
    req.on("end", () => resolve(s));
  });

async function listen(server: ReturnType<typeof createServer>): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

async function freePort(): Promise<number> {
  const probe = createServer();
  const port = await listen(probe);
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

/** POST a chat body to the proxy, as openclaw does; resolves the response text. */
function postChat(baseUrl: string, body: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      `${baseUrl}/chat/completions`,
      { method: "POST", headers: { "content-type": "application/json" } },
      (res) => {
        let s = "";
        res.on("data", (c) => (s += c));
        res.on("end", () => resolve(s));
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

describe("warmupMarkerIn", () => {
  it("finds nothing when no warm-up is in flight", () => {
    expect(warmupMarkerIn("knox-gateway-warmup-abc hello")).toBeNull();
  });
});

describe("warmGateway", () => {
  it("sends one turn on the warm-up session key and reads it to the end", async () => {
    let seen: { headers: IncomingMessage["headers"]; body: Record<string, unknown> } | null = null;
    let markerSeenWhileInFlight: string | null = null;
    const gateway = createServer(async (req, res) => {
      const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
      seen = { headers: req.headers, body };
      markerSeenWhileInFlight = warmupMarkerIn(JSON.stringify(body));
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: "ok" } }] })}\n\ndata: [DONE]\n\n`);
    });
    const port = await listen(gateway);
    try {
      const result = await warmGateway({
        url: `http://127.0.0.1:${port}/v1/chat/completions`,
        token: "tok",
        marker: "knox-gateway-warmup-test1",
      });
      expect(result).toMatchObject({ ok: true, reachedModel: true });
      expect(seen!.headers["authorization"]).toBe("Bearer tok");
      expect(seen!.headers["x-openclaw-session-key"]).toBe(WARMUP_SESSION_KEY);
      expect(seen!.body.stream).toBe(true);
      // The marker is live only while the warm-up runs.
      expect(markerSeenWhileInFlight).toBe("knox-gateway-warmup-test1");
      expect(warmupMarkerIn("knox-gateway-warmup-test1")).toBeNull();
    } finally {
      await new Promise<void>((resolve) => gateway.close(() => resolve()));
    }
  });

  it("names the default model as an override, and retries without it if openclaw refuses", async () => {
    const calls: (string | undefined)[] = [];
    const gateway = createServer(async (req, res) => {
      await readBody(req);
      const override = req.headers["x-openclaw-model"] as string | undefined;
      calls.push(override);
      if (override) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Model is not allowed" } }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: "ok" } }] })}\n\ndata: [DONE]\n\n`);
    });
    const port = await listen(gateway);
    try {
      const result = await warmGateway({
        url: `http://127.0.0.1:${port}/v1/chat/completions`,
        token: "t",
        modelRef: "openrouter/openai/gpt-6-luna",
      });
      expect(calls).toEqual(["openrouter/openai/gpt-6-luna", undefined]);
      expect(result).toMatchObject({ ok: true, reachedModel: true });
    } finally {
      await new Promise<void>((resolve) => gateway.close(() => resolve()));
    }
  });

  it("does not retry when the gateway can't be reached at all", async () => {
    let calls = 0;
    const result = await warmGateway({
      url: "http://127.0.0.1:1/v1/chat/completions",
      token: "t",
      modelRef: "openrouter/x",
      fetch: (async () => {
        calls += 1;
        throw new Error("ECONNREFUSED");
      }) as typeof fetch,
    });
    expect(calls).toBe(1);
    expect(result.ok).toBe(false);
  });

  it("never throws: a refused connection or an error status is a failed warm-up", async () => {
    const port = await freePort();
    const refused = await warmGateway({ url: `http://127.0.0.1:${port}/v1/chat/completions`, token: "t" });
    expect(refused.ok).toBe(false);

    const gateway = createServer((_req, res) => {
      res.writeHead(503);
      res.end("{}");
    });
    const p2 = await listen(gateway);
    try {
      const failed = await warmGateway({ url: `http://127.0.0.1:${p2}/v1/chat/completions`, token: "t" });
      expect(failed).toMatchObject({ ok: false, error: "HTTP 503" });
    } finally {
      await new Promise<void>((resolve) => gateway.close(() => resolve()));
    }
  });

  it("waits the given delay after ready before warming (a config reload settles first)", async () => {
    const started = Date.now();
    let calledAfter = -1;
    await warmWhenReady(
      { waitUntilReady: async () => true },
      {
        url: "http://127.0.0.1:1/v1/chat/completions",
        token: "t",
        fetch: (async () => {
          calledAfter = Date.now() - started;
          return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: "ok" } }] })}\n\n`);
        }) as typeof fetch,
      },
      "boot",
      80,
    );
    expect(calledAfter).toBeGreaterThanOrEqual(75);
  });

  it("does nothing when the gateway never becomes ready", async () => {
    let called = false;
    await warmWhenReady(
      { waitUntilReady: async () => false },
      {
        url: "http://127.0.0.1:1/v1/chat/completions",
        token: "t",
        fetch: (async () => {
          called = true;
          return new Response("");
        }) as typeof fetch,
      },
      "boot",
    );
    expect(called).toBe(false);
  });
});

describe("warm-up through the cost proxy", () => {
  it("answers the warm-up's model call itself and never reaches OpenRouter", async () => {
    let upstreamHits = 0;
    const upstream = createServer((req, res) => {
      upstreamHits += 1;
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: "real" } }] })}\n\ndata: [DONE]\n\n`);
      });
    });
    const upstreamPort = await listen(upstream);
    const proxyPort = await freePort();
    const usage = new UsageAccumulator();
    const proxy = await startCostProxy(
      {
        LLM_PROVIDER: "openrouter",
        OPENROUTER_COST_TRACKING: true,
        OPENROUTER_COST_PROXY_PORT: proxyPort,
        OPENROUTER_UPSTREAM_URL: `http://127.0.0.1:${upstreamPort}/api/v1`,
      } as AgentEnv,
      usage,
    );

    // A stand-in gateway: like openclaw, it turns the turn into a model call
    // through the proxy, with the user's text inside a much larger prompt.
    let modelAnswer = "";
    const gateway = createServer(async (req, res) => {
      const turn = JSON.parse(await readBody(req)) as { messages: { content: string }[] };
      modelAnswer = await postChat(
        proxy!.baseUrl,
        JSON.stringify({
          model: "deepseek/deepseek-v4.1-flash-1017",
          stream: true,
          prompt_cache_key: "sess-warm",
          messages: [
            { role: "system", content: "You are an agent." },
            { role: "user", content: [{ type: "text", text: turn.messages[0]!.content }] },
          ],
        }),
      );
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(modelAnswer);
    });
    const gatewayPort = await listen(gateway);
    try {
      const result = await warmGateway({
        url: `http://127.0.0.1:${gatewayPort}/v1/chat/completions`,
        token: "t",
        marker: "knox-gateway-warmup-test2",
      });
      expect(result).toMatchObject({ ok: true, reachedModel: true });
      expect(upstreamHits).toBe(0);
      expect(modelAnswer).toContain('"finish_reason":"stop"');
      expect(modelAnswer.trimEnd().endsWith("data: [DONE]")).toBe(true);

      // Once the warm-up is over its marker is ordinary text: forwarded upstream.
      const after = await postChat(
        proxy!.baseUrl,
        JSON.stringify({ model: "m", stream: true, messages: [{ role: "user", content: "knox-gateway-warmup-test2" }] }),
      );
      expect(after).toContain("real");
      expect(upstreamHits).toBe(1);
    } finally {
      await proxy?.close();
      await new Promise<void>((resolve) => gateway.close(() => resolve()));
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });
});
