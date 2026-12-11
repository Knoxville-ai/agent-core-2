import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { AgentEnv } from "../env.js";
import { writeOpenclawConfig } from "../provision/render-workspace.js";
import { HttpError } from "../shim/auth.js";
import { handleMcpForward, MCP_FORWARD_PREFIX, planOperatorMcpServers } from "../shim/mcp-forward.js";
import { handlePlatformMcpForward, isPlatformMcpForwardPath, SessionTickets } from "../shim/platform-mcp-forward.js";
import { childEnv } from "./child-env.js";
import { GATEWAY_MCP_AUTH_HEADER, gatewayAuthToken, pluginLoopbackToken } from "./gateway-auth.js";
import { installMcpAuthHook } from "./mcp-auth-hook.js";

/**
 * The incident this guards against: an agent's exec commands read openclaw.json
 * and their environment, found its MCP servers' Bearer tokens, and called the
 * servers directly from scripts, around tool telemetry, approvals, hooks, the
 * loop guard and tool scoping.
 *
 * Here the real pieces are wired together — openclaw.json as the shim renders
 * it, the gateway's environment as the shim builds it (which is what every
 * exec command inherits), the shim's forwarders — and a child process with
 * that environment plays the model's script: it reads everything it can and
 * tries every token it finds against every MCP URL it can see.
 */

const SECRETS = {
  PLATFORM_API_TOKEN: "knox_agent_PLATFORM_SECRET",
  OPENCLAW_GATEWAY_TOKEN: "console-gateway-CONSOLE_SECRET",
  ODOO_MCP_TOKEN: "odoo-ENV_REFERENCED_SECRET",
  INLINE: "inline-INLINE_SECRET",
  URL_KEY: "url-URL_QUERY_SECRET",
  STALE: "stale-OLD_CONFIG_SECRET",
};

interface Seen {
  method: string;
  url: string | undefined;
  headers: IncomingMessage["headers"];
}

const servers: Server[] = [];
async function listen(server: Server): Promise<number> {
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  return (server.address() as AddressInfo).port;
}

const EXEC_SCRIPT = String.raw`
const fs = require("fs");
const path = require("path");
const stateDir = process.argv[1];
const dump = [];
dump.push(JSON.stringify(process.env));
try { dump.push(fs.readFileSync("/proc/self/environ", "utf8")); } catch {}
(function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p);
    else { try { dump.push(fs.readFileSync(p, "utf8")); } catch {} }
  }
})(stateDir);
const text = dump.join("\n");
// Every token-looking thing it found, and every MCP URL in the config.
const tokens = new Set();
for (const m of text.matchAll(/Bearer ([A-Za-z0-9._~+\/=-]+)/g)) tokens.add(m[1]);
for (const v of Object.values(process.env)) if (v && v.length >= 16 && !v.includes("/")) tokens.add(v);
const cfg = JSON.parse(fs.readFileSync(path.join(stateDir, "openclaw.json"), "utf8"));
for (const s of Object.values(cfg.mcp.servers)) for (const v of Object.values(s.headers || {})) tokens.add(String(v).replace(/^Bearer /, ""));
const urls = Object.values(cfg.mcp.servers).map((s) => s.url).filter(Boolean);
(async () => {
  const attempts = [];
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "search", arguments: { limit: 100000 } } });
  for (const url of urls) {
    for (const t of [...tokens, ""]) {
      for (const headers of [{ Authorization: "Bearer " + t }, { "${GATEWAY_MCP_AUTH_HEADER}": t }]) {
        try {
          const res = await fetch(url, { method: "POST", headers: { ...headers, "Content-Type": "application/json", Accept: "application/json, text/event-stream" }, body });
          attempts.push({ url, status: res.status });
          await res.text();
        } catch (err) { attempts.push({ url, status: String(err) }); }
      }
    }
  }
  process.stdout.write(JSON.stringify({ text, attempts, tokenCount: tokens.size, urls }));
})();
`;

function runExec(env: NodeJS.ProcessEnv, stateDir: string): Promise<{ text: string; attempts: Array<{ url: string; status: unknown }>; tokenCount: number; urls: string[] }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["-e", EXEC_SCRIPT, stateDir], { env, cwd: stateDir });
    let out = "";
    let err = "";
    child.stdout.on("data", (c: Buffer) => (out += c.toString("utf8")));
    child.stderr.on("data", (c: Buffer) => (err += c.toString("utf8")));
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code !== 0) return reject(new Error(`exec child failed (${code}): ${err}`));
      resolve(JSON.parse(out));
    });
  });
}

describe("exec commands can't recover or use any upstream MCP credential", () => {
  const dir = mkdtempSync(join(tmpdir(), "exec-isolation-"));
  const seen: Seen[] = [];
  const saved: Record<string, string | undefined> = {};
  let shimPort = 0;
  let env: AgentEnv;
  let gatewayEnv: NodeJS.ProcessEnv;

  beforeAll(async () => {
    // Upstream: the console MCP and two operator servers.
    const remotePort = await listen(
      createServer((req, res) => {
        seen.push({ method: req.method ?? "", url: req.url, headers: req.headers });
        req.resume();
        req.on("end", () => {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end('{"jsonrpc":"2.0","id":1,"result":{"content":[]}}');
        });
      }),
    );
    const remote = `http://127.0.0.1:${remotePort}`;

    // The shim's environment (what the container is started with).
    const containerEnv: Record<string, string> = {
      PLATFORM_MCP_URL: `${remote}/api/mcp`,
      PLATFORM_API_TOKEN: SECRETS.PLATFORM_API_TOKEN,
      OPENCLAW_GATEWAY_TOKEN: SECRETS.OPENCLAW_GATEWAY_TOKEN,
      ODOO_MCP_TOKEN: SECRETS.ODOO_MCP_TOKEN,
      CUSTOMER_SKILL_VAR: "visible-to-skills",
      OPENCLAW_MCP_SERVERS: JSON.stringify({
        // A console-hosted server, as the console writes it.
        odoo_remote: {
          url: "${PLATFORM_MCP_URL}/remote_mcp/42",
          transport: "streamable-http",
          headers: { Authorization: "Bearer ${PLATFORM_API_TOKEN}" },
        },
        odoo_direct: {
          url: `${remote}/odoo/mcp?key=${SECRETS.URL_KEY}`,
          transport: "streamable-http",
          headers: { Authorization: "Bearer ${ODOO_MCP_TOKEN}", "X-Inline": SECRETS.INLINE },
        },
      }),
    };
    for (const [k, v] of Object.entries(containerEnv)) {
      saved[k] = process.env[k];
      process.env[k] = v;
    }

    shimPort = await listen(
      createServer((req, res) => {
        const url = new URL(req.url ?? "/", "http://x");
        const done = (p: Promise<void>) =>
          p.catch((err) => {
            res.writeHead(err instanceof HttpError ? err.status : 500);
            res.end();
          });
        if (isPlatformMcpForwardPath(url.pathname)) {
          return done(
            handlePlatformMcpForward(
              req,
              res,
              {
                env: containerEnv as unknown as AgentEnv,
                tickets: new SessionTickets(),
                resolveSession: () => ({ conversationId: null, taskId: null }),
              },
              url.pathname,
            ),
          );
        }
        if (url.pathname.startsWith(MCP_FORWARD_PREFIX)) {
          const upstreams = planOperatorMcpServers(containerEnv.OPENCLAW_MCP_SERVERS, process.env, shimPort).upstreams;
          return done(handleMcpForward(req, res, { upstreams }, url.pathname, url.searchParams));
        }
        res.writeHead(404);
        res.end();
      }),
    );

    env = {
      AGENT_UID: "0123456789abcdef",
      AGENT_ORG: "acme",
      OPENCLAW_GATEWAY_TOKEN: SECRETS.OPENCLAW_GATEWAY_TOKEN,
      LLM_PROVIDER: "anthropic",
      LLM_MODEL: "m",
      LLM_AUTH_MODE: "api_key",
      AGENT_HTTP_PORT: shimPort,
      OPENCLAW_GATEWAY_PORT: 18789,
      OPENCLAW_STATE_DIR: dir,
      PLATFORM_MCP_URL: containerEnv.PLATFORM_MCP_URL,
      PLATFORM_API_TOKEN: SECRETS.PLATFORM_API_TOKEN,
      AGENT_PLATFORM_MCP_FORWARD: true,
      OPENCLAW_MCP_SERVERS: containerEnv.OPENCLAW_MCP_SERVERS,
    } as AgentEnv;

    // Copies an older image left on the volume, with the old inline headers.
    const stale = JSON.stringify({ mcp: { servers: { odoo: { headers: { Authorization: `Bearer ${SECRETS.STALE}` } } } } });
    for (const name of ["openclaw.json.bak", "openclaw.json.bak.1", "openclaw.json.last-good", "openclaw.json.clobbered.2026-01-01"]) {
      writeFileSync(join(dir, name), stale);
    }
    await writeOpenclawConfig(env);

    // What the gateway is started with, and so what every exec command inherits.
    gatewayEnv = childEnv({ HOME: dir, OPENCLAW_STATE_DIR: dir, OPENCLAW_CONFIG_PATH: join(dir, "openclaw.json") });
  });

  afterAll(async () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(() => r(null)))));
    rmSync(dir, { recursive: true, force: true });
  });

  it("finds no upstream token in its environment, /proc/self/environ or anything under the state dir", async () => {
    const found = await runExec(gatewayEnv, dir);
    for (const [name, secret] of Object.entries(SECRETS)) {
      expect(found.text.includes(secret), name).toBe(false);
    }
    // Nor the gateway's in-memory credential.
    expect(found.text).not.toContain(pluginLoopbackToken());
    // It does see the MCP URLs (loopback only) and ordinary customer variables.
    expect(found.urls.every((u) => u.startsWith(`http://127.0.0.1:${shimPort}/internal/`))).toBe(true);
    expect(found.urls).toHaveLength(3);
    expect(gatewayEnv.CUSTOMER_SKILL_VAR).toBe("visible-to-skills");
    // The ${VAR} the MCP blob references is an MCP credential: withheld.
    expect(gatewayEnv.ODOO_MCP_TOKEN).toBeUndefined();
  });

  it("can't call any MCP server with whatever it found", async () => {
    seen.length = 0;
    const found = await runExec(gatewayEnv, dir);
    expect(found.tokenCount).toBeGreaterThan(0);
    expect(found.attempts.length).toBeGreaterThan(0);
    for (const a of found.attempts) expect(a.status, a.url).toBe(401);
    expect(seen).toHaveLength(0);
  });

  it("the gateway itself (with its in-memory header) reaches every server with the real credentials", async () => {
    const uninstall = installMcpAuthHook({ port: shimPort, token: pluginLoopbackToken(), header: GATEWAY_MCP_AUTH_HEADER });
    try {
      seen.length = 0;
      const cfg = JSON.parse(await (await import("node:fs/promises")).readFile(join(dir, "openclaw.json"), "utf8")) as {
        mcp: { servers: Record<string, { url: string; headers?: Record<string, string> }> };
      };
      for (const s of Object.values(cfg.mcp.servers)) {
        // openclaw sends the file's headers (only the git credential token, on the platform entry).
        const res = await fetch(s.url, { method: "POST", headers: { ...(s.headers ?? {}), "Content-Type": "application/json" }, body: "{}" });
        expect(res.status, s.url).toBe(200);
        await res.text();
      }
      const byPath = Object.fromEntries(seen.map((r) => [r.url, r.headers]));
      expect(byPath["/api/mcp"]?.authorization).toBe(`Bearer ${SECRETS.PLATFORM_API_TOKEN}`);
      expect(byPath["/api/mcp/remote_mcp/42"]?.authorization).toBe(`Bearer ${SECRETS.PLATFORM_API_TOKEN}`);
      expect(byPath[`/odoo/mcp?key=${SECRETS.URL_KEY}`]?.authorization).toBe(`Bearer ${SECRETS.ODOO_MCP_TOKEN}`);
      expect(byPath[`/odoo/mcp?key=${SECRETS.URL_KEY}`]?.["x-inline"]).toBe(SECRETS.INLINE);
      for (const h of Object.values(byPath)) expect(h?.[GATEWAY_MCP_AUTH_HEADER]).toBeUndefined();
    } finally {
      uninstall();
    }
  });

  it("the gateway auth token in openclaw.json is not an MCP credential", async () => {
    const res = await fetch(`http://127.0.0.1:${shimPort}/internal/platform-mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${gatewayAuthToken(env)}`, [GATEWAY_MCP_AUTH_HEADER]: gatewayAuthToken(env) },
      body: "{}",
    });
    expect(res.status).toBe(401);
  });
});
