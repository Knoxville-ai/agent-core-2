import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

import type { AgentEnv } from "../env.js";

/**
 * The two loopback credentials between the shim and the openclaw gateway, and
 * why neither is the console's OPENCLAW_GATEWAY_TOKEN.
 *
 * OPENCLAW_GATEWAY_TOKEN is the console's credential for this container's
 * operator routes (`/files`, `/skills`). It stays in the shim: it is not in the
 * gateway's environment (see ./child-env.ts) and not in openclaw.json.
 *
 * 1. Gateway auth token — shim → gateway. openclaw requires a token in
 *    openclaw.json (`gateway.auth.token`), and that file is readable by every
 *    process of the agent uid, so the shim writes a value DERIVED from
 *    OPENCLAW_GATEWAY_TOKEN (HMAC, one-way): stable across restarts, useless
 *    against the shim's own routes, and revealing nothing about the console's
 *    token.
 *
 * 2. Plugin loopback token — gateway plugins → shim `/internal/*` routes
 *    (delegated credentials, usage and tool telemetry, voice lookups). Random
 *    per shim process, never written to disk and never put in any
 *    environment: the shim hands it to the gateway over an inherited pipe
 *    (fd 3), the gateway's preload reads it into a process-local slot
 *    (`PLUGIN_TOKEN_SLOT`) before openclaw starts, and the gateway is
 *    non-dumpable. So exec commands — which can read openclaw.json and their
 *    own environment — cannot present it.
 */

const GATEWAY_AUTH_CONTEXT = "knox:openclaw-gateway-auth:v1";

/** `gateway.auth.token` in openclaw.json, and the bearer the shim sends the gateway. */
export function gatewayAuthToken(env: Pick<AgentEnv, "OPENCLAW_GATEWAY_TOKEN">): string {
  return createHmac("sha256", env.OPENCLAW_GATEWAY_TOKEN)
    .update(GATEWAY_AUTH_CONTEXT)
    .digest("base64url");
}

/** Env var naming the inherited fd the gateway reads the plugin token from. */
export const PLUGIN_TOKEN_FD_ENV = "KNOX_PLUGIN_TOKEN_FD";
/** The fd: stdio index 3 of the gateway child. */
export const PLUGIN_TOKEN_FD = 3;
/** Where the gateway's preload keeps the token (a symbol-keyed, non-enumerable
 *  property of `process`, shared by every module realm in the process). */
export const PLUGIN_TOKEN_SLOT = "knox.pluginLoopbackToken";

let pluginToken: string | null = null;

/** This shim process's plugin loopback token (generated on first use). */
export function pluginLoopbackToken(): string {
  pluginToken ??= randomBytes(32).toString("base64url");
  return pluginToken;
}

/** True when `authorization` is `Bearer <plugin loopback token>`. */
export function isPluginLoopbackAuth(authorization: string | undefined): boolean {
  if (!authorization || !authorization.startsWith("Bearer ")) return false;
  const presented = authorization.slice("Bearer ".length).trim();
  if (!presented) return false;
  const a = createHash("sha256").update(presented).digest();
  const b = createHash("sha256").update(pluginLoopbackToken()).digest();
  return timingSafeEqual(a, b);
}

/**
 * 3. Gateway MCP auth — openclaw's MCP client → the shim's MCP forwarders
 *    (`/internal/platform-mcp`, `/internal/mcp-forward/<server>`), which hold
 *    every MCP server's real URL and headers. openclaw.json is readable by
 *    every process of the agent uid (the exec and read tools included), so the
 *    credential for these routes is NOT in it: the gateway's preload adds this
 *    header, carrying the plugin loopback token above (memory only, gateway
 *    non-dumpable), to each request openclaw makes to those loopback paths
 *    (./mcp-auth-hook.ts). A command the model runs can read openclaw.json and
 *    its own environment, but cannot present it.
 */
export const GATEWAY_MCP_AUTH_HEADER = "x-knox-gateway-auth";

/** True when `value` (the GATEWAY_MCP_AUTH_HEADER request header) is the plugin loopback token. */
export function isGatewayMcpAuth(value: string | string[] | undefined): boolean {
  if (typeof value !== "string") return false;
  const presented = value.trim();
  if (!presented) return false;
  const a = createHash("sha256").update(presented).digest();
  const b = createHash("sha256").update(pluginLoopbackToken()).digest();
  return timingSafeEqual(a, b);
}

const PLATFORM_FORWARD_CONTEXT = "knox:platform-mcp-forward:v1";

/**
 * 4. Git credential token — the git credential helper (docker/git-credential-env,
 *    run by git inside exec commands) → shim
 *    `/internal/platform-mcp/github/git-credential`. The helper reads it from
 *    the knoxville_platform entry of openclaw.json, so like the gateway auth
 *    token it is DERIVED from OPENCLAW_GATEWAY_TOKEN (HMAC, its own context):
 *    stable and file-borne. Because exec commands can read it, it is accepted
 *    on that git credential route ONLY — never on the MCP route itself, which
 *    takes the gateway MCP auth above (../shim/platform-mcp-forward.ts).
 *    (The function keeps its historical name.)
 */
export function platformForwardToken(env: Pick<AgentEnv, "OPENCLAW_GATEWAY_TOKEN">): string {
  return createHmac("sha256", env.OPENCLAW_GATEWAY_TOKEN)
    .update(PLATFORM_FORWARD_CONTEXT)
    .digest("base64url");
}

/** True when `authorization` is `Bearer <git credential token>`. */
export function isPlatformForwardAuth(
  authorization: string | undefined,
  env: Pick<AgentEnv, "OPENCLAW_GATEWAY_TOKEN">,
): boolean {
  if (!authorization || !authorization.startsWith("Bearer ")) return false;
  const presented = authorization.slice("Bearer ".length).trim();
  if (!presented || !env.OPENCLAW_GATEWAY_TOKEN) return false;
  const a = createHash("sha256").update(presented).digest();
  const b = createHash("sha256").update(platformForwardToken(env)).digest();
  return timingSafeEqual(a, b);
}
