import { describe, expect, it } from "vitest";

import { GatewayHold } from "./gateway-hold.js";

describe("gateway hold", () => {
  it("lets turns straight through while open", async () => {
    const hold = new GatewayHold();
    expect(hold.isOpen).toBe(true);
    expect(await hold.whenOpen(10)).toBe(true);
  });

  it("holds turns until it opens, then releases every one", async () => {
    const hold = new GatewayHold();
    hold.close();
    hold.close(); // idempotent
    const waits = [hold.whenOpen(5_000), hold.whenOpen(5_000)];
    let settled = false;
    void Promise.all(waits).then(() => {
      settled = true;
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(settled).toBe(false);
    hold.open();
    expect(await Promise.all(waits)).toEqual([true, true]);
    expect(hold.isOpen).toBe(true);
  });

  it("gives up after its timeout, so a gateway that never returns still fails the turn", async () => {
    const hold = new GatewayHold();
    hold.close();
    expect(await hold.whenOpen(20)).toBe(false);
  });

  it("stops waiting when the turn is aborted", async () => {
    const hold = new GatewayHold();
    hold.close();
    const abort = new AbortController();
    const wait = hold.whenOpen(5_000, abort.signal);
    abort.abort();
    expect(await wait).toBe(false);
    const already = new AbortController();
    already.abort();
    expect(await hold.whenOpen(5_000, already.signal)).toBe(false);
  });
});
