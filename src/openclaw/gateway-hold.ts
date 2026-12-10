/**
 * A gate in front of the openclaw gateway's model endpoint, closed while the
 * gateway is not there to take a turn: while it boots, and while
 * ./gateway-recycle.ts restarts it in place.
 *
 * Without it, a turn that arrives in that window fails at once with a refused
 * connection: a person's chat message errors, and a task the console just
 * dispatched (a routine firing, a parallel-drain refill after a restart) fails
 * before it begins. With it, the turn waits the few seconds the gateway needs
 * and then runs. The wait is bounded, so a gateway that never comes back still
 * fails the turn the way it always did.
 *
 * Used by fetchOpenclawStream (./../shim/openclaw-gateway-fetch.ts), which both
 * the chat path and the task runner go through.
 */
export class GatewayHold {
  private waiter: { promise: Promise<void>; release: () => void } | null = null;

  get isOpen(): boolean {
    return this.waiter === null;
  }

  /** Turns wait from now on, until open(). Closing a closed hold is a no-op. */
  close(): void {
    if (this.waiter) return;
    let release!: () => void;
    const promise = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.waiter = { promise, release };
  }

  /** Let waiting and future turns through. */
  open(): void {
    const waiter = this.waiter;
    this.waiter = null;
    waiter?.release();
  }

  /**
   * Resolve once the hold is open, or after `timeoutMs`, or when `signal`
   * aborts — whichever is first. True when it opened.
   */
  async whenOpen(timeoutMs = DEFAULT_HOLD_TIMEOUT_MS, signal?: AbortSignal | null): Promise<boolean> {
    const waiter = this.waiter;
    if (!waiter) return true;
    if (signal?.aborted) return false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    try {
      return await Promise.race([
        waiter.promise.then(() => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), timeoutMs);
          timer.unref?.();
        }),
        new Promise<boolean>((resolve) => {
          if (!signal) return;
          onAbort = () => resolve(false);
          signal.addEventListener("abort", onAbort, { once: true });
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
    }
  }
}

/** Longer than a gateway start (~20–30 s observed), well under any turn budget. */
export const DEFAULT_HOLD_TIMEOUT_MS = 120_000;

/** The process-wide hold every gateway turn goes through. */
export const gatewayHold = new GatewayHold();
