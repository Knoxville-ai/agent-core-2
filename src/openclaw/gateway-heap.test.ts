import { describe, expect, it } from "vitest";

import {
  containerMemoryBytes,
  GATEWAY_HEAP_MAX_MB,
  GATEWAY_HEAP_MIN_MB,
  maxOldSpaceFromNodeOptions,
  planGatewayHeap,
  withMaxOldSpace,
} from "./gateway-heap.js";

const GB = 1024 * 1024 * 1024;

describe("gateway heap ceiling", () => {
  it("sizes from the container: half its memory", () => {
    // The purchasing agent: a 32 GB container, where V8 alone stops at ~4 GB.
    expect(planGatewayHeap({ containerBytes: 32 * GB, v8DefaultMb: 4144 })).toEqual({
      flagMb: 16_384,
      effectiveMb: 16_384,
      source: "container",
      containerMb: 32_768,
    });
    expect(planGatewayHeap({ containerBytes: 8 * GB, v8DefaultMb: 2096 }).flagMb).toBe(4096);
  });

  it("stays between 1 GB and 16 GB", () => {
    expect(planGatewayHeap({ containerBytes: 64 * GB, v8DefaultMb: 4144 }).flagMb).toBe(GATEWAY_HEAP_MAX_MB);
    expect(planGatewayHeap({ containerBytes: 2 * GB, v8DefaultMb: 1024 }).flagMb).toBe(GATEWAY_HEAP_MIN_MB);
  });

  it("leaves a tiny or unknown container to V8", () => {
    expect(planGatewayHeap({ containerBytes: 1 * GB, v8DefaultMb: 512 })).toMatchObject({
      flagMb: null,
      effectiveMb: 512,
      source: "v8_default",
    });
    expect(planGatewayHeap({ containerBytes: null, v8DefaultMb: 4144 }).flagMb).toBeNull();
  });

  it("an operator's OPENCLAW_GATEWAY_HEAP_MB wins, and 0 leaves it to V8", () => {
    expect(planGatewayHeap({ configuredMb: 6000, containerBytes: 32 * GB, v8DefaultMb: 4144 })).toMatchObject({
      flagMb: 6000,
      effectiveMb: 6000,
      source: "env",
    });
    expect(
      planGatewayHeap({ configuredMb: 6000, nodeOptions: "--max-old-space-size=2048", containerBytes: null, v8DefaultMb: 4144 }),
    ).toMatchObject({ flagMb: 6000, source: "env" });
    expect(planGatewayHeap({ configuredMb: 0, containerBytes: 32 * GB, v8DefaultMb: 4144 })).toMatchObject({
      flagMb: null,
      effectiveMb: 4144,
      source: "v8_default",
    });
  });

  it("keeps a --max-old-space-size already in NODE_OPTIONS", () => {
    expect(
      planGatewayHeap({ nodeOptions: "--enable-source-maps --max-old-space-size=8192", containerBytes: 32 * GB, v8DefaultMb: 4144 }),
    ).toEqual({ flagMb: null, effectiveMb: 8192, source: "node_options", containerMb: 32_768 });
    expect(
      planGatewayHeap({ configuredMb: 0, nodeOptions: "--max_old_space_size=3000", containerBytes: 32 * GB, v8DefaultMb: 4144 }),
    ).toMatchObject({ flagMb: null, effectiveMb: 3000, source: "node_options" });
  });

  it("reads and replaces the flag in NODE_OPTIONS", () => {
    expect(maxOldSpaceFromNodeOptions(undefined)).toBeNull();
    expect(maxOldSpaceFromNodeOptions("--max-old-space-size=1024 --max-old-space-size=2048")).toBe(2048);
    expect(withMaxOldSpace(undefined, 16_384)).toBe("--max-old-space-size=16384");
    expect(withMaxOldSpace(" --enable-source-maps  --max-old-space-size=2048 ", 16_384)).toBe(
      "--enable-source-maps --max-old-space-size=16384",
    );
    expect(withMaxOldSpace("--trace-warnings", null)).toBe("--trace-warnings");
  });

  it("finds this host's memory", () => {
    const bytes = containerMemoryBytes();
    expect(bytes).not.toBeNull();
    expect(bytes!).toBeGreaterThan(0);
  });
});
