import { describe, expect, it } from "vitest";

import { isTaskSessionKey, sessionBindUrl } from "./usage.js";

describe("isTaskSessionKey", () => {
  it("matches platform task keys, with or without openclaw's agent prefix", () => {
    expect(isTaskSessionKey("task:abc")).toBe(true);
    expect(isTaskSessionKey("agent:main:task:abc")).toBe(true);
  });

  it("skips chat, heartbeat and malformed keys", () => {
    for (const k of ["conv:abc", "agent:main:main", "agent:main:conv:task:x", "", null, undefined, 7]) {
      expect(isTaskSessionKey(k)).toBe(false);
    }
  });
});

describe("sessionBindUrl", () => {
  it("points at the shim's session-bind route on the agent port", () => {
    const prev = process.env.AGENT_HTTP_PORT;
    process.env.AGENT_HTTP_PORT = "9123";
    try {
      expect(sessionBindUrl().url).toBe("http://127.0.0.1:9123/internal/session-bind");
    } finally {
      if (prev === undefined) delete process.env.AGENT_HTTP_PORT;
      else process.env.AGENT_HTTP_PORT = prev;
    }
  });
});
