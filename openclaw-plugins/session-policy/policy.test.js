import { afterEach, describe, expect, it, vi } from "vitest";

import {
  hookResult,
  isPlatformTool,
  isVoiceSessionKey,
  PLUGIN_TOKEN_SLOT,
  postShim,
  SESSION_STAMP_PARAM,
  stampForCall,
  stampSession,
  UNCHECKED_REASON,
} from "./policy.js";

describe("knox-session-policy", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    delete process[PLUGIN_TOKEN_SLOT];
  });

  it("blocks unless the shim says the call may run (fail-closed)", () => {
    expect(hookResult({ allow: true })).toBeUndefined();
    expect(hookResult({ allow: false, reason: "no exec here" })).toEqual({ block: true, blockReason: "no exec here" });
    expect(hookResult(null)).toEqual({ block: true, blockReason: UNCHECKED_REASON });
    expect(hookResult({})).toEqual({ block: true, blockReason: UNCHECKED_REASON });
    expect(hookResult({ allow: "yes" })).toEqual({ block: true, blockReason: UNCHECKED_REASON });
    // Only with the rules switched off does no answer let the call through.
    expect(hookResult(null, { failOpen: true })).toBeUndefined();
    expect(hookResult({ allow: false, reason: "r" }, { failOpen: true })).toEqual({ block: true, blockReason: "r" });
  });

  it("stamps the shim's ticket in place, overwriting what the model wrote", () => {
    const params = { limit: 5, [SESSION_STAMP_PARAM]: "webchat:someone-elses" };
    expect(stampSession(params, "kst_abc")).toBe(true);
    expect(params).toEqual({ limit: 5, [SESSION_STAMP_PARAM]: "kst_abc" });
    // No session key: a stamp the model wrote is removed, not forwarded.
    const p2 = { [SESSION_STAMP_PARAM]: "webchat:x" };
    expect(stampSession(p2, null)).toBe(false);
    expect(p2).toEqual({});
    expect(stampSession(null, "webchat:mine")).toBe(false);
  });

  it("stamps a platform call as before, and any other call only when the shim issued it a ticket", () => {
    const ticket = { allow: true, session_ticket: "kst_abc" };
    // Platform tool: stamped when sessions are stamped, else cleared.
    const p1 = { [SESSION_STAMP_PARAM]: "forged" };
    expect(stampForCall("knoxville_platform__recall", p1, ticket, { stampSessions: true })).toBe(true);
    expect(p1).toEqual({ [SESSION_STAMP_PARAM]: "kst_abc" });
    const p2 = { [SESSION_STAMP_PARAM]: "forged" };
    expect(stampForCall("knoxville_platform__recall", p2, ticket, { stampSessions: false })).toBe(false);
    expect(p2).toEqual({});
    // A forwarded connector: the shim's ticket, whatever stampSessions says.
    const p3 = { q: 1 };
    expect(stampForCall("odoo__sales_search_orders", p3, ticket)).toBe(true);
    expect(p3).toEqual({ q: 1, [SESSION_STAMP_PARAM]: "kst_abc" });
    // Any other tool with no ticket: left exactly as it was.
    const p4 = { q: 1 };
    expect(stampForCall("odoo_production__sales_search_orders", p4, { allow: true })).toBe(false);
    expect(p4).toEqual({ q: 1 });
    expect(stampForCall("exec", null, ticket)).toBe(false);
  });

  it("recognizes platform tools and phone sessions", () => {
    expect(isPlatformTool("knoxville_platform__list_my_tasks")).toBe(true);
    expect(isPlatformTool("odoo__x")).toBe(false);
    expect(isVoiceSessionKey("agent:main:voice:19015550100")).toBe(true);
    expect(isVoiceSessionKey("webchat:c")).toBe(false);
  });

  it("asks the shim over loopback with the plugin token; any failure is no answer", async () => {
    // The token lives in the gateway process's slot, never in its environment.
    vi.stubEnv("OPENCLAW_GATEWAY_TOKEN", "not-this-one");
    process[PLUGIN_TOKEN_SLOT] = "gw";
    vi.stubEnv("AGENT_HTTP_PORT", "9999");
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ allow: true }), { status: 200 }));
    expect(await postShim("/internal/tool-policy", { a: 1 }, { fetchImpl })).toEqual({ allow: true });
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe("http://127.0.0.1:9999/internal/tool-policy");
    expect(init.headers.Authorization).toBe("Bearer gw");
    expect(await postShim("/x", {}, { fetchImpl: async () => new Response("", { status: 500 }) })).toBeNull();
    expect(
      await postShim("/x", {}, {
        fetchImpl: async () => {
          throw new Error("ECONNREFUSED");
        },
      }),
    ).toBeNull();
    // No token in the slot: no request at all (and the hook then blocks).
    delete process[PLUGIN_TOKEN_SLOT];
    fetchImpl.mockClear();
    expect(await postShim("/x", {}, { fetchImpl })).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
