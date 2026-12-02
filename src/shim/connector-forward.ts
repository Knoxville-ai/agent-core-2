import type { IncomingMessage, ServerResponse } from "node:http";

import type { AgentEnv } from "../env.js";
import { isPlatformForwardAuth } from "../openclaw/gateway-auth.js";
import { HttpError } from "./auth.js";
import {
  platformMcpForwarded,
  proxyToConsole,
  readRaw,
  redeemStamps,
  refuseCall,
  type ConsoleSession,
  type ForwardDeps,
} from "./platform-mcp-forward.js";
import { consoleHostedConnectorUrls } from "./tool-approvals.js";

/**
 * Console-hosted connectors, through the shim (AGENT_CONNECTOR_SESSION_FORWARD).
 *
 * An OAuth custom connector the console hosts (`${PLATFORM_MCP_URL}/remote_mcp/
 * <connection>`) is a proxy in front of a remote MCP server, e.g. Odoo. When
 * that connector is shared and set to act as the person asking, the console
 * must know which session each tool call comes from: it reads
 * `X-Agent-Session-Conversation` / `X-Agent-Session-Task`, as it does for its
 * own tools (console docs/connector-on-behalf-of.md). openclaw's MCP client
 * sends the same fixed headers for every session, so with the switch on each
 * console-hosted connector is pointed at `/internal/connector-mcp/<server>`
 * instead, with the console MCP forward token. This route:
 *
 *   - forwards to that connector's own console URL, only ever one under
 *     PLATFORM_MCP_URL (so the forward token can't send the platform token
 *     anywhere else), with the agent's platform token in place of the forward
 *     token;
 *   - takes the runtime's single-use session ticket off each tools/call and
 *     redeems it, in this server's scope only, for the session's headers. The
 *     knox-session-policy plugin stamps it when the shim's tool policy allowed
 *     the call (routes-policy.ts). A stamped call whose ticket doesn't redeem is
 *     refused here; an unstamped one goes on naming no session, and a connector
 *     that acts for people then refuses it at the console;
 *   - streams the answer back, MCP transport headers only.
 *
 * Off (the default), the config and every connector call are unchanged.
 */

export const CONNECTOR_FORWARD_PATH = "/internal/connector-mcp";

/** The ticket scope for one console-hosted connector. */
export function connectorScope(server: string): string {
  return `connector:${server}`;
}

type ConnectorEnv = Pick<
  AgentEnv,
  | "PLATFORM_MCP_URL"
  | "PLATFORM_API_TOKEN"
  | "OPENCLAW_GATEWAY_TOKEN"
  | "OPENCLAW_MCP_SERVERS"
  | "AGENT_PLATFORM_MCP_FORWARD"
  | "AGENT_CONNECTOR_SESSION_FORWARD"
>;

/** Whether console-hosted connectors go through the shim. */
export function connectorForwardEnabled(env: Omit<ConnectorEnv, "OPENCLAW_MCP_SERVERS" | "OPENCLAW_GATEWAY_TOKEN">): boolean {
  return env.AGENT_CONNECTOR_SESSION_FORWARD === true && platformMcpForwarded(env);
}

/** The connectors forwarded through the shim, by server name, with their console URL. Empty when off. */
export function forwardedConnectors(env: ConnectorEnv): Map<string, string> {
  if (!connectorForwardEnabled(env)) return new Map();
  return consoleHostedConnectorUrls(env.OPENCLAW_MCP_SERVERS, env.PLATFORM_MCP_URL);
}

/** The loopback URL openclaw.json points a forwarded connector at. */
export function connectorForwardUrl(port: number | string, server: string): string {
  return `http://127.0.0.1:${port}${CONNECTOR_FORWARD_PATH}/${encodeURIComponent(server)}`;
}

/** True for a path this route serves: `/internal/connector-mcp/<server>`. */
export function isConnectorForwardPath(path: string): boolean {
  if (!path.startsWith(`${CONNECTOR_FORWARD_PATH}/`)) return false;
  const rest = path.slice(CONNECTOR_FORWARD_PATH.length + 1);
  return rest.length > 0 && !rest.includes("/");
}

export interface ConnectorForwardDeps extends Omit<ForwardDeps, "env"> {
  env: ConnectorEnv;
}

export async function handleConnectorForward(
  req: IncomingMessage,
  res: ServerResponse,
  deps: ConnectorForwardDeps,
  path: string,
): Promise<void> {
  const { env } = deps;
  if (!isPlatformForwardAuth(req.headers.authorization, env)) throw new HttpError(401, "invalid forward token");
  if (!isConnectorForwardPath(path)) throw new HttpError(404, "not found");
  if (!env.PLATFORM_API_TOKEN) throw new HttpError(503, "platform MCP not configured");
  let server: string;
  try {
    server = decodeURIComponent(path.slice(CONNECTOR_FORWARD_PATH.length + 1));
  } catch {
    throw new HttpError(404, "not found");
  }
  const target = forwardedConnectors(env).get(server);
  if (!target) throw new HttpError(404, "not a forwarded connector");
  const method = (req.method ?? "GET").toUpperCase();
  if (!["GET", "POST", "DELETE"].includes(method)) throw new HttpError(405, "method not allowed");

  let body: Buffer | undefined;
  let session: ConsoleSession = { conversationId: null, taskId: null };
  if (method === "POST") {
    const redeemed = redeemStamps(await readRaw(req), deps, connectorScope(server), "connector MCP forward");
    if (!redeemed.ok) return refuseCall(res, redeemed.id);
    body = redeemed.body;
    session = redeemed.session;
  }
  await proxyToConsole(req, res, {
    method,
    target,
    body,
    session,
    platformToken: env.PLATFORM_API_TOKEN,
    fetchImpl: deps.fetchImpl,
    label: "connector MCP forward",
  });
}
