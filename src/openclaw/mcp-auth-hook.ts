import diagnosticsChannel from "node:diagnostics_channel";

/**
 * Runs inside the openclaw gateway (installed by ./knox-gateway-preload.ts):
 * adds the gateway MCP auth header (./gateway-auth.ts GATEWAY_MCP_AUTH_HEADER)
 * to every HTTP request the gateway makes to the shim's MCP forwarders.
 *
 * openclaw's MCP client sends the headers it reads from openclaw.json, and
 * that file is readable by the exec and read tools. So it holds no credential
 * for these routes; the credential is the plugin loopback token, which only
 * the gateway's memory holds, and it is added here, below openclaw.
 *
 * How: undici publishes every request it creates on the `undici:request:create`
 * diagnostics channel before sending it, and `request.addHeader()` is its
 * supported way to add a header there. Channels are global by name, so this
 * covers openclaw's own undici copy (its MCP transports fetch through it) and
 * Node's built-in fetch alike, whatever dispatcher openclaw installs.
 *
 * Only requests to the shim's loopback origin and the forwarder paths get the
 * header: nothing else the gateway fetches ever sees the token.
 */

export const UNDICI_REQUEST_CREATE = "undici:request:create";

/** Path prefixes of the shim's MCP forwarders (../shim/platform-mcp-forward.ts, ../shim/mcp-forward.ts). */
export const MCP_FORWARD_PATHS: readonly string[] = ["/internal/platform-mcp", "/internal/mcp-forward/"];

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** True when a request to `origin` + `path` is one of the shim's MCP forwarder routes on `port`. */
export function isShimMcpRequest(origin: unknown, path: unknown, port: string | number): boolean {
  if (origin == null || typeof path !== "string") return false;
  let url: URL;
  try {
    url = new URL(String(origin));
  } catch {
    return false;
  }
  if (url.protocol !== "http:" || !LOOPBACK_HOSTS.has(url.hostname)) return false;
  if (url.port !== String(port)) return false;
  const pathname = path.split("?")[0]!;
  return MCP_FORWARD_PATHS.some((p) =>
    p.endsWith("/") ? pathname.startsWith(p) : pathname === p || pathname.startsWith(`${p}/`),
  );
}

interface UndiciRequestLike {
  origin?: unknown;
  path?: unknown;
  addHeader?: (name: string, value: string) => unknown;
}

export interface McpAuthHookOptions {
  /** The shim's HTTP port (AGENT_HTTP_PORT). */
  port: string | number;
  token: string;
  header: string;
}

/** Subscribe the hook; returns an unsubscribe function. */
export function installMcpAuthHook(opts: McpAuthHookOptions): () => void {
  const onCreate = (message: unknown): void => {
    const request = (message as { request?: UndiciRequestLike } | null)?.request;
    if (!request || typeof request.addHeader !== "function") return;
    if (!isShimMcpRequest(request.origin, request.path, opts.port)) return;
    try {
      request.addHeader(opts.header, opts.token);
    } catch {
      /* the request goes without it and the shim refuses it */
    }
  };
  diagnosticsChannel.subscribe(UNDICI_REQUEST_CREATE, onCreate);
  return () => {
    diagnosticsChannel.unsubscribe(UNDICI_REQUEST_CREATE, onCreate);
  };
}
