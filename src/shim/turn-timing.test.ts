import { describe, expect, it, vi } from "vitest";

import { AgentDataClient, serverTimingTotal } from "../agent-data/client.js";
import {
  between,
  currentTurnTimer,
  noteDataCall,
  reportTurnTiming,
  runWithTurnTimer,
  TurnTimer,
  MAX_DETAIL_CHARS,
} from "./turn-timing.js";

function clockAt(start = 0) {
  let now = start;
  return {
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe("TurnTimer", () => {
  it("keeps the first time each mark is reached", () => {
    const c = clockAt(100);
    const t = new TurnTimer(c.now);
    t.mark("received");
    c.advance(40.04);
    t.mark("first_visible_token");
    c.advance(500);
    t.mark("first_visible_token");
    expect(t.marks).toEqual({ received: 0, first_visible_token: 40 });
    expect(between(t.marks, "received", "first_visible_token")).toBe(40);
    expect(between(t.marks, "received", "done")).toBeNull();
  });

  it("splits the turn's data calls at the model request", () => {
    const t = new TurnTimer(clockAt().now);
    t.noteDataCall("messages.insert", 120, 80);
    t.noteDataCall("messages.insert", 90, 60);
    t.noteDataCall("messages.list", 200, null);
    t.mark("model_request_sent");
    t.noteDataCall("messages.update", 70, 50);

    const record = t.toRecord("m1", "c1", [
      { at: 1, headers_ms: 300, first_byte_ms: 310, total_ms: 900, status: 200 },
    ]);
    expect(record.detail).toMatchObject({
      data_calls: 4,
      data_ms: 480,
      data_server_ms: 190,
      data_calls_before_model: 3,
      data_ms_before_model: 410,
      data_ops: {
        "messages.insert": { count: 2, total_ms: 210, max_ms: 120, server_ms: 140 },
        "messages.list": { count: 1, total_ms: 200, max_ms: 200, server_ms: 0 },
        "messages.update": { count: 1, total_ms: 70, max_ms: 70, server_ms: 50 },
      },
      model_call_timings: [{ first_byte_ms: 310 }],
    });
  });

  it("leaves the before-model split empty when the model was never called", () => {
    const t = new TurnTimer(clockAt().now);
    t.noteDataCall("messages.insert", 10, null);
    expect(t.toRecord("m1", "c1").detail).toMatchObject({
      data_calls: 1,
      data_calls_before_model: null,
    });
  });
});

describe("turn context", () => {
  it("counts a data call against the turn it was made for, even with turns interleaved", async () => {
    const a = new TurnTimer();
    const b = new TurnTimer();
    const tick = () => new Promise((r) => setTimeout(r, 1));
    await Promise.all([
      runWithTurnTimer(a, async () => {
        await tick();
        noteDataCall("messages.insert", 5, null);
        await tick();
        noteDataCall("messages.list", 5, null);
      }),
      runWithTurnTimer(b, async () => {
        noteDataCall("messages.insert", 5, null);
        await tick();
      }),
    ]);
    expect(a.toRecord("m", "c").detail.data_calls).toBe(2);
    expect(b.toRecord("m", "c").detail.data_calls).toBe(1);
    expect(currentTurnTimer()).toBeUndefined();
    // Outside any turn, a call counts against nothing and doesn't throw.
    noteDataCall("hello", 5, null);
  });

  it("AgentDataClient reports each call with the console's own share of it", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify({ ok: true, result: { id: "x" } }), {
        status: 200,
        headers: { "Content-Type": "application/json", "Server-Timing": "auth;dur=1.5, op;dur=30.2, total;dur=33.0" },
      }),
    );
    const client = new AgentDataClient({ url: "https://console.test/api/mcp/agent-data", token: "t", fetchImpl });
    const timer = new TurnTimer();
    await runWithTurnTimer(timer, () => client.call("messages.insert", {}));
    const ops = timer.toRecord("m", "c").detail.data_ops as Record<string, { count: number; server_ms: number }>;
    expect(ops["messages.insert"]).toMatchObject({ count: 1, server_ms: 33 });
  });

  it("AgentDataClient still counts a failed call", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ ok: false, error: "nope" }), { status: 404 }));
    const client = new AgentDataClient({ url: "https://console.test/x", token: "t", fetchImpl });
    const timer = new TurnTimer();
    await runWithTurnTimer(timer, () => client.call("conversation.get", {}).catch(() => null));
    expect(timer.toRecord("m", "c").detail.data_calls).toBe(1);
  });
});

describe("serverTimingTotal", () => {
  it("reads the total duration", () => {
    expect(serverTimingTotal("auth;dur=1.2, op;dur=40, total;dur=45.5")).toBe(45.5);
    expect(serverTimingTotal("total;desc=\"x\";dur=12")).toBe(12);
  });

  it("is null without a usable total", () => {
    expect(serverTimingTotal(null)).toBeNull();
    expect(serverTimingTotal("auth;dur=1")).toBeNull();
    expect(serverTimingTotal("total;dur=abc")).toBeNull();
    expect(serverTimingTotal("total")).toBeNull();
  });
});

describe("reportTurnTiming", () => {
  it("never throws or rejects when the sink fails", async () => {
    const record = new TurnTimer().toRecord("m", "c");
    const sink = vi.fn(async () => {
      throw new Error("console down");
    });
    expect(() => reportTurnTiming(record, sink)).not.toThrow();
    await new Promise((r) => setTimeout(r, 5));
    expect(sink).toHaveBeenCalledOnce();
  });
});

describe("the prompt's make-up on the turn record", () => {
  it("keeps the first call's composition once, and none on the calls", () => {
    const composition = {
      total_chars: 10,
      system: { chars: 4, sections: [{ heading: "# CHARTER", chars: 4 }] },
      messages: { count: 1, user: 2, assistant: 0, tool: 0 },
      tools: { count: 1, chars: 4, groups: [{ group: "odoo", tools: 1, chars: 4 }], largest: [{ name: "odoo__x", chars: 4 }] },
    };
    const call = { at: 1, headers_ms: 1, first_byte_ms: 1, total_ms: 2, status: 200 };
    const record = new TurnTimer().toRecord("m", "c", [
      { ...call, composition },
      { ...call, composition },
    ]);
    expect(record.detail.prompt_composition).toEqual(composition);
    expect((record.detail.model_call_timings as Array<Record<string, unknown>>).every((c) => !("composition" in c))).toBe(true);
  });

  it("trims a record that would be too big for the console", () => {
    const big = Array.from({ length: 20 }, (_, i) => ({
      at: i, headers_ms: 1, first_byte_ms: 1, total_ms: 2, status: 200, model: "x".repeat(600),
    }));
    const record = new TurnTimer().toRecord("m", "c", big);
    expect(JSON.stringify(record.detail).length).toBeLessThanOrEqual(MAX_DETAIL_CHARS);
    expect((record.detail.model_call_timings as unknown[]).length).toBeGreaterThan(0);
  });
});
