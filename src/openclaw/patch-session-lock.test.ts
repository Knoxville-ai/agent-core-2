import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

// @ts-expect-error -- plain .mjs build script, no type declarations
import { patchOpenclawDir, patchSource } from "../../docker/patch-session-lock.mjs";

// openclaw's exports map hides package.json: resolve its entry, walk up to the root.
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

// A patched copy of the pinned openclaw. It lives under node_modules so the
// copied dist still resolves openclaw's own dependencies by bare name.
let copy: string;
let lockModule: string;

beforeAll(() => {
  const base = join(dirname(pinned), ".knox-test");
  mkdirSync(base, { recursive: true });
  copy = mkdtempSync(join(base, "openclaw-"));
  cpSync(join(pinned, "package.json"), join(copy, "package.json"));
  cpSync(join(pinned, "dist"), join(copy, "dist"), { recursive: true });
  const { file } = patchOpenclawDir(copy);
  lockModule = file;
}, 120_000);

afterAll(() => {
  if (copy) rmSync(copy, { recursive: true, force: true });
});

describe("docker/patch-session-lock.mjs", () => {
  it("patches the pinned openclaw once, and the result still parses", () => {
    const src = readFileSync(lockModule, "utf8");
    expect(src).toContain("knox-patch: session-lock-race");
    expect(src).toContain("knoxDeadline");
    expect(patchOpenclawDir(copy).changed).toBe(false); // idempotent
    execFileSync(process.execPath, ["--check", lockModule]); // throws on a syntax error
  });

  it("refuses code it doesn't recognize", () => {
    expect(() => patchSource("nothing to see")).toThrow(/found 0/);
  });

  it("parallel writers to one session never fail with a stale lock", async () => {
    // What an agent does when it fires a burst of tool calls: every call
    // appends to the same session transcript under the same lock.
    const mod = await import(pathToFileURL(lockModule).href);
    const acquire = mod.i as (p: { sessionFile: string; timeoutMs: number }) => Promise<{
      release: () => Promise<void>;
    }>;
    expect(typeof acquire).toBe("function");
    const session = join(mkdtempSync(join(tmpdir(), "session-lock-")), "s.jsonl");
    let inside = 0;
    let overlap = 0;
    const errors: string[] = [];
    await Promise.all(
      Array.from({ length: 20 }, async () => {
        for (let round = 0; round < 5; round++) {
          try {
            const { release } = await acquire({ sessionFile: session, timeoutMs: 30_000 });
            if (++inside > 1) overlap++;
            await new Promise((resolve) => setTimeout(resolve, 2 + Math.random() * 8));
            inside--;
            await release();
          } catch (err) {
            errors.push((err as Error).message);
          }
        }
      }),
    );
    expect(errors).toEqual([]);
    expect(overlap).toBe(0); // still mutually exclusive
    expect(readdirSync(dirname(session)).filter((f) => f.endsWith(".lock"))).toEqual([]);
  }, 60_000);
});
