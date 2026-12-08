import { describe, expect, it } from "vitest";

import { TaskSessionRegistry } from "./task-session-registry.js";

describe("TaskSessionRegistry", () => {
  it("finds a task's value by key, and by session id once bound", () => {
    const r = new TaskSessionRegistry<{ n: number }>();
    r.set("task:t1", { n: 1 });
    expect(r.forKey("agent:main:task:t1")).toEqual({ n: 1 });
    expect(r.forSessionId("sess")).toBeUndefined();
    expect(r.bind("agent:main:task:t1", "sess")).toBe(true);
    expect(r.forSessionId("sess")).toEqual({ n: 1 });
    r.clear("task:t1");
    expect(r.forKey("task:t1")).toBeUndefined();
    expect(r.forSessionId("sess")).toBeUndefined();
  });

  it("binds nothing for a key with no value", () => {
    const r = new TaskSessionRegistry<string>();
    expect(r.bind("task:t2", "sess")).toBe(false);
    r.set("task:t2", null);
    expect(r.bind("task:t2", "sess")).toBe(false);
  });
});
