import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

// @ts-expect-error -- plain .mjs build script, no type declarations
import { patchOpenclawDir, patchSource } from "../../docker/patch-mcp-parallel-start.mjs";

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
let serverScript: string;

// A tiny MCP server over stdio that takes `delay` ms to come up and offers one
// tool named `<prefix>_tool`; `fail` exits before answering.
const SERVER = `
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
const [delay, prefix] = [Number(process.argv[2]), process.argv[3]];
if (prefix === "fail") process.exit(1);
const server = new McpServer({ name: prefix, version: "1.0.0" });
server.registerTool(prefix + "_tool", { description: "test" }, async () => ({ content: [{ type: "text", text: "ok" }] }));
await new Promise((r) => setTimeout(r, delay));
await server.connect(new StdioServerTransport());
`;

beforeAll(() => {
  const base = join(dirname(pinned), ".knox-test");
  mkdirSync(base, { recursive: true });
  copy = mkdtempSync(join(base, "openclaw-"));
  cpSync(join(pinned, "package.json"), join(copy, "package.json"));
  cpSync(join(pinned, "dist"), join(copy, "dist"), { recursive: true });
  patchedFile = patchOpenclawDir(copy).file;
  // Under node_modules, so its bare imports resolve the installed SDK.
  serverScript = join(copy, "knox-test-mcp-server.mjs");
  writeFileSync(serverScript, SERVER);
}, 120_000);

afterAll(() => {
  if (copy) rmSync(copy, { recursive: true, force: true });
});

describe("docker/patch-mcp-parallel-start.mjs", () => {
  it("patches the pinned openclaw once, and the result still parses", () => {
    expect(readFileSync(patchedFile, "utf8")).toContain("knox-patch: mcp-parallel-start");
    expect(patchOpenclawDir(copy).changed).toBe(false);
    execFileSync(process.execPath, ["--check", patchedFile]);
  });

  it("refuses code it doesn't recognize", () => {
    expect(() => patchSource("nothing to see")).toThrow(/found 0/);
  });

  it("starts the servers at once, keeps their order, and still leaves out one that fails", async () => {
    const mod = (await import(pathToFileURL(patchedFile).href)) as Record<string, unknown>;
    const create = Object.values(mod).find(
      (v): v is (p: Record<string, unknown>) => { getCatalog(): Promise<{ tools: Array<{ toolName: string }>; servers: Record<string, unknown> }>; dispose(): Promise<void> } =>
        typeof v === "function" && v.name === "createSessionMcpRuntime",
    );
    expect(create).toBeDefined();
    const server = (delay: number, prefix: string) => ({ command: process.execPath, args: [serverScript, String(delay), prefix] });
    const runtime = create!({
      sessionId: "s1",
      sessionKey: "webchat:c1",
      workspaceDir: copy,
      cfg: { mcp: { servers: { alpha: server(700, "alpha"), broken: server(0, "fail"), beta: server(700, "beta") } } },
    });
    try {
      const started = performance.now();
      const catalog = await runtime.getCatalog();
      const elapsed = performance.now() - started;
      // One after another this takes 1.4 s plus two process starts.
      expect(elapsed).toBeLessThan(1_300);
      expect(catalog.tools.map((t) => t.toolName)).toEqual(["alpha_tool", "beta_tool"]);
      expect(Object.keys(catalog.servers)).toEqual(["alpha", "beta"]);
    } finally {
      await runtime.dispose();
    }
  }, 30_000);
});
