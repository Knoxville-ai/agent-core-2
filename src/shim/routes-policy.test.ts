import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { AgentEnv } from "../env.js";
import { gatewayAuthToken, pluginLoopbackToken } from "../openclaw/gateway-auth.js";
import { PhoneStepUp } from "../voice/step-up.js";
import { HttpError } from "./auth.js";
import { routePolicy, sessionIdsFor, type PolicyRuntime } from "./routes-policy.js";
import { SessionPolicyService, type ConversationRow, type SessionTrustStore } from "./session-policy-service.js";
import type { MessagingDB } from "./supabase-db.js";
import { ToolApprovalGate } from "./tool-approvals.js";
import { SessionTickets } from "./platform-mcp-forward.js";
import { createPolicyRuntime } from "./routes-policy.js";
import { taskToolFilter, taskToolFilters } from "./task-tools.js";
import { TurnRules, type TurnRuleSet } from "./turn-rules.js";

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

  it("refuses a routine run's turned-off tools, and only those", async () => {
    const base = await start(runtime());
    taskToolFilters.set("task:t-run", taskToolFilter(["knoxville_platform__*", "group:web"]));
    try {
      for (const tool of ["knoxville_platform__kb_create_page", "web_fetch"]) {
        const r = await ask(base, { session_key: "agent:main:task:t-run", tool_name: tool, params: {} });
        expect(r.body.allow, tool).toBe(false);
        expect(r.body.reason).toMatch(/turned off for this routine/);
      }
      for (const tool of ["knoxville_platform__report_outcome", "exec"]) {
        const r = await ask(base, { session_key: "task:t-run", tool_name: tool, params: {} });
        expect(r.body.reason ?? "", tool).not.toMatch(/turned off/);
      }
      const other = await ask(base, { session_key: "webchat:mine", tool_name: "web_fetch", params: {} });
      expect(other.body.allow).toBe(true);
    } finally {
      taskToolFilters.clear("task:t-run");
    }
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
  const CALL_CONVERSATION = "7d1c2a9e-4b3f-4e8a-9c21-5f6a7b8c9d0e";
  const SET: TurnRuleSet = {
    version: 4,
    routineId: null,
    rules: [{ id: "r1", title: "", body: "Always read the delivery address back.", scope: "everywhere" }],
    cap: 50,
  };

  async function getter(rt: PolicyRuntime) {
    const base = await start(rt);
    return async (key: string) =>
      (await (
        await fetch(`${base}/internal/session-context?session_key=${encodeURIComponent(key)}`, {
          headers: { Authorization: `Bearer ${TOKEN}` },
        })
      ).json()) as { channel: string; rules?: string };
  }

  it("gives a phone consult the team's rules, an unverified caller's included", async () => {
    const source = { rulesForTurn: vi.fn(async () => SET) };
    const rt = runtime();
    rt.phone = new PhoneStepUp({
      store: { load: async () => null, claimAttempt: async () => null, clearFailures: async () => {} },
      calls: { call: (k) => (k.includes("voice:1901") ? { conversationId: CALL_CONVERSATION, userId: null } : null) },
    });
    const get = await getter({ ...rt, rules: new TurnRules({ agentUid: AGENT, source }) });

    const voice = await get("voice:19015550100");
    expect(voice.channel).toBe("phone");
    expect(voice.rules).toMatch(/^# RULES FROM YOUR TEAM\n\nRule set v4\. /);
    expect(voice.rules).toContain("- Always read the delivery address back.");
    expect(source.rulesForTurn).toHaveBeenCalledWith(AGENT, {
      conversationId: CALL_CONVERSATION,
      taskId: null,
      knoxSession: "voice:19015550100",
      routineId: null,
      record: true,
    });
  });

  it("answers other sessions with their channel alone (their turns carry the rules themselves)", async () => {
    const source = { rulesForTurn: vi.fn(async () => SET) };
    const get = await getter({ ...runtime(), rules: new TurnRules({ agentUid: AGENT, source }) });
    expect(await get("webchat:mine")).toEqual({ channel: "trusted" });
    expect(await get("webchat:anon")).toEqual({ channel: "public" });
    expect(await get("task:t1")).toEqual({ channel: "public" });
    expect(source.rulesForTurn).not.toHaveBeenCalled();
  });

  it("no rules when none could ever be loaded, or without a rules service", async () => {
    const failing = { rulesForTurn: vi.fn(async (): Promise<TurnRuleSet> => Promise.reject(new Error("down"))) };
    const get = await getter({ ...runtime(), rules: new TurnRules({ agentUid: AGENT, source: failing }) });
    expect(await get("voice:19015550100")).toEqual({ channel: "phone" });
    const bare = await getter(runtime());
    expect(await bare("voice:19015550100")).toEqual({ channel: "phone" });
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
