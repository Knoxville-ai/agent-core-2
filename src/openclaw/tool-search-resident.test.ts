import { mkdtempSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { isResident, parseResidentList, RESIDENT_FILE, residentFileContent, writeResidentFile } from "./tool-search-resident.js";

describe("parseResidentList", () => {
  it("splits on spaces and commas, drops junk and repeats, keeps order", () => {
    expect(parseResidentList(" exec, read  odoo__queue_dashboard,,exec knoxville_platform__* * bad/name ")).toEqual([
      "exec",
      "read",
      "odoo__queue_dashboard",
      "knoxville_platform__*",
    ]);
    expect(parseResidentList(undefined)).toEqual([]);
  });
});

describe("isResident", () => {
  it("matches exact names and prefix patterns", () => {
    const p = ["exec", "knoxville_platform__*"];
    expect(isResident(p, "exec")).toBe(true);
    expect(isResident(p, "exec_more")).toBe(false);
    expect(isResident(p, "knoxville_platform__get_feedback")).toBe(true);
    expect(isResident(p, "odoo__queue_dashboard")).toBe(false);
  });
});

describe("the resident file", () => {
  it("is written only when Tool Search is on and the list is not empty", async () => {
    const dir = mkdtempSync(join(tmpdir(), "knox-resident-"));
    try {
      const path = join(dir, RESIDENT_FILE);
      await writeResidentFile({ OPENCLAW_STATE_DIR: dir, OPENCLAW_TOOL_SEARCH: "tools", OPENCLAW_TOOL_SEARCH_RESIDENT: "exec read" });
      expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ patterns: ["exec", "read"] });
      // Turned off: the stale list goes, so openclaw's own behaviour returns.
      await writeResidentFile({ OPENCLAW_STATE_DIR: dir, OPENCLAW_TOOL_SEARCH: "off", OPENCLAW_TOOL_SEARCH_RESIDENT: "exec" });
      expect(existsSync(path)).toBe(false);
      expect(residentFileContent({ OPENCLAW_TOOL_SEARCH: "tools", OPENCLAW_TOOL_SEARCH_RESIDENT: "" })).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
