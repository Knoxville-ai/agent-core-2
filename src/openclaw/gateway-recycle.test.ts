import { describe, expect, it, vi } from "vitest";

import { GatewayHold } from "./gateway-hold.js";
import type { GatewayLoad } from "./gateway-process.js";
import { GatewayRecycler, readRssBytes, recycleThresholdBytes, type RecyclableGateway } from "./gateway-recycle.js";

const MB = 1024 * 1024;
const GB = 1024 * MB;

function harness(over: { rss?: number | null; busy?: boolean; load?: GatewayLoad | null } = {}) {
  let now = 1_000_000;
  const state = { rss: over.rss === undefined ? 4 * GB : over.rss, busy: over.busy ?? false };
  const gateway: RecyclableGateway & { reportedLoad: GatewayLoad | null } = {
    pid: 4242,
    reportedLoad: over.load ?? null,
  };
  const hold = new GatewayHold();
  const holdSeenDuringRestart: boolean[] = [];
  const restart = vi.fn(async () => {
    holdSeenDuringRestart.push(hold.isOpen);
  });
  const recycler = new GatewayRecycler({
    gateway,
    thresholdBytes: 3 * GB,
    isBusy: () => state.busy,
    restart,
    hold,
    readRss: () => state.rss,
    now: () => now,
    quietMs: 120_000,
    minIntervalMs: 30 * 60_000,
  });
  return {
    recycler,
    restart,
    hold,
    gateway,
    state,
    holdSeenDuringRestart,
    advance: (ms: number) => {
      now += ms;
    },
    now: () => now,
  };
}

describe("gateway recycle threshold", () => {
  it("defaults to openclaw's 3 GB critical mark, or 60% of a smaller heap", () => {
    expect(recycleThresholdBytes(undefined, 16_384)).toBe(3072 * MB);
    expect(recycleThresholdBytes(undefined, 4096)).toBe(2457 * MB);
  });

  it("takes an operator's MB, and 0 turns it off", () => {
    expect(recycleThresholdBytes(5000, 16_384)).toBe(5000 * MB);
    expect(recycleThresholdBytes(0, 16_384)).toBeNull();
  });
});

describe("gateway recycler", () => {
  it("restarts an idle gateway over its threshold once it has been quiet, holding turns meanwhile", async () => {
    const h = harness();
    // Boot counts as activity: not before a quiet period has passed.
    expect(await h.recycler.check()).toBe("quiet");
    h.advance(121_000);
    expect(await h.recycler.check()).toBe("recycled");
    expect(h.restart).toHaveBeenCalledTimes(1);
    expect(h.holdSeenDuringRestart).toEqual([false]);
    expect(h.hold.isOpen).toBe(true);
  });

  it("leaves a gateway under its threshold alone", async () => {
    const h = harness({ rss: 2 * GB });
    h.advance(10 * 60_000);
    expect(await h.recycler.check()).toBe("below");
    expect(h.restart).not.toHaveBeenCalled();
  });

  it("never restarts while the shim has work in flight, and the quiet period restarts after it", async () => {
    const h = harness({ busy: true });
    h.advance(10 * 60_000);
    expect(await h.recycler.check()).toBe("busy");
    h.state.busy = false;
    h.advance(60_000);
    expect(await h.recycler.check()).toBe("quiet");
    h.advance(61_000);
    expect(await h.recycler.check()).toBe("recycled");
  });

  it("trusts openclaw's own recent heartbeat over the shim's view, but not a stale one", async () => {
    const h = harness();
    h.advance(10 * 60_000);
    h.gateway.reportedLoad = { active: 1, waiting: 0, queued: 0, at: h.now() - 10_000 };
    expect(await h.recycler.check()).toBe("busy");
    h.gateway.reportedLoad = { active: 0, waiting: 0, queued: 2, at: h.now() };
    expect(await h.recycler.check()).toBe("busy");
    h.advance(10 * 60_000);
    // Ten minutes old: says nothing about now.
    expect(await h.recycler.check()).toBe("recycled");
  });

  it("backs off if work arrives at the last moment, without spending its cooldown", async () => {
    const h = harness();
    h.advance(10 * 60_000);
    let calls = 0;
    (h.recycler as unknown as { opts: { isBusy: () => boolean } }).opts.isBusy = () => ++calls > 1;
    expect(await h.recycler.check()).toBe("busy");
    expect(h.restart).not.toHaveBeenCalled();
    expect(h.hold.isOpen).toBe(true);
    (h.recycler as unknown as { opts: { isBusy: () => boolean } }).opts.isBusy = () => false;
    h.advance(121_000);
    expect(await h.recycler.check()).toBe("recycled");
  });

  it("waits out its cooldown between recycles", async () => {
    const h = harness();
    h.advance(10 * 60_000);
    expect(await h.recycler.check()).toBe("recycled");
    h.advance(10 * 60_000);
    expect(await h.recycler.check()).toBe("cooldown");
    h.advance(25 * 60_000);
    expect(await h.recycler.check()).toBe("recycled");
  });

  it("reopens the hold when a restart fails", async () => {
    const h = harness();
    h.restart.mockRejectedValueOnce(new Error("spawn failed"));
    h.advance(10 * 60_000);
    expect(await h.recycler.check()).toBe("failed");
    expect(h.hold.isOpen).toBe(true);
  });

  it("does nothing while the gateway has no pid or its memory can't be read", async () => {
    const h = harness({ rss: null });
    h.advance(10 * 60_000);
    expect(await h.recycler.check()).toBe("unavailable");
  });

  it("reads a process's resident memory from /proc", () => {
    const rss = readRssBytes(process.pid);
    expect(rss).not.toBeNull();
    expect(rss!).toBeGreaterThan(MB);
    expect(readRssBytes(2 ** 30)).toBeNull();
  });
});
