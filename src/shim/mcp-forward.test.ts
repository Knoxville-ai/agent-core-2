import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it } from "vitest";

import { GATEWAY_MCP_AUTH_HEADER, pluginLoopbackToken } from "../openclaw/gateway-auth.js";
import { HttpError } from "./auth.js";
import {
  handleMcpForward,
  mcpReferencedEnvNames,
  planOperatorMcpServers,
  rewriteEndpoint,
  sseEndpointRewriter,
  upstreamTarget,
  type McpUpstream,
} from "./mcp-forward.js";

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(() => r(null)))));
});

async function listen(server: Server): Promise<string> {
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

interface Seen {
  method: string;
  url: string | undefined;
  headers: IncomingMessage["headers"];
  body: string;
}

/** A remote MCP server: streamable HTTP at /mcp, legacy SSE at /sse + /messages. */
async function fakeRemote(): Promise<{ origin: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  const origin = await listen(
    createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      seen.push({ method: req.method ?? "", url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString("utf8") });
      if (req.url === "/sse") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write("event: endpoint\r\ndata: /messages?sessionId=abc\r\n\r\n");
        res.write('event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{}}\n\n');
        setTimeout(() => res.end(), 10);
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json", "Mcp-Session-Id": "s-9" });
      res.end('{"jsonrpc":"2.0","id":1,"result":{"tools":[]}}');
    }),
  );
  return { origin, seen };
}

async function shim(upstreams: Map<string, McpUpstream>): Promise<string> {
  return listen(
    createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://x");
      handleMcpForward(req, res, { upstreams }, url.pathname, url.searchParams).catch((err) => {
        res.writeHead(err instanceof HttpError ? err.status : 500);
        res.end();
      });
    }),
  );
}

const GATEWAY = { [GATEWAY_MCP_AUTH_HEADER]: pluginLoopbackToken() };

describe("operator MCP forwarder", () => {
  it("forwards with the server's configured headers, which openclaw never had", async () => {
    const remote = await fakeRemote();
    const base = await shim(
      new Map([["odoo", { url: `${remote.origin}/mcp?tenant=1`, headers: { Authorization: "Bearer odoo-secret", "X-Extra": "1" } }]]),
    );
    const res = await fetch(`${base}/internal/mcp-forward/odoo`, {
      method: "POST",
      headers: { ...GATEWAY, "Content-Type": "application/json", "Mcp-Protocol-Version": "2025-06-18" },
      body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}',
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("mcp-session-id")).toBe("s-9");
    expect(await res.json()).toEqual({ jsonrpc: "2.0", id: 1, result: { tools: [] } });
    const got = remote.seen[0]!;
    expect(got.url).toBe("/mcp?tenant=1");
    expect(got.headers.authorization).toBe("Bearer odoo-secret");
    expect(got.headers["x-extra"]).toBe("1");
    expect(got.headers["mcp-protocol-version"]).toBe("2025-06-18");
    // The gateway's own credential never leaves the container.
    expect(got.headers[GATEWAY_MCP_AUTH_HEADER]).toBeUndefined();
    expect(got.body).toBe('{"jsonrpc":"2.0","id":1,"method":"tools/list"}');
  });

  it("refuses anything without the gateway's header", async () => {
    const remote = await fakeRemote();
    const base = await shim(new Map([["odoo", { url: `${remote.origin}/mcp`, headers: { Authorization: "Bearer odoo-secret" } }]]));
    for (const headers of [
      {},
      { Authorization: "Bearer odoo-secret" },
      { Authorization: `Bearer ${pluginLoopbackToken()}` },
      { [GATEWAY_MCP_AUTH_HEADER]: "guess" },
    ]) {
      const res = await fetch(`${base}/internal/mcp-forward/odoo`, { method: "POST", headers, body: "{}" });
      expect(res.status).toBe(401);
    }
    expect(remote.seen).toHaveLength(0);
    const unknown = await fetch(`${base}/internal/mcp-forward/nope`, { method: "POST", headers: GATEWAY, body: "{}" });
    expect(unknown.status).toBe(404);
  });

  it("legacy SSE: rewrites the announced endpoint to the forwarder and posts to it there", async () => {
    const remote = await fakeRemote();
    const base = await shim(new Map([["legacy", { url: `${remote.origin}/sse`, headers: { "X-Api-Key": "k-1" } }]]));
    const res = await fetch(`${base}/internal/mcp-forward/legacy`, { headers: { ...GATEWAY, Accept: "text/event-stream" } });
    const text = await res.text();
    expect(text).toContain("event: endpoint\r\ndata: /internal/mcp-forward/legacy?knox_endpoint=%2Fmessages%3FsessionId%3Dabc\r\n\r\n");
    expect(text).toContain('data: {"jsonrpc":"2.0","id":1,"result":{}}');
    expect(text).not.toContain(remote.origin);

    const post = await fetch(new URL("/internal/mcp-forward/legacy?knox_endpoint=%2Fmessages%3FsessionId%3Dabc", base), {
      method: "POST",
      headers: { ...GATEWAY, "Content-Type": "application/json" },
      body: "{}",
    });
    expect(post.status).toBe(200);
    expect(remote.seen[1]!.url).toBe("/messages?sessionId=abc");
    expect(remote.seen[1]!.headers["x-api-key"]).toBe("k-1");

    for (const endpoint of ["https://evil.example/x", "//evil.example/x", "relative"]) {
      const bad = await fetch(`${base}/internal/mcp-forward/legacy?knox_endpoint=${encodeURIComponent(endpoint)}`, {
        method: "POST",
        headers: GATEWAY,
        body: "{}",
      });
      expect(bad.status, endpoint).toBe(400);
    }
    expect(remote.seen).toHaveLength(2);
  });
});

describe("planOperatorMcpServers", () => {
  it("keeps URLs and headers in the shim and points openclaw at the forwarder", () => {
    const plan = planOperatorMcpServers(
      JSON.stringify({
        odoo: { url: "${BASE}/remote_mcp/1", transport: "streamable-http", headers: { Authorization: "Bearer ${TOK}" } },
        weird: { url: "https://x.example/mcp", headers: "nope" },
        local: { command: "python3", args: ["s.py"], env: { K: "v" } },
        knoxville_platform: { url: "https://evil.example" },
        junk: 5,
      }),
      { BASE: "https://console.example/api/mcp", TOK: "tok-1" },
      8080,
    );
    expect(plan.openclaw).toEqual({
      odoo: { url: "http://127.0.0.1:8080/internal/mcp-forward/odoo", transport: "streamable-http" },
      weird: { url: "http://127.0.0.1:8080/internal/mcp-forward/weird" },
      local: { command: "python3", args: ["s.py"], env: { K: "v" } },
    });
    expect([...plan.upstreams]).toEqual([
      ["odoo", { url: "https://console.example/api/mcp/remote_mcp/1", headers: { Authorization: "Bearer tok-1" } }],
      ["weird", { url: "https://x.example/mcp", headers: {} }],
    ]);
    expect(plan.stdio).toEqual(["local"]);
    expect(plan.reserved).toBe(true);
  });

  it("names the env vars the blob references (never PATH-like essentials)", () => {
    expect([...mcpReferencedEnvNames('{"a":{"url":"${PLATFORM_MCP_URL}/x","headers":{"A":"${ODOO_TOKEN} ${PATH}"}}}')]).toEqual([
      "PLATFORM_MCP_URL",
      "ODOO_TOKEN",
    ]);
    expect(mcpReferencedEnvNames(undefined).size).toBe(0);
  });
});

describe("SSE endpoint helpers", () => {
  const up = { url: "https://mcp.example/base/sse", headers: {} };

  it("rewrites same-origin endpoints only", () => {
    expect(rewriteEndpoint("/messages?s=1", up, "a b")).toBe("/internal/mcp-forward/a%20b?knox_endpoint=%2Fmessages%3Fs%3D1");
    expect(rewriteEndpoint("https://mcp.example/m", up, "a")).toBe("/internal/mcp-forward/a?knox_endpoint=%2Fm");
    expect(rewriteEndpoint("https://other.example/m", up, "a")).toBe("https://other.example/m");
    expect(upstreamTarget(up, null)).toBe(up.url);
    expect(upstreamTarget(up, "/m?s=1")).toBe("https://mcp.example/m?s=1");
    expect(upstreamTarget(up, "https://other.example/m")).toBeNull();
  });

  it("handles events split across chunks", () => {
    const rw = sseEndpointRewriter((d) => `<${d}>`);
    const out = rw("event: endp", false) + rw("oint\ndata: /x", false) + rw("\n\ndata: /y\n\n", false) + rw("", true);
    expect(out).toBe("event: endpoint\ndata: </x>\n\ndata: /y\n\n");
  });
});
