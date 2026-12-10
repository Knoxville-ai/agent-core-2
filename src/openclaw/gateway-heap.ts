import { totalmem } from "node:os";
import { getHeapStatistics } from "node:v8";

/**
 * The openclaw gateway's V8 heap ceiling (`--max-old-space-size`).
 *
 * Left alone, V8 caps old space at about 4 GB on a 64-bit host with 16 GB or
 * more, whatever the container is allowed. Railway gives an agent up to 32 GB,
 * so the gateway died of "JavaScript heap out of memory" with seven eighths of
 * its container unused (purchasing agent, seven times from 2026-12-02 to
 * 2026-12-10). The gateway's heap also grows with every task session it serves
 * and does not give the memory back (about 35 MB a run on that agent), so a
 * fixed 4 GB is reached in one or two busy days; ./gateway-recycle.ts restarts
 * the gateway while idle to reset that, and this ceiling is the headroom above
 * it for a burst of concurrent runs.
 *
 * Default: half the container's memory, between 1 GB and 16 GB. The other half
 * is for everything else in the container: the shim, Chromium and Python that
 * skills start, ollama, and V8's own off-heap memory. Override with
 * OPENCLAW_GATEWAY_HEAP_MB (0 leaves it to V8), or put --max-old-space-size in
 * the container's NODE_OPTIONS.
 *
 * The flag reaches the gateway through NODE_OPTIONS, which openclaw's launcher
 * carries into the process it may respawn. openclaw strips NODE_OPTIONS from
 * every exec tool command, so the agent's own scripts keep V8's default.
 */

const MB = 1024 * 1024;

export const GATEWAY_HEAP_SHARE = 0.5;
export const GATEWAY_HEAP_MIN_MB = 1024;
export const GATEWAY_HEAP_MAX_MB = 16_384;
/** With less memory than this the container is too small to size from. */
const SIZE_FROM_CONTAINER_MIN_MB = 2048;

const MAX_OLD_SPACE = /^--max[-_]old[-_]space[-_]size=(\d+)$/;

export type GatewayHeapSource = "env" | "node_options" | "container" | "v8_default";

export interface GatewayHeapPlan {
  /** The --max-old-space-size to add to NODE_OPTIONS, or null to add none. */
  flagMb: number | null;
  /** The ceiling the gateway runs with (MB): the flag, or our best estimate. */
  effectiveMb: number;
  source: GatewayHeapSource;
  /** The container's memory limit (MB), when known. */
  containerMb: number | null;
}

/** The --max-old-space-size already in a NODE_OPTIONS string (last one wins). */
export function maxOldSpaceFromNodeOptions(nodeOptions: string | undefined): number | null {
  let found: number | null = null;
  for (const part of (nodeOptions ?? "").split(/\s+/)) {
    const m = MAX_OLD_SPACE.exec(part);
    if (m) found = Number(m[1]);
  }
  return found !== null && found > 0 ? found : null;
}

/** NODE_OPTIONS with any --max-old-space-size replaced by `mb` (null: unchanged). */
export function withMaxOldSpace(nodeOptions: string | undefined, mb: number | null): string | undefined {
  if (mb === null) return nodeOptions;
  const kept = (nodeOptions ?? "").split(/\s+/).filter((part) => part && !MAX_OLD_SPACE.test(part));
  return [...kept, `--max-old-space-size=${mb}`].join(" ");
}

export function planGatewayHeap(input: {
  /** OPENCLAW_GATEWAY_HEAP_MB; undefined when unset, 0 to leave it to V8. */
  configuredMb?: number | undefined;
  /** The container's NODE_OPTIONS, which the gateway inherits. */
  nodeOptions?: string | undefined;
  /** The container's memory limit, or null when unknown. */
  containerBytes: number | null;
  /** The ceiling V8 picks on this host with no flag (MB). */
  v8DefaultMb: number;
}): GatewayHeapPlan {
  const containerMb = input.containerBytes ? Math.floor(input.containerBytes / MB) : null;
  const inherited = maxOldSpaceFromNodeOptions(input.nodeOptions);
  if (input.configuredMb !== undefined && input.configuredMb > 0) {
    const mb = Math.floor(input.configuredMb);
    return { flagMb: mb, effectiveMb: mb, source: "env", containerMb };
  }
  if (inherited !== null) {
    return { flagMb: null, effectiveMb: inherited, source: "node_options", containerMb };
  }
  if (input.configuredMb === undefined && containerMb !== null && containerMb >= SIZE_FROM_CONTAINER_MIN_MB) {
    const mb = Math.min(
      GATEWAY_HEAP_MAX_MB,
      Math.max(GATEWAY_HEAP_MIN_MB, Math.floor(containerMb * GATEWAY_HEAP_SHARE)),
    );
    return { flagMb: mb, effectiveMb: mb, source: "container", containerMb };
  }
  return { flagMb: null, effectiveMb: input.v8DefaultMb, source: "v8_default", containerMb };
}

/**
 * The container's memory limit: the cgroup limit when there is one, else the
 * host's memory. Never more than the host has.
 */
export function containerMemoryBytes(): number | null {
  const total = totalmem();
  const constrained =
    typeof process.constrainedMemory === "function" ? Number(process.constrainedMemory()) : 0;
  if (Number.isFinite(constrained) && constrained > 0 && (total <= 0 || constrained <= total)) {
    return constrained;
  }
  return total > 0 ? total : null;
}

/** The heap ceiling V8 gave this process; the gateway gets the same with no flag. */
export function v8DefaultHeapMb(): number {
  return Math.floor(getHeapStatistics().heap_size_limit / MB);
}

/** The plan for this container, from its environment. */
export function gatewayHeapPlanFromEnv(
  configuredMb: number | undefined,
  nodeOptions: string | undefined = process.env.NODE_OPTIONS,
): GatewayHeapPlan {
  return planGatewayHeap({
    configuredMb,
    nodeOptions,
    containerBytes: containerMemoryBytes(),
    v8DefaultMb: v8DefaultHeapMb(),
  });
}
