import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { AgentEnv } from "../env.js";
import { gatewayAuthToken, pluginLoopbackToken } from "../openclaw/gateway-auth.js";
import { PhoneStepUp } from "../voice/step-up.js";
import { HttpError } from "./auth.js";
import { routePolicy, sessionIdsFor, type PolicyRuntime } from "./routes-policy.js";
import { bootMemoryDigest } from "./session-policy.js";
import { SessionPolicyService, type ConversationRow, type SessionTrustStore } from "./session-policy-service.js";
import type { MessagingDB } from "./supabase-db.js";
import { ToolApprovalGate } from "./tool-approvals.js";
import { SessionTickets } from "./platform-mcp-forward.js";
import { createPolicyRuntime } from "./routes-policy.js";

const AGENT = "0123456789abcdef";
const TOKEN = pluginLoopbackToken();
const env = { OPENCLAW_GATEWAY_TOKEN: "console-token-0123456789", AGENT_UID: AGENT } as AgentEnv;

const rows: Record<string, ConversationRow> = {
  anon: { id: "anon", org_id: "acme", agent_uid: AGENT, user_id: null, origin: "web", caller_agent_uid: null, delegation_connection_id: null, drive_through_connection_id: null },
  mine: { id: "mine", org_id: "acme", agent_uid: AGENT, user_id: "member", origin: "web", caller_agent_uid: null, delegation_connection_id: null, drive_through_connection_id: null },
};
const store: SessionTrustStore = {
  conversation: async (id) => rows[id] ?? null,
  isMember: async (_o, u) => u === "member",
  agentOrg: async () => "acme",
  latestInboundEmail: async () => null,
  userAddresses: async () => [],
  task: async () => null,
  optIns: async () => new Set(),
};

function runtime(): PolicyRuntime {
  const phone = new PhoneStepUp({
    store: { load: async () => null, claimAttempt: async () => null, clearFailures: async () => {} },
    calls: { call: (k) => (k.includes("voice:1901") ? { conversationId: "call-1", userId: null } : null) },
  });
  return {
    phone,
    policy: new SessionPolicyService({ agentUid: AGENT, agentOrg: "acme", store, phone, servers: ["odoo"], workspaceDir: "/ws" }),
    approvals: new ToolApprovalGate({
      agentUid: AGENT,
      escalated: ["odoo__create_bill"],
      servers: ["odoo"],
      consoleHosted: new Set(),
      key: "k",
      store: { find: async () => [], claim: async () => true },
      asker: { ask: vi.fn(async () => "esc-9") },
    }),
    tickets: new SessionTickets(),
    forwarding: true,
  };
}

const servers: Server[] = [];
afterEach(async () => {
  bootMemoryDigest.current = null;
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(() => r(null)))));
});

async function start(rt: PolicyRuntime): Promise<string> {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    routePolicy(url.pathname, req.method ?? "GET", url, req, res, env, rt)
      .then((handled) => {
        if (!handled) {
          res.writeHead(404);
          res.end();
        }
      })
      .catch((err) => {
        res.writeHead(err instanceof HttpError ? err.status : 500);
        res.end();
      });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function ask(base: string, body: unknown) {
  const res = await fetch(`${base}/internal/tool-policy`, {
    method: "POST",
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return {
    status: res.status,
    body: (await res.json().catch(() => null)) as { allow: boolean; reason?: string; session_ticket?: string },
  };
}

describe("POST /internal/tool-policy", () => {
  it("refuses an anonymous public chat's exec and list_my_tasks; allows a member's", async () => {
    const base = await start(runtime());
    for (const tool of ["exec", "knoxville_platform__list_my_tasks"]) {
      const r = await ask(base, { session_key: "webchat:anon", tool_name: tool, params: {} });
      expect(r.body.allow, tool).toBe(false);
      expect(r.body.reason).toMatch(/outside your organization/);
      expect((await ask(base, { session_key: "webchat:mine", tool_name: tool, params: {} })).body.allow).toBe(true);
    }
  });

  it("holds an approval-gated direct connector tool even in a trusted session", async () => {
    const rt = runtime();
    const base = await start(rt);
    const r = await ask(base, { session_key: "webchat:mine", tool_name: "odoo__create_bill", params: { amount: 5 } });
    expect(r.body.allow).toBe(false);
    expect(r.body.reason).toMatch(/esc-9/);
  });

  it("a phone caller who hasn't said their PIN can't start work", async () => {
    const base = await start(runtime());
    const r = await ask(base, { session_key: "voice:19015550100", tool_name: "knoxville_platform__start_task", params: {} });
    expect(r.body.allow).toBe(false);
    expect(r.body.reason).toMatch(/verify_caller_pin/);
  });

  it("accepts only the plugin loopback token", async () => {
    const base = await start(runtime());
    for (const auth of [undefined, `Bearer ${env.OPENCLAW_GATEWAY_TOKEN}`, `Bearer ${gatewayAuthToken(env)}`]) {
      const res = await fetch(`${base}/internal/tool-policy`, {
        method: "POST",
        headers: auth ? { Authorization: auth } : {},
        body: "{}",
      });
      expect(res.status).toBe(401);
    }
  });
});

describe("session tickets for the console MCP forward route", () => {
  it("an allowed platform tool call gets a single-use ticket for its session; others don't", async () => {
    const rt = runtime();
    const base = await start(rt);
    const r = await ask(base, { session_key: "webchat:mine", tool_name: "knoxville_platform__list_my_tasks", params: {} });
    expect(r.body.allow).toBe(true);
    expect(r.body.session_ticket).toMatch(/^kst_/);
    expect(rt.tickets.redeem(r.body.session_ticket!, "list_my_tasks")).toBe("webchat:mine");
    // Not a platform tool, or refused: no ticket.
    expect((await ask(base, { session_key: "webchat:mine", tool_name: "exec", params: {} })).body.session_ticket).toBeUndefined();
    const refused = await ask(base, { session_key: "webchat:anon", tool_name: "knoxville_platform__recall", params: {} });
    expect(refused.body.allow).toBe(false);
    expect(refused.body.session_ticket).toBeUndefined();
  });

  it("a forwarded console-hosted connector's tool call gets a ticket only that connector's route redeems", async () => {
    const rt = { ...runtime(), forwardedConnectors: new Set(["odoo"]) };
    const base = await start(rt);
    const r = await ask(base, { session_key: "webchat:mine", tool_name: "odoo__sales_search_orders", params: {} });
    expect(r.body.allow).toBe(true);
    expect(r.body.session_ticket).toMatch(/^kst_/);
    expect(rt.tickets.redeem(r.body.session_ticket!, "sales_search_orders", "connector:odoo")).toBe("webchat:mine");
    // Not redeemable on the console MCP route, or for another connector.
    const r2 = await ask(base, { session_key: "webchat:mine", tool_name: "odoo__sales_search_orders", params: {} });
    expect(rt.tickets.redeem(r2.body.session_ticket!, "sales_search_orders")).toBeNull();
    const r3 = await ask(base, { session_key: "webchat:mine", tool_name: "odoo__sales_search_orders", params: {} });
    expect(rt.tickets.redeem(r3.body.session_ticket!, "sales_search_orders", "connector:quickbooks")).toBeNull();
  });

  it("no ticket for a connector the shim doesn't forward (the default)", async () => {
    const base = await start(runtime());
    const r = await ask(base, { session_key: "webchat:mine", tool_name: "odoo__sales_search_orders", params: {} });
    expect(r.body).toEqual({ allow: true });
  });

  it("no tickets when openclaw goes straight to the console", async () => {
    const rt = { ...runtime(), forwarding: false };
    const base = await start(rt);
    const r = await ask(base, { session_key: "webchat:mine", tool_name: "knoxville_platform__list_my_tasks", params: {} });
    expect(r.body).toEqual({ allow: true });
  });
});

describe("scoped data mode (no database key)", () => {
  const scopedEnv = {
    AGENT_UID: AGENT,
    AGENT_ORG: "acme",
    OPENCLAW_GATEWAY_TOKEN: "console-token-0123456789",
    SUPABASE_SERVICE_ROLE_KEY: "",
    SUPABASE_URL: "https://example.supabase.co",
    OPENCLAW_STATE_DIR: "/home/agent/.openclaw",
    OPENCLAW_MCP_SERVERS: JSON.stringify({ odoo: { url: "https://odoo.example/mcp" } }),
    OPENCLAW_TOOLS_ESCALATE: "odoo__create_bill",
    PLATFORM_MCP_URL: "https://console.example/api/mcp",
    PLATFORM_API_TOKEN: "knox_agent_x",
  } as unknown as AgentEnv;
  const scopedDb = {
    getConversation: async (id: string) =>
      id === "mine" || id === "anon"
        ? { id, org_id: "acme", agent_uid: AGENT, user_id: id === "mine" ? "member" : null, drive_through_connection_id: null }
        : null,
    userInOrg: async (u: string) => u === "member",
  } as unknown as MessagingDB;

  it("fails closed where the agent data API has no operation: approvals, PINs, opt-ins, task rows", async () => {
    const rt = createPolicyRuntime(scopedEnv, scopedDb);
    expect(rt.policy.scoped).toBe(true);
    const gated = await rt.approvals.check("odoo__create_bill", { amount: 1 }, { channel: "trusted", conversationId: "mine", taskId: null });
    expect(gated.allow).toBe(false);
    expect(!gated.allow && gated.reason).toMatch(/can't check one/);
    // A task the runner didn't announce can't be placed.
    expect((await rt.policy.session("task:unknown")).channel).toBe("public");
    rt.policy.rememberTask("t1", "mine");
    expect((await rt.policy.session("task:t1")).channel).toBe("trusted");
  });

  it("goes by the conversation and the turn's caller", async () => {
    const rt = createPolicyRuntime(scopedEnv, scopedDb);
    expect((await rt.policy.session("webchat:mine")).channel).toBe("trusted");
    // The API doesn't say where an ownerless conversation came from; the turn's
    // caller does: someone outside the org makes it public.
    rt.policy.noteCaller("anon", false);
    expect((await rt.policy.session("webchat:anon")).channel).toBe("public");
    expect((await rt.policy.decide("webchat:anon", "exec", {})).decision.allow).toBe(false);
    rt.policy.noteCaller("anon", true);
    expect((await rt.policy.session("webchat:anon")).channel).toBe("trusted");
  });
});

describe("GET /internal/session-context", () => {
  it("gives the boot memory digest to trusted sessions only", async () => {
    bootMemoryDigest.current = "- the CFO prefers net-30";
    const base = await start(runtime());
    const get = async (key: string) =>
      (await (
        await fetch(`${base}/internal/session-context?session_key=${encodeURIComponent(key)}`, {
          headers: { Authorization: `Bearer ${TOKEN}` },
        })
      ).json()) as { channel: string; memory_digest?: string };
    expect(await get("webchat:mine")).toEqual({ channel: "trusted", memory_digest: "- the CFO prefers net-30" });
    expect(await get("webchat:anon")).toEqual({ channel: "public" });
    expect(await get("voice:19015550100")).toEqual({ channel: "phone" });
  });
});

describe("POST /internal/voice-step-up", () => {
  it("only answers for phone sessions", async () => {
    const base = await start(runtime());
    const post = async (body: unknown) =>
      (await (
        await fetch(`${base}/internal/voice-step-up`, {
          method: "POST",
          headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
          body: JSON.stringify(body),
        })
      ).json()) as { ok: boolean; text: string };
    expect((await post({ session_key: "webchat:mine", pin: "4421" })).ok).toBe(false);
    // Unknown number: no member to check a PIN for.
    const r = await post({ session_key: "voice:19015550100", pin: "4421" });
    expect(r.ok).toBe(false);
    expect(r.text).toMatch(/isn't on any member's profile/);
  });
});

describe("sessionIdsFor", () => {
  it("maps a stamped session key to the console's session ids", () => {
    const rt = runtime();
    expect(sessionIdsFor(rt, "webchat:c1")).toEqual({ conversationId: "c1", taskId: null });
    expect(sessionIdsFor(rt, "agent:main:a2a:c2")).toEqual({ conversationId: "c2", taskId: null });
    expect(sessionIdsFor(rt, "task:t1")).toEqual({ conversationId: null, taskId: "t1" });
    expect(sessionIdsFor(rt, "voice:19015550100")).toEqual({ conversationId: "call-1", taskId: null });
    expect(sessionIdsFor(rt, "agent:main:main")).toEqual({ conversationId: null, taskId: null });
  });
});
