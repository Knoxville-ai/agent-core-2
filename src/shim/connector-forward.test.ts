import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it } from "vitest";

import { platformForwardToken } from "../openclaw/gateway-auth.js";
import { HttpError } from "./auth.js";
import {
  connectorForwardEnabled,
  connectorForwardUrl,
  connectorScope,
  forwardedConnectors,
  handleConnectorForward,
  isConnectorForwardPath,
} from "./connector-forward.js";
import { SessionTickets } from "./platform-mcp-forward.js";

const GATEWAY = "console-gateway-token-0123456789";
const PLATFORM = "knox_agent_secret";
const FORWARD = platformForwardToken({ OPENCLAW_GATEWAY_TOKEN: GATEWAY });
const CONV = "c0ffee00-0000-4000-8000-000000000001";
const CONNECTION = "1a99cd43-e132-4104-b119-8ef00a48112c";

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

async function fakeConsole(): Promise<{ mcpUrl: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  const base = await listen(
    createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      seen.push({ method: req.method ?? "", url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString("utf8") });
      if (req.method === "GET") {
        res.writeHead(200, { "Content-Type": "text/event-stream", "Mcp-Session-Id": "s-1" });
        res.write('event: message\ndata: {"jsonrpc":"2.0","method":"ping"}\n\n');
        setTimeout(() => res.end(), 10);
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json", "Mcp-Session-Id": "s-1" });
      res.end('{"jsonrpc":"2.0","id":7,"result":{"content":[]}}');
    }),
  );
  return { mcpUrl: `${base}/api/mcp`, seen };
}

function envFor(mcpUrl: string, on = true) {
  return {
    OPENCLAW_GATEWAY_TOKEN: GATEWAY,
    PLATFORM_MCP_URL: mcpUrl,
    PLATFORM_API_TOKEN: PLATFORM,
    AGENT_PLATFORM_MCP_FORWARD: true,
    AGENT_CONNECTOR_SESSION_FORWARD: on,
    OPENCLAW_MCP_SERVERS: JSON.stringify({
      odoo: {
        url: `\${PLATFORM_MCP_URL}/remote_mcp/${CONNECTION}`,
        transport: "streamable-http",
        headers: { Authorization: "Bearer ${PLATFORM_API_TOKEN}" },
      },
      odoo_production: {
        url: "https://os.example.com/drivethru_mcp/v1",
        transport: "streamable-http",
        headers: { Authorization: "Bearer ${ODOO_MCP_TOKEN}" },
      },
    }),
  };
}

async function shim(env: ReturnType<typeof envFor>, tickets = new SessionTickets()): Promise<string> {
  return listen(
    createServer((req, res) => {
      const path = new URL(req.url ?? "/", "http://x").pathname;
      handleConnectorForward(
        req,
        res,
        {
          env,
          tickets,
          resolveSession: (key) =>
            key.startsWith("webchat:")
              ? { conversationId: key.slice(8), taskId: null }
              : key.startsWith("task:")
                ? { conversationId: null, taskId: key.slice(5) }
                : { conversationId: null, taskId: null },
        },
        path,
      ).catch((err) => {
        res.writeHead(err instanceof HttpError ? err.status : 500);
        res.end();
      });
    }),
  );
}

const call = (args: Record<string, unknown>, name = "sales_search_orders") =>
  JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name, arguments: args } });

const post = (base: string, body: string, server = "odoo", auth = FORWARD) =>
  fetch(`${base}/internal/connector-mcp/${server}`, {
    method: "POST",
    headers: {
      ...(auth ? { Authorization: `Bearer ${auth}` } : {}),
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "Mcp-Session-Id": "s-1",
    },
    body,
  });

describe("which connectors go through the shim", () => {
  it("off by default; on, only console-hosted connectors, never a typed-in server", () => {
    const env = envFor("https://console.example/api/mcp");
    expect([...forwardedConnectors(env).entries()]).toEqual([
      ["odoo", `https://console.example/api/mcp/remote_mcp/${CONNECTION}`],
    ]);
    expect(forwardedConnectors({ ...env, AGENT_CONNECTOR_SESSION_FORWARD: false }).size).toBe(0);
    // It rides on the console MCP forwarding.
    expect(connectorForwardEnabled({ ...env, AGENT_PLATFORM_MCP_FORWARD: false })).toBe(false);
    expect(forwardedConnectors({ ...env, PLATFORM_API_TOKEN: undefined } as never).size).toBe(0);
  });

  it("serves one path per server", () => {
    expect(isConnectorForwardPath("/internal/connector-mcp/odoo")).toBe(true);
    expect(isConnectorForwardPath("/internal/connector-mcp/")).toBe(false);
    expect(isConnectorForwardPath("/internal/connector-mcp/odoo/x")).toBe(false);
    expect(isConnectorForwardPath("/internal/platform-mcp")).toBe(false);
    expect(connectorForwardUrl(8080, "odoo")).toBe("http://127.0.0.1:8080/internal/connector-mcp/odoo");
  });
});

describe("POST /internal/connector-mcp/<server>", () => {
  it("redeems the ticket and names the session to the connector's own console URL, with the platform token", async () => {
    const console_ = await fakeConsole();
    const tickets = new SessionTickets();
    const base = await shim(envFor(console_.mcpUrl), tickets);
    const ticket = tickets.issue(`webchat:${CONV}`, "sales_search_orders", connectorScope("odoo"));

    const res = await post(base, call({ q: "SO1234", _knox_session: ticket }));
    expect(res.status).toBe(200);
    expect(res.headers.get("mcp-session-id")).toBe("s-1");
    const [got] = console_.seen;
    expect(got.url).toBe(`/api/mcp/remote_mcp/${CONNECTION}`);
    expect(got.headers.authorization).toBe(`Bearer ${PLATFORM}`);
    expect(got.headers["x-agent-session-conversation"]).toBe(CONV);
    expect(got.headers["mcp-session-id"]).toBe("s-1");
    // The stamp never reaches the console; the arguments otherwise do.
    expect(JSON.parse(got.body).params.arguments).toEqual({ q: "SO1234" });
    // Single use.
    const again = await post(base, call({ q: "SO1234", _knox_session: ticket }));
    expect((await again.json()).error.code).toBe(-32602);
    expect(console_.seen).toHaveLength(1);
  });

  it("refuses a ticket issued for the console's own tools or for another connector", async () => {
    const console_ = await fakeConsole();
    const tickets = new SessionTickets();
    const base = await shim(envFor(console_.mcpUrl), tickets);
    const platformTicket = tickets.issue(`webchat:${CONV}`, "sales_search_orders");
    const otherTicket = tickets.issue(`webchat:${CONV}`, "sales_search_orders", connectorScope("quickbooks"));
    const wrongTool = tickets.issue(`webchat:${CONV}`, "sales_update_order", connectorScope("odoo"));
    for (const t of [platformTicket, otherTicket, wrongTool, "kst_made_up"]) {
      const res = await post(base, call({ _knox_session: t }));
      expect((await res.json()).error.message).toMatch(/couldn't be confirmed/);
    }
    expect(console_.seen).toHaveLength(0);
  });

  it("an unstamped request goes on naming no session (initialize, tools/list)", async () => {
    const console_ = await fakeConsole();
    const base = await shim(envFor(console_.mcpUrl));
    const res = await post(base, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }));
    expect(res.status).toBe(200);
    expect(console_.seen[0].headers["x-agent-session-conversation"]).toBeUndefined();
    expect(console_.seen[0].headers["x-agent-session-task"]).toBeUndefined();
    expect(console_.seen[0].headers.authorization).toBe(`Bearer ${PLATFORM}`);
  });

  it("streams the GET event stream back", async () => {
    const console_ = await fakeConsole();
    const base = await shim(envFor(console_.mcpUrl));
    const res = await fetch(`${base}/internal/connector-mcp/odoo`, {
      headers: { Authorization: `Bearer ${FORWARD}`, Accept: "text/event-stream" },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(await res.text()).toContain('"method":"ping"');
  });

  it("only the forward token, only forwarded connectors, only when switched on", async () => {
    const console_ = await fakeConsole();
    const base = await shim(envFor(console_.mcpUrl));
    expect((await post(base, call({}), "odoo", "wrong")).status).toBe(401);
    expect((await post(base, call({}), "odoo", "")).status).toBe(401);
    // A typed-in server is never forwarded (the platform token stays home).
    expect((await post(base, call({}), "odoo_production")).status).toBe(404);
    expect((await post(base, call({}), "nope")).status).toBe(404);
    const off = await shim(envFor(console_.mcpUrl, false));
    expect((await post(off, call({}))).status).toBe(404);
    expect(console_.seen).toHaveLength(0);
  });
});
