/**
 * Preloaded into the openclaw gateway process (`NODE_OPTIONS=--import=<this>`,
 * set by ./gateway-process.ts) before openclaw itself loads.
 *
 * 1. Makes the gateway non-dumpable and sets no_new_privs (see
 *    ./process-hardening.ts), so the exec tool's commands — the gateway's own
 *    children, same uid — cannot read the gateway's environment or memory, and
 *    cannot gain privileges through setuid binaries.
 * 2. Receives the plugin loopback token from the pipe the shim passed as fd 3
 *    and keeps it in a process-local slot for the knox plugins (see
 *    ./gateway-auth.ts). It is never in any environment.
 * 3. Adds that token, as the gateway MCP auth header, to each request the
 *    gateway makes to the shim's MCP forwarders (./mcp-auth-hook.ts), so
 *    openclaw.json needs no MCP credential an exec command could read.
 * 4. Removes its own `--import` from NODE_OPTIONS so nothing the gateway
 *    starts inherits the preload.
 *
 * Never throws: a failure is logged and the gateway starts as before.
 */
import { closeSync, readFileSync } from "node:fs";

import { GATEWAY_MCP_AUTH_HEADER, PLUGIN_TOKEN_FD_ENV, PLUGIN_TOKEN_SLOT } from "./gateway-auth.js";
import { installMcpAuthHook } from "./mcp-auth-hook.js";
import { hardenProcess } from "./process-hardening.js";
import { receivePluginToken, stripPreloadFromNodeOptions } from "./preload-options.js";

function line(level: "info" | "error", msg: string, extra: Record<string, unknown>): void {
  process.stderr.write(
    JSON.stringify({ ts: new Date().toISOString(), level, msg, ...extra }) + "\n",
  );
}

let hardening: Record<string, unknown> = {};
try {
  hardening = { ...hardenProcess({ noNewPrivs: true }) };
} catch (err) {
  hardening = { error: `hardening threw: ${String(err)}` };
}

const pluginToken = receivePluginToken({
  env: process.env,
  fdEnv: PLUGIN_TOKEN_FD_ENV,
  slot: PLUGIN_TOKEN_SLOT,
  target: process,
  read: (fd) => readFileSync(fd, "utf8"),
  close: (fd) => closeSync(fd),
});

let mcpAuthHook = false;
if (pluginToken) {
  try {
    const token = (process as unknown as Record<symbol, unknown>)[Symbol.for(PLUGIN_TOKEN_SLOT)];
    const port = process.env.AGENT_HTTP_PORT || "8080";
    if (typeof token === "string" && token) {
      installMcpAuthHook({ port, token, header: GATEWAY_MCP_AUTH_HEADER });
      mcpAuthHook = true;
    }
  } catch (err) {
    hardening = { ...hardening, mcpAuthHookError: String(err) };
  }
}

const rest = stripPreloadFromNodeOptions(process.env.NODE_OPTIONS);
if (rest === undefined) delete process.env.NODE_OPTIONS;
else process.env.NODE_OPTIONS = rest;

line(hardening.error || !pluginToken || !mcpAuthHook ? "error" : "info", "gateway process hardening", {
  ...hardening,
  pluginToken,
  mcpAuthHook,
});
