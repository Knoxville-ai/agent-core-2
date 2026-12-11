import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";

import { log } from "../log.js";
import { GATEWAY_MCP_AUTH_HEADER, isGatewayMcpAuth } from "../openclaw/gateway-auth.js";
import { HttpError } from "./auth.js";
import { PASS_REQUEST_HEADERS, PASS_RESPONSE_HEADERS, readRaw } from "./platform-mcp-forward.js";

/**
 * Operator MCP servers (OPENCLAW_MCP_SERVERS), through the shim.
 *
 * openclaw's MCP client reads each server's URL and headers from openclaw.json,
 * which every process of the agent uid can read — the exec and read tools
 * included. Written as configured, an `Authorization: Bearer …` header there
 * let the model's own scripts call the server directly, around tool-call
 * telemetry, approvals, the before_tool_call hooks, the loop guard and tool
 * scoping.
 *
 * So the shim keeps every HTTP server's real URL and headers in its own memory
 * (the shim is non-dumpable), and openclaw.json points each server at
 * `http://127.0.0.1:<AGENT_HTTP_PORT>/internal/mcp-forward/<name>` with no
 * headers. This route requires the gateway MCP auth header, which only the
 * gateway can add (../openclaw/mcp-auth-hook.ts), then forwards the request
 * with the server's configured headers and streams the answer back.
 *
 * SSE servers (the legacy transport) announce where to POST in an `endpoint`
 * event; that URL is rewritten to this route (`?knox_endpoint=<path>`), so the
 * POSTs come through here too, and only ever to the server's own origin.
 *
 * stdio servers (`command`) are child processes of the gateway, not HTTP, and
 * are written to openclaw.json unchanged (see planOperatorMcpServers).
 */

export const MCP_FORWARD_PREFIX = "/internal/mcp-forward/";
/** Query parameter carrying an SSE server's announced POST endpoint. */
export const ENDPOINT_PARAM = "knox_endpoint";

/** Server name reserved for the console MCP (../provision/render-workspace.ts). */
const RESERVED_SERVER = "knoxville_platform";

/** Env names never withheld from children even when the MCP blob mentions them. */
const RUNTIME_ESSENTIALS = new Set(["PATH", "HOME", "USER", "LANG", "LC_ALL", "TZ", "TMPDIR", "NODE_ENV", "NODE_OPTIONS"]);

export interface McpUpstream {
  url: string;
  headers: Record<string, string>;
}

export interface OperatorMcpPlan {
  /** `mcp.servers` entries for openclaw.json (no upstream URL or header). */
  openclaw: Record<string, unknown>;
  /** What the forwarder sends each HTTP server, by name. Shim memory only. */
  upstreams: Map<string, McpUpstream>;
  /** stdio servers, written to openclaw.json as configured. */
  stdio: string[];
  /** True when the blob tried to define the reserved console MCP entry. */
  reserved: boolean;
  error?: string;
}

/**
 * Parse the OPENCLAW_MCP_SERVERS env blob: a JSON object keyed by server
 * name, each value an openclaw MCP server config (`{ url, transport,
 * headers?, … }`). String values may embed `${VAR}` references, expanded from
 * `envSource` (default `process.env`) so a secret can be kept in its own
 * credential-bound env var instead of inlined.
 *
 * Never throws: a malformed blob yields `{ servers: {}, error }` so the caller
 * can log and boot without the extra servers rather than crash. Non-object
 * entries are skipped.
 */
export function parseExtraMcpServers(
  raw: string | undefined,
  envSource: Record<string, string | undefined> = process.env,
): { servers: Record<string, unknown>; error?: string } {
  if (!raw || !raw.trim()) return { servers: {} };

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    return {
      servers: {},
      error: `OPENCLAW_MCP_SERVERS is not valid JSON: ${(e as Error).message}`,
    };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return {
      servers: {},
      error: "OPENCLAW_MCP_SERVERS must be a JSON object of { name: serverConfig }",
    };
  }

  const expand = (value: unknown): unknown => {
    if (typeof value === "string") {
      return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, name: string) => envSource[name] ?? "");
    }
    if (Array.isArray(value)) return value.map(expand);
    if (value && typeof value === "object") {
      return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, expand(v)]));
    }
    return value;
  };

  const servers: Record<string, unknown> = {};
  for (const [name, cfg] of Object.entries(parsed as Record<string, unknown>)) {
    // Skip junk (null, arrays, scalars) — a server config must be an object.
    if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) continue;
    servers[name] = expand(cfg);
  }
  return { servers };
}

/** The loopback URL openclaw uses for operator server `name`. */
export function mcpForwardUrl(port: string | number, name: string): string {
  return `http://127.0.0.1:${port}${MCP_FORWARD_PREFIX}${encodeURIComponent(name)}`;
}

function stringHeaders(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "string") out[k] = v;
    else if (typeof v === "number" || typeof v === "boolean") out[k] = String(v);
  }
  return out;
}

/**
 * Split OPENCLAW_MCP_SERVERS into what openclaw.json gets and what only the
 * shim keeps. Every server with a `url` (and no stdio `command`, which openclaw
 * would launch instead) is pointed at the loopback forwarder with no headers;
 * its expanded URL and headers go to `upstreams`.
 */
export function planOperatorMcpServers(
  raw: string | undefined,
  envSource: Record<string, string | undefined>,
  port: string | number,
): OperatorMcpPlan {
  const parsed = parseExtraMcpServers(raw, envSource);
  const plan: OperatorMcpPlan = { openclaw: {}, upstreams: new Map(), stdio: [], reserved: false };
  if (parsed.error) plan.error = parsed.error;
  for (const [name, value] of Object.entries(parsed.servers)) {
    if (name === RESERVED_SERVER) {
      plan.reserved = true;
      continue;
    }
    const cfg = value as Record<string, unknown>;
    const isStdio = typeof cfg.command === "string" && cfg.command.trim() !== "";
    if (isStdio || typeof cfg.url !== "string" || !cfg.url.trim()) {
      if (isStdio) plan.stdio.push(name);
      plan.openclaw[name] = cfg;
      continue;
    }
    const { headers, url: _url, ...rest } = cfg;
    void _url;
    plan.upstreams.set(name, { url: cfg.url.trim(), headers: stringHeaders(headers) });
    plan.openclaw[name] = { ...rest, url: mcpForwardUrl(port, name) };
  }
  return plan;
}

/**
 * Env names OPENCLAW_MCP_SERVERS references as `${VAR}`. They hold MCP server
 * credentials the shim now injects itself, so ../openclaw/child-env.ts keeps
 * them out of the gateway's (and so every exec command's) environment.
 */
export function mcpReferencedEnvNames(raw: string | undefined): Set<string> {
  const out = new Set<string>();
  if (!raw) return out;
  for (const m of raw.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g)) {
    if (!RUNTIME_ESSENTIALS.has(m[1]!)) out.add(m[1]!);
  }
  return out;
}

/** The operator server a forwarder path names, or null. */
export function mcpForwardServerName(path: string): string | null {
  if (!path.startsWith(MCP_FORWARD_PREFIX)) return null;
  const rest = path.slice(MCP_FORWARD_PREFIX.length);
  if (!rest || rest.includes("/")) return null;
  try {
    return decodeURIComponent(rest);
  } catch {
    return null;
  }
}

/** Where a forwarded request goes: the server URL, or (SSE) its announced endpoint on the same origin. */
export function upstreamTarget(upstream: McpUpstream, endpoint: string | null): string | null {
  if (endpoint === null) return upstream.url;
  if (!endpoint.startsWith("/") || endpoint.startsWith("//")) return null;
  try {
    const base = new URL(upstream.url);
    const target = new URL(endpoint, base);
    return target.origin === base.origin ? target.toString() : null;
  } catch {
    return null;
  }
}

/** Rewrite an SSE `endpoint` event's data (an upstream URL) to this route. */
export function rewriteEndpoint(data: string, upstream: McpUpstream, name: string): string {
  try {
    const base = new URL(upstream.url);
    const target = new URL(data.trim(), base);
    if (target.origin !== base.origin) return data;
    return `${MCP_FORWARD_PREFIX}${encodeURIComponent(name)}?${ENDPOINT_PARAM}=${encodeURIComponent(
      `${target.pathname}${target.search}`,
    )}`;
  } catch {
    return data;
  }
}

/**
 * A line-level transform of an SSE stream that rewrites the data of each
 * `endpoint` event (everything else passes through byte for byte).
 */
export function sseEndpointRewriter(rewrite: (data: string) => string): (chunk: string, flush: boolean) => string {
  let buffer = "";
  let inEndpoint = false;
  return (chunk, flush) => {
    buffer += chunk;
    let out = "";
    for (;;) {
      const nl = buffer.indexOf("\n");
      if (nl < 0) break;
      const line = buffer.slice(0, nl + 1);
      buffer = buffer.slice(nl + 1);
      const bare = line.replace(/\r?\n$/, "");
      const eol = line.slice(bare.length);
      if (bare === "") inEndpoint = false;
      else if (/^event:\s*endpoint\s*$/.test(bare)) inEndpoint = true;
      if (inEndpoint && bare.startsWith("data:")) {
        const value = bare.slice(5).replace(/^ /, "");
        out += `data: ${rewrite(value)}${eol}`;
        continue;
      }
      out += line;
    }
    if (flush) {
      out += buffer;
      buffer = "";
    }
    return out;
  };
}

export interface McpForwardDeps {
  upstreams: ReadonlyMap<string, McpUpstream>;
  fetchImpl?: typeof fetch;
}

export async function handleMcpForward(
  req: IncomingMessage,
  res: ServerResponse,
  deps: McpForwardDeps,
  path: string,
  search: URLSearchParams,
): Promise<void> {
  if (!isGatewayMcpAuth(req.headers[GATEWAY_MCP_AUTH_HEADER])) throw new HttpError(401, "invalid gateway MCP auth");
  const name = mcpForwardServerName(path);
  const upstream = name === null ? undefined : deps.upstreams.get(name);
  if (name === null || !upstream) throw new HttpError(404, "unknown MCP server");
  const method = (req.method ?? "GET").toUpperCase();
  if (!["GET", "POST", "DELETE"].includes(method)) throw new HttpError(405, "method not allowed");
  const target = upstreamTarget(upstream, search.get(ENDPOINT_PARAM));
  if (!target) throw new HttpError(400, "bad endpoint");

  const body = method === "POST" ? await readRaw(req) : undefined;
  const headers: Record<string, string> = {};
  for (const h of PASS_REQUEST_HEADERS) {
    const v = req.headers[h];
    if (typeof v === "string" && v) headers[h] = v;
  }
  for (const [k, v] of Object.entries(upstream.headers)) {
    const lower = k.toLowerCase();
    for (const existing of Object.keys(headers)) if (existing === lower) delete headers[existing];
    headers[k] = v;
  }

  const abort = new AbortController();
  res.on("close", () => abort.abort());
  let response: Response;
  try {
    response = await (deps.fetchImpl ?? fetch)(target, {
      method,
      headers,
      ...(body ? { body } : {}),
      signal: abort.signal,
    });
  } catch (err) {
    log.warn("MCP forward failed", { server: name, err: String(err) });
    if (!res.headersSent) {
      res.writeHead(502, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "MCP server unreachable" }));
    }
    return;
  }

  const out: Record<string, string> = {};
  for (const h of PASS_RESPONSE_HEADERS) {
    const v = response.headers.get(h);
    if (v) out[h] = v;
  }
  res.writeHead(response.status, out);
  if (!response.body) {
    res.end();
    return;
  }
  const stream = Readable.fromWeb(response.body as import("node:stream/web").ReadableStream<Uint8Array>);
  stream.on("error", () => {
    try {
      res.end();
    } catch {
      /* already closed */
    }
  });
  if (!(response.headers.get("content-type") ?? "").toLowerCase().includes("text/event-stream")) {
    stream.pipe(res);
    return;
  }
  const rewrite = sseEndpointRewriter((data) => rewriteEndpoint(data, upstream, name));
  stream.setEncoding("utf8");
  stream.on("data", (chunk: string) => {
    const text = rewrite(chunk, false);
    if (text) res.write(text);
  });
  stream.on("end", () => {
    const text = rewrite("", true);
    res.end(text || undefined);
  });
}
