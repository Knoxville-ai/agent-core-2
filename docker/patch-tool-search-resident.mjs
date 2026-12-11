#!/usr/bin/env node
// Build-time patch for openclaw's Tool Search (openclaw pinned in package.json
// and the Dockerfile's global install).
//
// Tool Search (tools.toolSearch) takes tool schemas out of the prompt and
// exposes `tool_search` / `tool_describe` / `tool_call` instead. openclaw puts
// EVERY tool behind it (shouldCatalogTool returns true for all but its own
// control tools), so an agent's everyday tools each cost two extra model round
// trips. This keeps a named set resident: tools on the agent's list stay in
// the prompt as ordinary tools, and only the rest are catalogued.
//
// The list is the JSON file the shim writes at boot,
// $OPENCLAW_STATE_DIR/knox-tool-search-resident.json: { "patterns": [...] },
// exact names or a prefix ending in `*` (src/openclaw/tool-search-resident.ts,
// which applies the same matching rule). It is read once per gateway process;
// no file or an unreadable one means nothing is kept resident, i.e. openclaw's
// own behaviour.
//
// Idempotent (a marker comment), and LOUD: if the code it patches is not found
// — e.g. after an openclaw bump — it exits non-zero and fails the image build.
//
// Usage: node docker/patch-tool-search-resident.mjs [openclawPackageDir ...]
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";

const MARKER = "/* knox-patch: tool-search-resident */";

const NEEDLE =
  "function shouldCatalogTool(tool) {\n" +
  "\tif (TOOL_SEARCH_CONTROL_TOOL_NAMES.has(tool.name)) return false;\n" +
  "\treturn true;\n" +
  "}\n";

const REPLACEMENT =
  "function shouldCatalogTool(tool) {\n" +
  "\tif (TOOL_SEARCH_CONTROL_TOOL_NAMES.has(tool.name)) return false;\n" +
  `\t${MARKER}\n` +
  "\tif (knoxIsResidentTool(tool.name)) return false;\n" +
  "\treturn true;\n" +
  "}\n" +
  `${MARKER}\n` +
  "let knoxResidentPatterns;\n" +
  "function knoxIsResidentTool(name) {\n" +
  "\tif (knoxResidentPatterns === void 0) {\n" +
  "\t\tknoxResidentPatterns = [];\n" +
  "\t\ttry {\n" +
  "\t\t\tconst dir = process.env.OPENCLAW_STATE_DIR;\n" +
  "\t\t\tif (dir) {\n" +
  '\t\t\t\tconst parsed = JSON.parse(process.getBuiltinModule("node:fs").readFileSync(dir.replace(/\\/+$/, "") + "/knox-tool-search-resident.json", "utf8"));\n' +
  '\t\t\t\tif (Array.isArray(parsed?.patterns)) knoxResidentPatterns = parsed.patterns.filter((p) => typeof p === "string" && p.length > 0 && p !== "*");\n' +
  "\t\t\t}\n" +
  "\t\t} catch {}\n" +
  "\t}\n" +
  "\tif (typeof name !== \"string\") return false;\n" +
  '\treturn knoxResidentPatterns.some((p) => p.endsWith("*") ? name.startsWith(p.slice(0, -1)) : name === p);\n' +
  "}\n";

export function patchSource(src) {
  if (src.includes(MARKER)) return { src, changed: false };
  const count = src.split(NEEDLE).length - 1;
  if (count !== 1) throw new Error(`shouldCatalogTool: expected 1 match, found ${count}`);
  return { src: src.replace(NEEDLE, REPLACEMENT), changed: true };
}

export function patchOpenclawDir(packageDir) {
  const dist = join(packageDir, "dist");
  const hits = readdirSync(dist)
    .filter((f) => f.endsWith(".js"))
    .filter((f) => readFileSync(join(dist, f), "utf8").includes("function shouldCatalogTool(tool) {"));
  if (hits.length !== 1) throw new Error(`expected 1 file defining shouldCatalogTool, found ${hits.length}`);
  const file = join(dist, hits[0]);
  const { src, changed } = patchSource(readFileSync(file, "utf8"));
  if (changed) writeFileSync(file, src);
  return { file, changed };
}

function defaultDirs() {
  // The gateway runs the GLOBAL openclaw; the shim resolves the local one.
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
    console.error("tool-search-resident patch FAILED: no openclaw install found");
    process.exit(1);
  }
  for (const dir of dirs) {
    try {
      const { file, changed } = patchOpenclawDir(dir);
      console.log(`tool-search-resident patch ${changed ? "applied to" : "already in"} ${file}`);
    } catch (err) {
      console.error(`tool-search-resident patch FAILED for ${dir}: ${err.message}`);
      process.exit(1);
    }
  }
}
