import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

// @ts-expect-error -- plain .mjs build script, no type declarations
import { patchOpenclawDir, patchSource } from "../../docker/patch-tool-search-resident.mjs";
import { RESIDENT_FILE } from "./tool-search-resident.js";

function packageRoot(name: string): string {
  let dir = dirname(createRequire(import.meta.url).resolve(name));
  while (!existsSync(join(dir, "package.json")) || JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).name !== name) {
    const up = dirname(dir);
    if (up === dir) throw new Error(`no package root for ${name}`);
    dir = up;
  }
  return dir;
}
const pinned = packageRoot("openclaw");

let copy: string;
let patchedFile: string;
let stateDir: string;
const previousStateDir = process.env.OPENCLAW_STATE_DIR;

beforeAll(() => {
  const base = join(dirname(pinned), ".knox-test");
  mkdirSync(base, { recursive: true });
  copy = mkdtempSync(join(base, "openclaw-"));
  cpSync(join(pinned, "package.json"), join(copy, "package.json"));
  cpSync(join(pinned, "dist"), join(copy, "dist"), { recursive: true });
  patchedFile = patchOpenclawDir(copy).file;
  stateDir = mkdtempSync(join(tmpdir(), "knox-resident-"));
}, 120_000);

afterAll(() => {
  if (copy) rmSync(copy, { recursive: true, force: true });
  if (stateDir) rmSync(stateDir, { recursive: true, force: true });
  if (previousStateDir === undefined) delete process.env.OPENCLAW_STATE_DIR;
  else process.env.OPENCLAW_STATE_DIR = previousStateDir;
});

const tool = (name: string) => ({ name, label: name, description: name, parameters: { type: "object", properties: {} }, execute: async () => ({ content: [] }) });

describe("docker/patch-tool-search-resident.mjs", () => {
  it("patches the pinned openclaw once, and the result still parses", () => {
    const src = readFileSync(patchedFile, "utf8");
    expect(src).toContain("knox-patch: tool-search-resident");
    expect(src).toContain("knox-patch: tool-search-index");
    expect(patchOpenclawDir(copy).changed).toBe(false);
    execFileSync(process.execPath, ["--check", patchedFile]);
  });

  it("refuses code it doesn't recognize", () => {
    expect(() => patchSource("nothing to see")).toThrow(/found 0/);
  });

  it("keeps listed tools out of openclaw's real search catalog, and defers the rest", async () => {
    writeFileSync(
      join(stateDir, RESIDENT_FILE),
      JSON.stringify({ patterns: ["exec", "odoo__queue_dashboard", "knoxville_platform__*"] }),
    );
    process.env.OPENCLAW_STATE_DIR = stateDir;
    const mod = (await import(pathToFileURL(patchedFile).href)) as Record<string, unknown>;
    const apply = Object.values(mod).find(
      (v): v is (p: Record<string, unknown>) => { tools: Array<{ name: string }>; catalogToolCount: number } =>
        typeof v === "function" && v.name === "applyToolSearchCatalog",
    );
    expect(apply).toBeDefined();
    const out = apply!({
      tools: [
        "tool_search", "tool_describe", "tool_call",
        "exec", "read",
        "odoo__queue_dashboard", "odoo__storefront_create_site",
        "knoxville_platform__get_feedback", "knoxville_platform__create_routine",
      ].map(tool),
      config: { tools: { toolSearch: { enabled: true, mode: "tools" } } },
      sessionId: "s1",
      sessionKey: "webchat:c1",
      agentId: "main",
      runId: "r1",
    });
    expect(out.tools.map((t) => t.name).sort()).toEqual(
      [
        "exec",
        "knoxville_platform__create_routine",
        "knoxville_platform__get_feedback",
        "odoo__queue_dashboard",
        "tool_call",
        "tool_describe",
        "tool_search",
      ].sort(),
    );
    // Deferred, still reachable through search.
    expect(out.catalogToolCount).toBe(2);
    // And the model is told they exist: names only, grouped by connector.
    const search = out.tools.find((t) => t.name === "tool_search") as { description?: string } | undefined;
    expect(search?.description).toContain("More tools are available than the ones loaded");
    expect(search?.description).toContain("odoo__: storefront_create_site");
    expect(search?.description).toContain("built-in (no prefix): read");
    // Nothing loaded is listed as deferred.
    expect(search?.description).not.toContain("queue_dashboard");
  });
});
