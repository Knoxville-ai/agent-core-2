import { describe, expect, it } from "vitest";

import { detectsHeapOom, gatewayExitReason, lastReportedLoad } from "./gateway-process.js";

// Verbatim from the purchasing agent's gateway, 2026-12-10 13:03:29 UTC.
const OOM_TAIL = [
  "",
  "<--- Last few GCs --->",
  "",
  "[148:0x10cf9000] 148060991 ms: Scavenge (interleaved) 4052.8 (4069.0) -> 4052.7 (4091.7) MB, pooled: 0 MB, 22.35 / 0.00 ms  (average mu = 0.374, current mu = 0.392) allocation failure; ",
  "[148:0x10cf9000] 148061971 ms: Mark-Compact (reduce) 4069.7 (4094.0) -> 4036.9 (4047.2) MB, pooled: 0 MB, 59.09 / 0.01 ms",
  "",
  "FATAL ERROR: Ineffective mark-compacts near heap limit Allocation failed - JavaScript heap out of memory",
  "----- Native stack trace -----",
].join("\n");

describe("gateway output", () => {
  it("recognises V8 running out of heap", () => {
    expect(detectsHeapOom(OOM_TAIL)).toBe(true);
    expect(detectsHeapOom("FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory\n")).toBe(true);
  });

  it("is not fooled by a log line that merely quotes the error", () => {
    expect(
      detectsHeapOom(
        "2026-12-10T13:02:00.225+00:00 [agent/embedded] tool output: FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory\n",
      ),
    ).toBe(false);
    expect(detectsHeapOom("FATAL ERROR: something else entirely\n")).toBe(false);
  });

  it("reads openclaw's own load from its diagnostic heartbeat, the last one in a chunk", () => {
    const chunk = [
      "2026-12-10T13:02:21.409+00:00 [diagnostic] heartbeat: webhooks=0/0/0 active=3 waiting=0 queued=0",
      "2026-12-10T13:02:52.285+00:00 [diagnostic] heartbeat: webhooks=0/0/0 active=4 waiting=1 queued=2",
    ].join("\n");
    expect(lastReportedLoad(chunk)).toEqual({ active: 4, waiting: 1, queued: 2 });
    expect(lastReportedLoad("2026-12-10T13:03:17.264+00:00 [plugins] [hooks] running llm_output (1 handlers)")).toBeNull();
  });

  it("explains a death in words a task card can show", () => {
    expect(gatewayExitReason({ code: 134, signal: null, outOfMemory: true })).toMatch(/ran out of memory/);
    expect(gatewayExitReason({ code: 1, signal: null, outOfMemory: false })).toMatch(/exit code 1/);
    expect(gatewayExitReason({ code: null, signal: "SIGKILL", outOfMemory: false })).toMatch(/signal SIGKILL/);
  });
});
