#!/usr/bin/env node
// Build-time patch for openclaw's bundle MCP runtime (openclaw pinned in
// package.json and the Dockerfile's global install).
//
// Each new session (a new conversation) connects to every MCP server the
// agent has and lists its tools before the first model call. openclaw did
// that ONE SERVER AT A TIME: Friday's four servers took ~6 s in a row, about
// half of the wait before a new conversation's first token. This runs the
// connect + list for all servers at once, so the start takes as long as the
// slowest server. Everything else is unchanged: server names are resolved in
// the original order, a server that fails is logged and left out exactly as
// before, and the catalog is assembled in the original server order, so tool
// names and the prompt are byte-for-byte the same (the prompt cache holds).
//
// Idempotent (a marker comment), and LOUD: if the code it patches is not found
// — e.g. after an openclaw bump — it exits non-zero and fails the image build.
//
// Usage: node docker/patch-mcp-parallel-start.mjs [openclawPackageDir ...]
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";

const MARKER = "/* knox-patch: mcp-parallel-start */";

// openclaw's sequential connect + list loop, verbatim.
const NEEDLE = "\t\t\t\tfor (const [serverName, rawServer] of Object.entries(loaded.mcpServers)) {\n\t\t\t\t\tfailIfDisposed();\n\t\t\t\t\tconst resolved = resolveMcpTransport(serverName, rawServer);\n\t\t\t\t\tif (!resolved) continue;\n\t\t\t\t\tconst safeServerName = sanitizeServerName(serverName, usedServerNames);\n\t\t\t\t\tif (safeServerName !== serverName) logWarn(`bundle-mcp: server key \"${serverName}\" registered as \"${safeServerName}\" for provider-safe tool names.`);\n\t\t\t\t\tconst client = new Client({\n\t\t\t\t\t\tname: \"openclaw-bundle-mcp\",\n\t\t\t\t\t\tversion: \"0.0.0\"\n\t\t\t\t\t}, { jsonSchemaValidator: createBundleMcpJsonSchemaValidator() });\n\t\t\t\t\tconst session = {\n\t\t\t\t\t\tserverName,\n\t\t\t\t\t\tclient,\n\t\t\t\t\t\ttransport: resolved.transport,\n\t\t\t\t\t\ttransportType: resolved.transportType,\n\t\t\t\t\t\tdetachStderr: resolved.detachStderr\n\t\t\t\t\t};\n\t\t\t\t\tsessions.set(serverName, session);\n\t\t\t\t\ttry {\n\t\t\t\t\t\tfailIfDisposed();\n\t\t\t\t\t\tawait connectWithTimeout(client, resolved.transport, resolved.connectionTimeoutMs);\n\t\t\t\t\t\tfailIfDisposed();\n\t\t\t\t\t\tconst listedTools = await listAllTools(client);\n\t\t\t\t\t\tfailIfDisposed();\n\t\t\t\t\t\tservers[serverName] = {\n\t\t\t\t\t\t\tserverName,\n\t\t\t\t\t\t\tlaunchSummary: resolved.description,\n\t\t\t\t\t\t\ttoolCount: listedTools.length\n\t\t\t\t\t\t};\n\t\t\t\t\t\tfor (const tool of listedTools) {\n\t\t\t\t\t\t\tconst toolName = tool.name.trim();\n\t\t\t\t\t\t\tif (!toolName) continue;\n\t\t\t\t\t\t\ttools.push({\n\t\t\t\t\t\t\t\tserverName,\n\t\t\t\t\t\t\t\tsafeServerName,\n\t\t\t\t\t\t\t\ttoolName,\n\t\t\t\t\t\t\t\ttitle: tool.title,\n\t\t\t\t\t\t\t\tdescription: normalizeOptionalString(tool.description),\n\t\t\t\t\t\t\t\tinputSchema: tool.inputSchema,\n\t\t\t\t\t\t\t\tfallbackDescription: `Provided by bundle MCP server \"${serverName}\" (${resolved.description}).`\n\t\t\t\t\t\t\t});\n\t\t\t\t\t\t}\n\t\t\t\t\t} catch (error) {\n\t\t\t\t\t\tif (!disposed) logWarn(`bundle-mcp: failed to start server \"${serverName}\" (${resolved.description}): ${redactErrorUrls(error)}`);\n\t\t\t\t\t\tawait disposeSession(session);\n\t\t\t\t\t\tsessions.delete(serverName);\n\t\t\t\t\t\tfailIfDisposed();\n\t\t\t\t\t}\n\t\t\t\t}\n";

const REPLACEMENT = "\t\t\t\t/* knox-patch: mcp-parallel-start */\n\t\t\t\tconst knoxPlans = [];\n\t\t\t\tfor (const [serverName, rawServer] of Object.entries(loaded.mcpServers)) {\n\t\t\t\t\tfailIfDisposed();\n\t\t\t\t\tconst resolved = resolveMcpTransport(serverName, rawServer);\n\t\t\t\t\tif (!resolved) continue;\n\t\t\t\t\tconst safeServerName = sanitizeServerName(serverName, usedServerNames);\n\t\t\t\t\tif (safeServerName !== serverName) logWarn(`bundle-mcp: server key \"${serverName}\" registered as \"${safeServerName}\" for provider-safe tool names.`);\n\t\t\t\t\tconst client = new Client({\n\t\t\t\t\t\tname: \"openclaw-bundle-mcp\",\n\t\t\t\t\t\tversion: \"0.0.0\"\n\t\t\t\t\t}, { jsonSchemaValidator: createBundleMcpJsonSchemaValidator() });\n\t\t\t\t\tconst session = {\n\t\t\t\t\t\tserverName,\n\t\t\t\t\t\tclient,\n\t\t\t\t\t\ttransport: resolved.transport,\n\t\t\t\t\t\ttransportType: resolved.transportType,\n\t\t\t\t\t\tdetachStderr: resolved.detachStderr\n\t\t\t\t\t};\n\t\t\t\t\tsessions.set(serverName, session);\n\t\t\t\t\tknoxPlans.push({ serverName, safeServerName, resolved, client, session });\n\t\t\t\t}\n\t\t\t\tconst knoxResults = await Promise.all(knoxPlans.map(async ({ serverName, resolved, client, session }) => {\n\t\t\t\t\ttry {\n\t\t\t\t\t\tfailIfDisposed();\n\t\t\t\t\t\tawait connectWithTimeout(client, resolved.transport, resolved.connectionTimeoutMs);\n\t\t\t\t\t\tfailIfDisposed();\n\t\t\t\t\t\treturn await listAllTools(client);\n\t\t\t\t\t} catch (error) {\n\t\t\t\t\t\tif (!disposed) logWarn(`bundle-mcp: failed to start server \"${serverName}\" (${resolved.description}): ${redactErrorUrls(error)}`);\n\t\t\t\t\t\tawait disposeSession(session);\n\t\t\t\t\t\tsessions.delete(serverName);\n\t\t\t\t\t\treturn null;\n\t\t\t\t\t}\n\t\t\t\t}));\n\t\t\t\tfailIfDisposed();\n\t\t\t\tknoxPlans.forEach(({ serverName, safeServerName, resolved }, index) => {\n\t\t\t\t\tconst listedTools = knoxResults[index];\n\t\t\t\t\tif (!listedTools) return;\n\t\t\t\t\tservers[serverName] = {\n\t\t\t\t\t\tserverName,\n\t\t\t\t\t\tlaunchSummary: resolved.description,\n\t\t\t\t\t\ttoolCount: listedTools.length\n\t\t\t\t\t};\n\t\t\t\t\tfor (const tool of listedTools) {\n\t\t\t\t\t\tconst toolName = tool.name.trim();\n\t\t\t\t\t\tif (!toolName) continue;\n\t\t\t\t\t\ttools.push({\n\t\t\t\t\t\t\tserverName,\n\t\t\t\t\t\t\tsafeServerName,\n\t\t\t\t\t\t\ttoolName,\n\t\t\t\t\t\t\ttitle: tool.title,\n\t\t\t\t\t\t\tdescription: normalizeOptionalString(tool.description),\n\t\t\t\t\t\t\tinputSchema: tool.inputSchema,\n\t\t\t\t\t\t\tfallbackDescription: `Provided by bundle MCP server \"${serverName}\" (${resolved.description}).`\n\t\t\t\t\t\t});\n\t\t\t\t\t}\n\t\t\t\t});\n";

export function patchSource(src) {
  if (src.includes(MARKER)) return { src, changed: false };
  const count = src.split(NEEDLE).length - 1;
  if (count !== 1) throw new Error(`bundle-mcp catalog loop: expected 1 match, found ${count}`);
  return { src: src.replace(NEEDLE, REPLACEMENT), changed: true };
}

export function patchOpenclawDir(packageDir) {
  const dist = join(packageDir, "dist");
  const hits = readdirSync(dist)
    .filter((f) => f.endsWith(".js"))
    .filter((f) => readFileSync(join(dist, f), "utf8").includes("function createSessionMcpRuntime(params) {"));
  if (hits.length !== 1) throw new Error(`expected 1 file defining createSessionMcpRuntime, found ${hits.length}`);
  const file = join(dist, hits[0]);
  const { src, changed } = patchSource(readFileSync(file, "utf8"));
  if (changed) writeFileSync(file, src);
  return { file, changed };
}

function defaultDirs() {
  const dirs = [];
  try {
    let dir = dirname(createRequire(import.meta.url).resolve("openclaw"));
    while (!existsSync(join(dir, "package.json")) ||
           JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).name !== "openclaw") {
      if (dirname(dir) === dir) throw new Error("no package root");
      dir = dirname(dir);
    }
    dirs.push(dir);
  } catch {
    /* no local install */
  }
  try {
    const root = execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim();
    dirs.push(join(root, "openclaw"));
  } catch {
    /* no npm */
  }
  return [...new Set(dirs)];
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const dirs = process.argv.length > 2 ? process.argv.slice(2) : defaultDirs();
  if (dirs.length === 0) {
    console.error("mcp-parallel-start patch FAILED: no openclaw install found");
    process.exit(1);
  }
  for (const dir of dirs) {
    try {
      const { file, changed } = patchOpenclawDir(dir);
      console.log(`mcp-parallel-start patch ${changed ? "applied to" : "already in"} ${file}`);
    } catch (err) {
      console.error(`mcp-parallel-start patch FAILED for ${dir}: ${err.message}`);
      process.exit(1);
    }
  }
}
