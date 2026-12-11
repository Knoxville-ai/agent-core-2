import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createRequire } from "node:module";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { installMcpAuthHook, isShimMcpRequest } from "./mcp-auth-hook.js";

const require = createRequire(import.meta.url);
const HEADER = "x-knox-gateway-auth";
const TOKEN = "in-memory-gateway-token";

describe("isShimMcpRequest", () => {
  it("matches only the shim's loopback MCP forwarder routes", () => {
    expect(isShimMcpRequest("http://127.0.0.1:8080", "/internal/platform-mcp", 8080)).toBe(true);
    expect(isShimMcpRequest("http://127.0.0.1:8080", "/internal/platform-mcp?x=1", "8080")).toBe(true);
    expect(isShimMcpRequest("http://localhost:8080", "/internal/mcp-forward/odoo", 8080)).toBe(true);
    expect(isShimMcpRequest(new URL("http://127.0.0.1:8080"), "/internal/mcp-forward/odoo?knox_endpoint=%2Fm", 8080)).toBe(true);

    expect(isShimMcpRequest("http://127.0.0.1:9090", "/internal/platform-mcp", 8080)).toBe(false);
    expect(isShimMcpRequest("https://127.0.0.1:8080", "/internal/platform-mcp", 8080)).toBe(false);
    expect(isShimMcpRequest("http://evil.example:8080", "/internal/platform-mcp", 8080)).toBe(false);
    expect(isShimMcpRequest("http://127.0.0.1:8080", "/internal/platform-mcpx", 8080)).toBe(false);
    expect(isShimMcpRequest("http://127.0.0.1:8080", "/internal/tool-call", 8080)).toBe(false);
    expect(isShimMcpRequest("http://127.0.0.1:8080", "/internal/mcp-forward", 8080)).toBe(false);
    expect(isShimMcpRequest(undefined, "/internal/platform-mcp", 8080)).toBe(false);
  });
});

describe("installMcpAuthHook", () => {
  let server: Server;
  let other: Server;
  let port = 0;
  let otherPort = 0;
  const seen: Array<{ path: string | undefined; header: string | string[] | undefined }> = [];
  let uninstall: () => void = () => {};

  beforeAll(async () => {
    const handler = (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => {
      seen.push({ path: req.url, header: req.headers[HEADER] });
      res.end("ok");
    };
    server = createServer(handler);
    other = createServer(handler);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    await new Promise<void>((r) => other.listen(0, "127.0.0.1", () => r()));
    port = (server.address() as AddressInfo).port;
    otherPort = (other.address() as AddressInfo).port;
    uninstall = installMcpAuthHook({ port, token: TOKEN, header: HEADER });
  });
  afterAll(async () => {
    uninstall();
    await new Promise<void>((r) => server.close(() => r()));
    await new Promise<void>((r) => other.close(() => r()));
  });

  // The fetches openclaw's MCP transports go through: its own undici copy,
  // plus the app's undici and Node's built-in fetch for good measure.
  const fetchers: Array<[string, () => typeof fetch]> = [
    ["openclaw's undici", () => require(require.resolve("undici", { paths: [require.resolve("openclaw")] })).fetch],
    ["undici", () => require("undici").fetch],
    ["global fetch", () => fetch],
  ];

  for (const [name, get] of fetchers) {
    it(`adds the header to MCP forwarder requests only (${name})`, async () => {
      const f = get();
      seen.length = 0;
      await (await f(`http://127.0.0.1:${port}/internal/mcp-forward/odoo`, { method: "POST", body: "{}" })).text();
      await (await f(`http://127.0.0.1:${port}/internal/platform-mcp`, { method: "POST", body: "{}" })).text();
      await (await f(`http://127.0.0.1:${port}/internal/tool-call`)).text();
      await (await f(`http://127.0.0.1:${otherPort}/internal/platform-mcp`)).text();
      expect(seen).toEqual([
        { path: "/internal/mcp-forward/odoo", header: TOKEN },
        { path: "/internal/platform-mcp", header: TOKEN },
        { path: "/internal/tool-call", header: undefined },
        { path: "/internal/platform-mcp", header: undefined },
      ]);
    });
  }
});
