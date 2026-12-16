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
// A second edit tells the model what the catalog holds. Without it an agent
// does not know a deferred tool exists, so it never searches for it: asked
// about vendor tracking, Friday answered from the generic Odoo read tools and
// said it had read-only access, with seven dedicated vendor_tracking tools one
// search away. The visible `tool_search` tool's description is extended with
// the NAMES of the catalogued tools, grouped by connector and sorted (stable
// from call to call, so it never breaks the prompt cache): a few thousand
// tokens instead of the full definitions.
//
// A third edit answers a lookup of a RESIDENT tool. tool_describe and
// tool_call resolve ids through findEntry, which only knows the catalog, so
// for a tool the first edit kept loaded it said "Unknown tool id". Models
// read that as "this tool doesn't exist here": Donna gave up on an order
// ("the order tools were missing") with all 42 Odoo tools loaded, and Friday
// spent 19 calls searching for tools it already had. The lookup now says the
// tool is loaded and to call it directly. The catalog index says the same
// up front.
//
// Each edit is idempotent (its own marker comment), and LOUD: if the code it
// patches is not found — e.g. after an openclaw bump — it exits non-zero and
// fails the image build.
//
// Usage: node docker/patch-tool-search-resident.mjs [openclawPackageDir ...]
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";

const MARKER = "/* knox-patch: tool-search-resident */";
const INDEX_MARKER = "/* knox-patch: tool-search-index */";
const LOOKUP_MARKER = "/* knox-patch: tool-search-resident-lookup */";

// openclaw's catalog lookup, shared by tool_describe and tool_call.
const LOOKUP_NEEDLE =
  "function findEntry(catalog, id) {\n" +
  "\tconst needle = id.trim();\n" +
  "\tconst entry = catalog.entries.find((candidate) => candidate.id === needle || candidate.name === needle);\n" +
  "\tif (!entry) throw new ToolInputError(`Unknown tool id: ${needle}`);\n" +
  "\treturn entry;\n" +
  "}\n";

// A miss on a resident tool, by name or by a catalog-style id
// ("mcp:bundle-mcp:odoo__sales_get_order"), says to call it directly.
const LOOKUP_REPLACEMENT =
  "function findEntry(catalog, id) {\n" +
  "\tconst needle = id.trim();\n" +
  "\tconst entry = catalog.entries.find((candidate) => candidate.id === needle || candidate.name === needle);\n" +
  `\t${LOOKUP_MARKER}\n` +
  "\tif (!entry) {\n" +
  '\t\tconst knoxName = needle.slice(needle.lastIndexOf(":") + 1);\n' +
  "\t\tif (knoxName && knoxIsResidentTool(knoxName)) throw new ToolInputError(`${knoxName} is already loaded: it is one of your regular tools, so it is not in the Tool Search catalog. Call ${knoxName} directly with its arguments, not through tool_describe or tool_call.`);\n" +
  "\t}\n" +
  "\tif (!entry) throw new ToolInputError(`Unknown tool id: ${needle}`);\n" +
  "\treturn entry;\n" +
  "}\n";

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

// The end of applyToolSearchCatalog, anchored on the function after it (its
// code-mode twin ends the same way).
const INDEX_TAIL =
  "\treturn {\n" +
  "\t\ttools: visible,\n" +
  "\t\tcompacted: catalog.length > 0,\n" +
  "\t\tcatalogToolCount: catalog.length,\n" +
  "\t\tcatalogRegistered: true\n" +
  "\t};\n" +
  "}\n" +
  "function addClientToolsToToolSearchCatalog(params) {\n";

const INDEX_NEEDLE = INDEX_TAIL;

const INDEX_REPLACEMENT =
  `\t${INDEX_MARKER}\n` +
  "\tconst knoxIndex = knoxCatalogIndex(catalog.map((entry) => entry.name));\n" +
  "\tif (knoxIndex) for (let i = 0; i < visible.length; i += 1) if (visible[i].name === TOOL_SEARCH_RAW_TOOL_NAME) visible[i] = { ...visible[i], description: `${visible[i].description}\\n\\n${knoxIndex}` };\n" +
  INDEX_TAIL;

// Defined next to shouldCatalogTool (patched above), which this edit follows.
const INDEX_HELPER =
  `${INDEX_MARKER}\n` +
  "function knoxCatalogIndex(names) {\n" +
  "\tconst groups = new Map();\n" +
  "\tfor (const name of names) {\n" +
  '\t\tif (typeof name !== "string" || !name) continue;\n' +
  '\t\tconst cut = name.indexOf("__");\n' +
  '\t\tconst group = cut > 0 ? name.slice(0, cut) : "built-in";\n' +
  "\t\tconst short = cut > 0 ? name.slice(cut + 2) : name;\n" +
  "\t\tif (!groups.has(group)) groups.set(group, []);\n" +
  "\t\tgroups.get(group).push(short);\n" +
  "\t}\n" +
  '\tif (groups.size === 0) return "";\n' +
  "\tconst lines = [...groups.keys()].sort().map((group) => {\n" +
  "\t\tconst list = groups.get(group).sort();\n" +
  '\t\treturn group === "built-in" ? `built-in (no prefix): ${list.join(", ")}` : `${group}__: ${list.join(", ")}`;\n' +
  "\t});\n" +
  '\treturn "More tools are available than the ones loaded. These are not loaded, listed by connector (the full name of a tool is its connector prefix plus its name, e.g. odoo__ + sales_get_order = odoo__sales_get_order): find one with this tool or load it with tool_describe, then run it with tool_call. Before telling anyone you cannot do something, check this list. Tools already in your tool list are loaded and are NOT in this catalog: call them directly, never search for them.\\n" + lines.join("\\n");\n' +
  "}\n";

export function patchSource(src) {
  let out = src;
  let changed = false;
  if (!out.includes(MARKER)) {
    const count = out.split(NEEDLE).length - 1;
    if (count !== 1) throw new Error(`shouldCatalogTool: expected 1 match, found ${count}`);
    out = out.replace(NEEDLE, REPLACEMENT);
    changed = true;
  }
  if (!out.includes(INDEX_MARKER)) {
    const count = out.split(INDEX_NEEDLE).length - 1;
    if (count !== 1) throw new Error(`applyToolSearchCatalog: expected 1 match, found ${count}`);
    out = out.replace(INDEX_NEEDLE, INDEX_REPLACEMENT);
    // The helper goes right after the resident-list helper.
    const anchor = "function knoxIsResidentTool(name) {";
    if (out.split(anchor).length - 1 !== 1) throw new Error("knoxIsResidentTool: expected 1 match");
    out = out.replace(anchor, INDEX_HELPER + anchor);
    changed = true;
  }
  if (!out.includes(LOOKUP_MARKER)) {
    const count = out.split(LOOKUP_NEEDLE).length - 1;
    if (count !== 1) throw new Error(`findEntry: expected 1 match, found ${count}`);
    out = out.replace(LOOKUP_NEEDLE, LOOKUP_REPLACEMENT);
    changed = true;
  }
  return { src: out, changed };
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
