import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import plugin from "./index.js";

const TOKEN_KEY = Symbol.for("knox.pluginLoopbackToken");

/** Register the plugin against a fake api and return its hook handlers. */
function registerHooks() {
  const handlers = {};
  plugin.register({
    on(name, handler) {
      handlers[name] = handler;
    },
  });
  return handlers;
}

/** The JSON bodies the plugin POSTed to the shim, in order. */
function posted(fetchMock) {
  return fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body));
}

describe("knox-tool-telemetry hooks — Tool Search tool_call", () => {
  let fetchMock;

  beforeEach(() => {
    process[TOKEN_KEY] = "test-token";
    fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    delete process[TOKEN_KEY];
    vi.unstubAllGlobals();
  });

  it("records only the inner tool, with its real args, status and duration", async () => {
    const hooks = registerHooks();
    const ctx = { sessionKey: "webchat:conv-1" };
    const innerId = "tool_search_code:call_abc:ms365_ztucker__mail_list_folders:1";

    // The order openclaw fires them for one `tool_call` invocation: the wrapper
    // starts, the inner tool runs through runToolLifecycle, then the wrapper ends.
    await hooks.before_tool_call(
      {
        toolName: "tool_call",
        toolCallId: "call_abc",
        params: { id: "ms365_ztucker__mail_list_folders", args: { top: 10 } },
      },
      ctx,
    );
    await hooks.before_tool_call(
      { toolName: "ms365_ztucker__mail_list_folders", toolCallId: innerId, params: { top: 10 } },
      ctx,
    );
    await hooks.after_tool_call(
      {
        toolName: "ms365_ztucker__mail_list_folders",
        toolCallId: innerId,
        params: { top: 10 },
        result: { content: [] },
        durationMs: 42,
      },
      ctx,
    );
    await hooks.after_tool_call(
      { toolName: "tool_call", toolCallId: "call_abc", result: {}, durationMs: 45 },
      ctx,
    );

    const bodies = posted(fetchMock);
    expect(bodies).toHaveLength(2);
    expect(bodies.map((b) => b.tool_name)).toEqual([
      "ms365_ztucker__mail_list_folders",
      "ms365_ztucker__mail_list_folders",
    ]);
    expect(bodies[0]).toMatchObject({
      phase: "start",
      session_key: "webchat:conv-1",
      server: "ms365_ztucker",
      tool_call_id: innerId,
      args_preview: { top: 10 },
    });
    expect(bodies[1]).toMatchObject({
      phase: "end",
      tool_call_id: innerId,
      status: "ok",
      error: null,
      duration_ms: 42,
    });
  });

  it("keeps the inner tool's error outcome", async () => {
    const hooks = registerHooks();
    const ctx = { sessionKey: "task:t-1" };
    await hooks.before_tool_call({ toolName: "tool_call", toolCallId: "c1", params: {} }, ctx);
    await hooks.before_tool_call({ toolName: "odoo__sales_get_order", toolCallId: "i1", params: { id: 7 } }, ctx);
    await hooks.after_tool_call(
      { toolName: "odoo__sales_get_order", toolCallId: "i1", error: "not found", durationMs: 5 },
      ctx,
    );
    await hooks.after_tool_call({ toolName: "tool_call", toolCallId: "c1", error: "not found" }, ctx);

    const bodies = posted(fetchMock);
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toMatchObject({ phase: "end", status: "error", error: "not found", duration_ms: 5 });
  });

  it("still records tool_search and tool_describe lookups", async () => {
    const hooks = registerHooks();
    const ctx = { sessionKey: "webchat:conv-1" };
    for (const toolName of ["tool_search", "tool_describe"]) {
      await hooks.before_tool_call({ toolName, toolCallId: `${toolName}-1`, params: { query: "mail" } }, ctx);
      await hooks.after_tool_call({ toolName, toolCallId: `${toolName}-1`, durationMs: 1 }, ctx);
    }
    const bodies = posted(fetchMock);
    expect(bodies.map((b) => `${b.phase}:${b.tool_name}`)).toEqual([
      "start:tool_search",
      "end:tool_search",
      "start:tool_describe",
      "end:tool_describe",
    ]);
  });
});
