#!/usr/bin/env node
// Build-time patch for openclaw's session write lock (openclaw pinned in
// package.json and the Dockerfile's global install).
//
// Every tool call an agent makes appends to its session transcript
// (`sessions/<id>.jsonl`) under one sidecar lock (`<id>.jsonl.lock`). When an
// agent fires many tool calls at once, 15-30% of them failed with
// `file lock stale for .../sessions/<id>.jsonl` — the tool call itself errored,
// the agent retried, and work slowed down.
//
// Cause: all those calls run in ONE gateway process. A lock file carrying this
// process's own pid that this process does not list as held is classed as an
// "orphan-self" lock, i.e. stale. That state also exists, briefly, for a LIVE
// lock — between creating the file and registering it as held, and between
// un-registering it on release and deleting the file. A contender that looks
// in either gap throws `file_lock_stale` (stale recovery is fail-closed), and
// acquireSessionWriteLock's re-check, finding the lock gone or no longer stale,
// rethrew the error instead of trying again.
//
// The patch:
//   1. A self-pid lock younger than the orphan grace (5 s) is never reclaimed:
//      it is this process's own lock mid-acquire or mid-release, not an orphan.
//   2. A stale report that the re-check no longer confirms is contention, not
//      an error: wait a moment and try again, within the acquire timeout.
//
// Idempotent (a marker comment), and LOUD: if the code it patches is not found
// — e.g. after an openclaw bump — it exits non-zero and fails the image build,
// rather than silently shipping without the fix. (openclaw 2026.11 moved session
// transcripts off .jsonl locks; drop this patch when upgrading to it.)
//
// Usage: node docker/patch-session-lock.mjs [openclawPackageDir ...]
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";

const MARKER = "/* knox-patch: session-lock-race */";

const EDITS = [
  {
    name: "young self-pid lock is not an orphan",
    needle:
      "async function shouldReclaimContendedLockFile(lockPath, details, staleMs, nowMs) {\n" +
      "\tif (!details.stale) return false;\n",
    replacement:
      "async function shouldReclaimContendedLockFile(lockPath, details, staleMs, nowMs) {\n" +
      "\tif (!details.stale) return false;\n" +
      `\t${MARKER}\n` +
      '\tif (details.staleReasons.length > 0 && details.staleReasons.every((reason) => reason === "orphan-self-pid") && details.ageMs !== null && details.ageMs < ORPHAN_LOCK_PAYLOAD_GRACE_MS) return false;\n',
  },
  {
    name: "acquire deadline",
    needle: "\tawait fs.mkdir(sessionDir, { recursive: true });\n\twhile (true) try {\n",
    replacement:
      "\tawait fs.mkdir(sessionDir, { recursive: true });\n" +
      `\t${MARKER}\n` +
      "\tconst knoxDeadline = timeoutMs === Number.POSITIVE_INFINITY ? Number.POSITIVE_INFINITY : Date.now() + timeoutMs;\n" +
      "\twhile (true) try {\n",
  },
  {
    name: "unconfirmed stale report is retried",
    needle:
      "\t\t\t\tstaleMs\n" +
      "\t\t\t})) continue;\n" +
      "\t\t}\n" +
      '\t\tif (!isFileLockError(err, "file_lock_timeout")) throw err;\n',
    replacement:
      "\t\t\t\tstaleMs\n" +
      "\t\t\t})) continue;\n" +
      `\t\t\t${MARKER}\n` +
      "\t\t\tif (Date.now() < knoxDeadline) {\n" +
      "\t\t\t\tawait new Promise((resolve) => setTimeout(resolve, 25 + Math.floor(Math.random() * 75)));\n" +
      "\t\t\t\tcontinue;\n" +
      "\t\t\t}\n" +
      "\t\t}\n" +
      '\t\tif (!isFileLockError(err, "file_lock_timeout")) throw err;\n',
  },
];

export function patchSource(src) {
  if (src.includes(MARKER)) return { src, changed: false };
  let out = src;
  for (const edit of EDITS) {
    const count = out.split(edit.needle).length - 1;
    if (count !== 1) throw new Error(`${edit.name}: expected 1 match, found ${count}`);
    out = out.replace(edit.needle, edit.replacement);
  }
  return { src: out, changed: true };
}

export function patchOpenclawDir(packageDir) {
  const dist = join(packageDir, "dist");
  const hits = readdirSync(dist)
    .filter((f) => f.endsWith(".js"))
    .filter((f) => readFileSync(join(dist, f), "utf8").includes("async function acquireSessionWriteLock("));
  if (hits.length !== 1) throw new Error(`expected 1 file defining acquireSessionWriteLock, found ${hits.length}`);
  const file = join(dist, hits[0]);
  const { src, changed } = patchSource(readFileSync(file, "utf8"));
  if (changed) writeFileSync(file, src);
  return { file, changed };
}

function defaultDirs() {
  // The gateway runs the GLOBAL openclaw (spawned by bare name); the shim and
  // plugins resolve the local one in /app/node_modules. Patch both.
  const dirs = [];
  try {
    // openclaw's exports map hides package.json: resolve its entry, walk up.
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
    console.error("session-lock patch FAILED: no openclaw install found");
    process.exit(1);
  }
  for (const dir of dirs) {
    try {
      const { file, changed } = patchOpenclawDir(dir);
      console.log(`session-lock patch ${changed ? "applied to" : "already in"} ${file}`);
    } catch (err) {
      console.error(`session-lock patch FAILED for ${dir}: ${err.message}`);
      process.exit(1);
    }
  }
}
