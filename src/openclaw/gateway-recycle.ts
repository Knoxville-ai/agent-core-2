import { readFileSync } from "node:fs";

import { log } from "../log.js";
import type { GatewayHold } from "./gateway-hold.js";
import type { GatewayLoad } from "./gateway-process.js";

/**
 * Restart the openclaw gateway in place while the agent is idle, once it is
 * holding too much memory.
 *
 * The gateway keeps memory from every session it serves and never gives it
 * back. Every task runs in its own `task:<id>` session, so a busy agent's
 * gateway grows all day: on the purchasing agent (2026-12-08..10) its heap went
 * from 0.7 GB at boot to 3.6 GB sitting idle, about 35 MB a run, until a burst
 * of routine runs pushed it past V8's ceiling and it died with five runs in
 * flight. It had done the same seven times in eight days.
 *
 * Restarting the gateway hands all of that back, and costs nothing when no turn
 * is running: sessions live on the volume, and a session's next turn picks up
 * where it left off. So when the gateway's resident memory passes the
 * threshold, the recycler waits for a quiet moment and restarts it:
 *
 *   - nothing in flight in the shim (no task accepted and unfinished, no chat
 *     turn streaming), and openclaw's own last heartbeat, when recent, shows no
 *     run active, waiting or queued;
 *   - that has held for `quietMs`, so it never lands between a run finishing
 *     and the next one starting;
 *   - at most once per `minIntervalMs`, so a gateway that starts big is not
 *     restarted in a loop.
 *
 * Turns that arrive during the restart wait on the gateway hold
 * (./gateway-hold.ts) and run once the gateway is back, instead of failing.
 *
 * The heap ceiling (./gateway-heap.ts) stays the backstop for an agent that is
 * never idle long enough. Never used on an agent with a phone: a call runs
 * inside the gateway, and the shim cannot see one in progress.
 */

const MB = 1024 * 1024;

/** openclaw's own "critical" RSS mark (diagnostics/memory, 2026.5.20). */
export const DEFAULT_RECYCLE_MB = 3072;
/** Never wait past this share of the heap ceiling to recycle. */
export const RECYCLE_SHARE_OF_HEAP = 0.6;

const DEFAULT_CHECK_INTERVAL_MS = 30_000;
const DEFAULT_QUIET_MS = 120_000;
const DEFAULT_MIN_INTERVAL_MS = 30 * 60_000;
/** openclaw logs a heartbeat every 30 s; older than this, it says nothing. */
const LOAD_FRESH_MS = 90_000;

/** The RSS (bytes) above which an idle gateway is recycled, or null for never. */
export function recycleThresholdBytes(configuredMb: number | undefined, heapCeilingMb: number): number | null {
  if (configuredMb === 0) return null;
  if (configuredMb !== undefined && configuredMb > 0) return configuredMb * MB;
  return Math.min(DEFAULT_RECYCLE_MB, Math.floor(heapCeilingMb * RECYCLE_SHARE_OF_HEAP)) * MB;
}

/** A process's resident memory, from /proc (Linux). Null when unreadable. */
export function readRssBytes(pid: number): number | null {
  try {
    const status = readFileSync(`/proc/${pid}/status`, "utf8");
    const m = /^VmRSS:\s+(\d+)\s+kB$/m.exec(status);
    return m ? Number(m[1]) * 1024 : null;
  } catch {
    return null;
  }
}

export interface RecyclableGateway {
  readonly pid: number | undefined;
  readonly reportedLoad: GatewayLoad | null;
}

export interface GatewayRecyclerOptions {
  gateway: RecyclableGateway;
  thresholdBytes: number;
  /** True while the shim has gateway work in flight. */
  isBusy: () => boolean;
  /** Restart the gateway in place; resolves once it is ready again. */
  restart: () => Promise<void>;
  hold: Pick<GatewayHold, "close" | "open">;
  readRss?: (pid: number) => number | null;
  now?: () => number;
  checkIntervalMs?: number;
  quietMs?: number;
  minIntervalMs?: number;
}

export type RecycleCheck =
  | "recycled"
  | "below"
  | "busy"
  | "quiet"
  | "cooldown"
  | "unavailable"
  | "in_progress"
  | "failed";

export class GatewayRecycler {
  private readonly opts: GatewayRecyclerOptions;
  private readonly now: () => number;
  private readonly readRss: (pid: number) => number | null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private recycling = false;
  private lastBusyAt: number;
  private lastRecycleAt: number | null = null;
  private deferredLogged = false;

  constructor(opts: GatewayRecyclerOptions) {
    this.opts = opts;
    this.now = opts.now ?? Date.now;
    this.readRss = opts.readRss ?? readRssBytes;
    // Count boot as activity: the first quiet period starts now.
    this.lastBusyAt = this.now();
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.check().catch((err) => log.warn("gateway recycle check failed", { err: String(err) }));
    }, this.opts.checkIntervalMs ?? DEFAULT_CHECK_INTERVAL_MS);
    this.timer.unref?.();
    log.info("gateway recycle armed", { threshold_mb: Math.round(this.opts.thresholdBytes / MB) });
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One look; recycles when everything lines up. Exposed for tests. */
  async check(): Promise<RecycleCheck> {
    if (this.recycling) return "in_progress";
    const now = this.now();
    if (this.busy(now)) {
      this.lastBusyAt = now;
      return "busy";
    }
    const pid = this.opts.gateway.pid;
    const rss = pid ? this.readRss(pid) : null;
    if (rss === null) return "unavailable";
    if (rss < this.opts.thresholdBytes) {
      this.deferredLogged = false;
      return "below";
    }
    if (now - this.lastBusyAt < (this.opts.quietMs ?? DEFAULT_QUIET_MS)) return this.defer("quiet", rss);
    if (this.lastRecycleAt !== null && now - this.lastRecycleAt < (this.opts.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS)) {
      return this.defer("cooldown", rss);
    }
    return await this.recycle(rss);
  }

  private busy(now: number): boolean {
    if (this.opts.isBusy()) return true;
    const load = this.opts.gateway.reportedLoad;
    return Boolean(load && now - load.at <= LOAD_FRESH_MS && load.active + load.waiting + load.queued > 0);
  }

  private defer(why: "quiet" | "cooldown", rss: number): RecycleCheck {
    if (!this.deferredLogged) {
      this.deferredLogged = true;
      log.info("gateway over its memory threshold; recycle waits", {
        why,
        rss_mb: Math.round(rss / MB),
        threshold_mb: Math.round(this.opts.thresholdBytes / MB),
      });
    }
    return why;
  }

  private async recycle(rss: number): Promise<RecycleCheck> {
    this.recycling = true;
    // Close the hold BEFORE the last busy check: a turn that starts after it
    // waits for the new gateway instead of reaching the old one mid-restart.
    this.opts.hold.close();
    try {
      if (this.opts.isBusy()) {
        this.lastBusyAt = this.now();
        return "busy";
      }
      log.warn("recycling the openclaw gateway: idle and over its memory threshold", {
        rss_mb: Math.round(rss / MB),
        threshold_mb: Math.round(this.opts.thresholdBytes / MB),
      });
      try {
        await this.opts.restart();
        return "recycled";
      } catch (err) {
        log.error("gateway recycle failed", { err: String(err) });
        return "failed";
      } finally {
        this.lastRecycleAt = this.now();
        this.lastBusyAt = this.now();
        this.deferredLogged = false;
      }
    } finally {
      this.opts.hold.open();
      this.recycling = false;
    }
  }
}
