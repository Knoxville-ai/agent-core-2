import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import type { Writable } from "node:stream";
import { dirname, join } from "node:path";

import { log } from "../log.js";
import type { AgentEnv } from "../env.js";
import { childEnv, withheldNames } from "./child-env.js";
import { PLUGIN_TOKEN_FD, PLUGIN_TOKEN_FD_ENV, pluginLoopbackToken } from "./gateway-auth.js";
import { gatewayHeapPlanFromEnv, withMaxOldSpace, type GatewayHeapPlan } from "./gateway-heap.js";
import { nodeOptionsWithPreload } from "./preload-options.js";
import { ensureOpenclawTempDir } from "./temp-dir.js";

/** How the gateway child ended, for whoever has to clean up after it. */
export interface GatewayExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  /** V8 printed "JavaScript heap out of memory" before it died. */
  outOfMemory: boolean;
}

/** What openclaw last said about its own load (its `[diagnostic] heartbeat`). */
export interface GatewayLoad {
  active: number;
  waiting: number;
  queued: number;
  at: number;
}

/**
 * How long the shim may spend reporting the work a dead gateway took with it
 * before the container goes down. Each task report is a few hundred ms; this
 * bounds a slow console.
 */
const DYING_TIMEOUT_MS = 20_000;
/**
 * `exit` can fire before the last of the child's output is read off its pipes,
 * and V8's fatal line is the last thing it prints. (Not `close`: a grandchild
 * still holding the pipes open would hold the shim up with it.)
 */
const OUTPUT_DRAIN_MS = 250;

/**
 * V8's own fatal line, printed raw to stderr (openclaw's logger prefixes every
 * line of its own with a timestamp, so a tool's output it logs cannot start a
 * line with this).
 */
const V8_HEAP_OOM = /(?:^|\n)FATAL ERROR: [^\n]*JavaScript heap out of memory/;
/** openclaw's `[diagnostic] heartbeat: ... active=N waiting=N queued=N`. */
const DIAGNOSTIC_HEARTBEAT = /\[diagnostic\] heartbeat: [^\n]*?\bactive=(\d+) waiting=(\d+) queued=(\d+)/g;

/** True when this gateway output carries V8's heap-exhaustion fatal line. */
export function detectsHeapOom(text: string): boolean {
  return V8_HEAP_OOM.test(text);
}

/** The last load openclaw reported in this output, or null if none. */
export function lastReportedLoad(text: string): Omit<GatewayLoad, "at"> | null {
  let last: RegExpExecArray | null = null;
  DIAGNOSTIC_HEARTBEAT.lastIndex = 0;
  for (let m = DIAGNOSTIC_HEARTBEAT.exec(text); m; m = DIAGNOSTIC_HEARTBEAT.exec(text)) last = m;
  return last ? { active: Number(last[1]), waiting: Number(last[2]), queued: Number(last[3]) } : null;
}

/** The failure a task card shows when the gateway died under it. */
export function gatewayExitReason(exit: GatewayExit): string {
  if (exit.outOfMemory) {
    return (
      "The agent's runtime ran out of memory and restarted while this task was running, " +
      "so the run was lost before it finished."
    );
  }
  const how = exit.code !== null ? `exit code ${exit.code}` : exit.signal ? `signal ${exit.signal}` : "no exit status";
  return (
    `The agent's runtime stopped unexpectedly (${how}) while this task was running, ` +
    "so the run was lost before it finished."
  );
}

/**
 * Spawns `openclaw gateway` as a child process. Two env semantics matter
 * and they collide with the Dockerfile's default:
 *
 *   - OPENCLAW_STATE_DIR / OPENCLAW_CONFIG_PATH point openclaw at the
 *     exact state dir + config file the shim renders. We set both.
 *
 *   - OPENCLAW_HOME, in openclaw's own code (see openclaw.mjs
 *     normalizeLauncherHomeValue), is the *user home* equivalent —
 *     openclaw appends `.openclaw` to it when deriving paths in
 *     subprocesses (clawhub skill installs, etc.). The Dockerfile
 *     historically set OPENCLAW_HOME to the state dir, which makes
 *     subprocesses resolve `.openclaw/.openclaw` and fail with EPERM.
 *
 * We override OPENCLAW_HOME (and HOME for good measure) in the spawn
 * env to the *parent* of our state dir so any subprocess that re-derives
 * a path from $OPENCLAW_HOME/.openclaw lands at the right place.
 *
 * The gateway's environment is also the base of every exec tool command's
 * environment, so it is built by `childEnv` (./child-env.ts): platform
 * configuration is withheld unless allowlisted, customer variables pass. The
 * preload ./knox-gateway-preload.ts (via NODE_OPTIONS) makes the gateway
 * non-dumpable before openclaw loads, so those commands can't read the
 * gateway's environment or memory through /proc either.
 *
 * The knox plugins' loopback token (./gateway-auth.ts) goes to the gateway
 * over an extra stdio pipe (fd 3), which the preload reads and closes — never
 * through the environment.
 *
 * We deliberately do NOT implement crash-restart in-process: Railway already
 * restarts the container on exit, and a gateway crash usually means the
 * config is wrong — restarting in a tight loop just burns CPU. If the
 * gateway exits, we exit too and let Railway handle it — but first the
 * `onUnexpectedExit` handler (the shim) fails the tasks the gateway was
 * running, so they do not read `running` until the platform's reaper notices.
 *
 * The heap ceiling comes from ./gateway-heap.ts (sized from the container).
 */
export class GatewayProcess {
  private child: ChildProcess | null = null;
  /** The --max-old-space-size the gateway runs with (see ./gateway-heap.ts). */
  readonly heap: GatewayHeapPlan;
  private exitHandler: ((exit: GatewayExit) => Promise<void>) | null = null;
  private outOfMemory = false;
  private load: GatewayLoad | null = null;

  constructor(private readonly env: AgentEnv) {
    this.heap = gatewayHeapPlanFromEnv(env.OPENCLAW_GATEWAY_HEAP_MB);
  }

  /** The gateway child's pid, while one is running. */
  get pid(): number | undefined {
    return this.child?.pid;
  }

  /** openclaw's last self-reported load, if it has logged one since start. */
  get reportedLoad(): GatewayLoad | null {
    return this.load;
  }

  /**
   * Called once when the gateway dies on its own (not stop()/restart()), and
   * awaited — up to DYING_TIMEOUT_MS — before the process exits.
   */
  onUnexpectedExit(handler: (exit: GatewayExit) => Promise<void>): void {
    this.exitHandler = handler;
  }

  async start(): Promise<void> {
    if (this.child) throw new Error("gateway already started");

    const port = String(this.env.OPENCLAW_GATEWAY_PORT);
    const stateDir = this.env.OPENCLAW_STATE_DIR;
    const userHome = dirname(stateDir);
    const configPath = join(stateDir, "openclaw.json");
    // Private, agent-owned TMPDIR so openclaw's temp-dir fallback doesn't
    // land on the shared /tmp/openclaw-<uid> path and crash with "Unsafe
    // fallback OpenClaw temp dir". The gateway passes its env down to the
    // subprocesses the agent spawns (e.g. `openclaw skills install`), so
    // setting it here fixes those too. See ./temp-dir.ts.
    const tempDir = ensureOpenclawTempDir(stateDir);
    log.info("spawning openclaw gateway", {
      port,
      stateDir,
      userHome,
      configPath,
      tempDir,
      // Names only: what the gateway (and so every exec command) is NOT given.
      withheld: withheldNames(),
      heap_limit_mb: this.heap.effectiveMb,
      heap_limit_source: this.heap.source,
      container_memory_mb: this.heap.containerMb,
    });
    this.outOfMemory = false;
    this.load = null;

    const child = spawn("openclaw", ["gateway", "--port", port, "--verbose"], {
      env: childEnv({
        HOME: userHome,
        OPENCLAW_HOME: userHome,
        OPENCLAW_STATE_DIR: stateDir,
        OPENCLAW_CONFIG_PATH: configPath,
        TMPDIR: tempDir,
        NODE_OPTIONS: nodeOptionsWithPreload(withMaxOldSpace(process.env.NODE_OPTIONS, this.heap.flagMb)),
        [PLUGIN_TOKEN_FD_ENV]: String(PLUGIN_TOKEN_FD),
      }),
      stdio: ["ignore", "pipe", "pipe", "pipe"],
    });
    this.child = child;
    // Hand over the plugin loopback token and close our end; the preload reads
    // to EOF before openclaw starts.
    const tokenPipe = child.stdio[PLUGIN_TOKEN_FD] as Writable | null | undefined;
    tokenPipe?.on("error", (err) => log.warn("plugin token pipe error", { err: String(err) }));
    tokenPipe?.end(pluginLoopbackToken());

    child.stdout?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      this.observe(text);
      process.stdout.write(`[openclaw] ${text}`);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      this.observe(text);
      process.stderr.write(`[openclaw] ${text}`);
    });

    child.on("exit", (code, signal) => {
      // Take the whole container down — Railway will restart us. First let the
      // shim report the work this gateway took with it (bounded).
      void new Promise((resolve) => setTimeout(resolve, OUTPUT_DRAIN_MS))
        .then(() => {
          const exit: GatewayExit = { code, signal, outOfMemory: this.outOfMemory };
          log.error("openclaw gateway exited", { code, signal, out_of_memory: exit.outOfMemory });
          return this.reportExit(exit);
        })
        .finally(() => process.exit(code ?? 1));
    });
  }

  /** Pick what the shim needs out of the gateway's output as it streams past. */
  private observe(text: string): void {
    if (!this.outOfMemory && detectsHeapOom(text)) this.outOfMemory = true;
    const load = lastReportedLoad(text);
    if (load) this.load = { ...load, at: Date.now() };
  }

  private async reportExit(exit: GatewayExit): Promise<void> {
    const handler = this.exitHandler;
    if (!handler) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        handler(exit).catch((err) => log.error("gateway exit handler failed", { err: String(err) })),
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            log.warn("gateway exit handler timed out; exiting anyway", { timeout_ms: DYING_TIMEOUT_MS });
            resolve();
          }, DYING_TIMEOUT_MS);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async stop(): Promise<void> {
    const child = this.child;
    if (!child) return;
    this.child = null;
    child.removeAllListeners("exit");
    if (child.exitCode == null) {
      child.kill("SIGTERM");
      try {
        await Promise.race([
          once(child, "exit"),
          new Promise((r) => setTimeout(r, 5000)),
        ]);
      } catch {
        // best effort
      }
      if (child.exitCode == null) child.kill("SIGKILL");
    }
  }

  /**
   * Resolve true once the gateway reports ready on its own loopback probe
   * (`GET /readyz` → 200), or false after `timeoutMs` (or if it was stopped).
   * The gateway attaches its openclaw.json watcher only at that point, so a
   * config edit meant for it — a skills rev bump — must wait for this.
   */
  async waitUntilReady(timeoutMs = 180_000, intervalMs = 500): Promise<boolean> {
    const url = `http://127.0.0.1:${this.env.OPENCLAW_GATEWAY_PORT}/readyz`;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!this.child) return false;
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(2_000) });
        await res.body?.cancel().catch(() => {});
        if (res.ok) return true;
      } catch {
        // not listening yet
      }
      await new Promise((r) => setTimeout(r, intervalMs));
    }
    return false;
  }

  /**
   * Restart the gateway child in place — used after the model auth config
   * changes (e.g. an OAuth profile was just minted) so OpenClaw re-reads
   * openclaw.json + the auth-profile store WITHOUT a full Railway redeploy,
   * and by ./gateway-recycle.ts to hand back memory while the agent is idle.
   * stop() detaches the exit handler first, so this does not take the
   * container down.
   */
  async restart(reason = "auth/config change"): Promise<void> {
    log.info(`restarting openclaw gateway (${reason})`);
    await this.stop();
    await this.start();
  }
}
