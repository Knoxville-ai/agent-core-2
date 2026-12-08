import { describe, expect, it } from "vitest";

import { parseReasoningEffort, ReasoningEffortRegistry } from "./reasoning-effort.js";

describe("parseReasoningEffort", () => {
  it("accepts the known efforts, any case", () => {
    for (const e of ["low", "medium", "high", "xhigh", "max"]) expect(parseReasoningEffort(e)).toBe(e);
    expect(parseReasoningEffort(" High ")).toBe("high");
  });

  it("rejects anything else", () => {
    for (const v of ["none", "minimal", "", null, undefined, 3, {}]) expect(parseReasoningEffort(v)).toBeNull();
  });
});

describe("ReasoningEffortRegistry", () => {
  it("maps a bound session id to its task's effort until the task ends", () => {
    const r = new ReasoningEffortRegistry();
    r.set("task:a", "low");
    expect(r.forSessionId("sess-a")).toBeUndefined();
    expect(r.bind("task:a", "sess-a")).toBe(true);
    expect(r.forSessionId("sess-a")).toBe("low");
    r.clear("task:a");
    expect(r.forSessionId("sess-a")).toBeUndefined();
  });

  it("binds nothing for a key without an effort", () => {
    const r = new ReasoningEffortRegistry();
    expect(r.bind("task:a", "sess-a")).toBe(false);
    r.set("task:b", null);
    expect(r.bind("task:b", "sess-b")).toBe(false);
    expect(r.forSessionId("sess-b")).toBeUndefined();
  });

  it("matches openclaw's agent-prefixed key to the shim's key", () => {
    const r = new ReasoningEffortRegistry();
    r.set("task:a", "max");
    expect(r.bind("agent:main:task:a", "sess-a")).toBe(true);
    expect(r.forSessionId("sess-a")).toBe("max");
    r.clear("task:a");
    expect(r.forSessionId("sess-a")).toBeUndefined();
  });

  it("keeps tasks apart", () => {
    const r = new ReasoningEffortRegistry();
    r.set("task:a", "low");
    r.set("task:b", "high");
    r.bind("task:a", "sess-a");
    r.bind("task:b", "sess-b");
    r.clear("task:a");
    expect(r.forSessionId("sess-a")).toBeUndefined();
    expect(r.forSessionId("sess-b")).toBe("high");
    expect(r.forSessionId(null)).toBeUndefined();
  });
});
