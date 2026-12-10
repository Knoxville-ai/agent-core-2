import { describe, expect, it } from "vitest";

import {
  isAlwaysKept,
  MAX_DISABLED_TOOLS,
  parseDisabledTools,
  stripDisabledTools,
  taskToolFilter,
} from "./task-tools.js";

const fn = (name: string) => ({ type: "function", function: { name, description: "d", parameters: {} } });

describe("parseDisabledTools", () => {
  it("keeps tool-id strings, trimmed and deduped", () => {
    expect(parseDisabledTools([" knoxville_platform__kb_create_page ", "odoo__*", "group:web", "odoo__*"])).toEqual([
      "knoxville_platform__kb_create_page",
      "odoo__*",
      "group:web",
    ]);
  });

  it("drops what isn't a tool id, and is null when nothing is left", () => {
    expect(parseDisabledTools(["rm -rf /", 7, "", "a".repeat(201), null])).toBeNull();
    expect(parseDisabledTools("knoxville_platform__*")).toBeNull();
    expect(parseDisabledTools(undefined)).toBeNull();
  });

  it("caps the list", () => {
    const many = Array.from({ length: MAX_DISABLED_TOOLS + 10 }, (_, i) => `t${i}`);
    expect(parseDisabledTools(many)).toHaveLength(MAX_DISABLED_TOOLS);
  });
});

describe("taskToolFilter", () => {
  it("is null with no entries", () => {
    expect(taskToolFilter(null)).toBeNull();
    expect(taskToolFilter([])).toBeNull();
  });

  it("matches exact ids, globs and built-in groups", () => {
    const f = taskToolFilter(["knoxville_platform__*", "storefront__list_orders", "group:web", "browser"])!;
    expect(f.disables("knoxville_platform__kb_create_page")).toBe(true);
    expect(f.disables("storefront__list_orders")).toBe(true);
    expect(f.disables("storefront__get_order")).toBe(false);
    expect(f.disables("web_fetch")).toBe(true);
    expect(f.disables("browser")).toBe(true);
    expect(f.disables("exec")).toBe(false);
    expect(f.disables("odoo_staging__print_area_decide")).toBe(false);
  });

  it("never turns off what a routine run needs", () => {
    const f = taskToolFilter(["knoxville_platform__*", "report_outcome", "*"])!;
    for (const name of [
      "knoxville_platform__report_outcome",
      "knoxville_platform__claim_work",
      "report_outcome",
      "knoxville_platform__get_feedback",
      "knoxville_platform__check_rules",
      "knoxville_platform__propose_rule",
      "propose_rule",
      // The old names, for one release.
      "knoxville_platform__check_lessons",
      "knoxville_platform__propose_lesson",
    ]) {
      expect(isAlwaysKept(name)).toBe(true);
      expect(f.disables(name)).toBe(false);
    }
    expect(f.disables("exec")).toBe(true);
  });

  it("treats a glob's other characters literally", () => {
    const f = taskToolFilter(["odoo.prod__*"])!;
    expect(f.disables("odoo.prod__x")).toBe(true);
    expect(f.disables("odooXprod__x")).toBe(false);
  });

  it("ignores an unknown group", () => {
    expect(taskToolFilter(["group:nope"])!.disables("exec")).toBe(false);
  });
});

describe("stripDisabledTools", () => {
  it("drops the turned-off definitions and says how much went", () => {
    const obj: Record<string, unknown> = {
      tools: [fn("exec"), fn("knoxville_platform__kb_create_page"), fn("knoxville_platform__report_outcome")],
    };
    const r = stripDisabledTools(obj, taskToolFilter(["knoxville_platform__*"]));
    expect(r).toEqual({ before: 3, removed: 1, removedChars: JSON.stringify(fn("knoxville_platform__kb_create_page")).length });
    expect((obj.tools as Array<{ function: { name: string } }>).map((t) => t.function.name)).toEqual([
      "exec",
      "knoxville_platform__report_outcome",
    ]);
  });

  it("drops a tool_choice that names a dropped tool", () => {
    const obj: Record<string, unknown> = {
      tools: [fn("exec"), fn("web_fetch")],
      tool_choice: { type: "function", function: { name: "web_fetch" } },
    };
    stripDisabledTools(obj, taskToolFilter(["group:web"]));
    expect(obj.tool_choice).toBeUndefined();
  });

  it("removes the tool fields when no tool is left", () => {
    const obj: Record<string, unknown> = { tools: [fn("web_fetch")], tool_choice: "auto", parallel_tool_calls: true };
    stripDisabledTools(obj, taskToolFilter(["web_fetch"]));
    expect(obj).toEqual({});
  });

  it("leaves a request alone with no filter, no tools or nothing to drop", () => {
    const obj: Record<string, unknown> = { tools: [fn("exec")] };
    expect(stripDisabledTools(obj, null)).toBeNull();
    expect(stripDisabledTools({}, taskToolFilter(["exec"]))).toBeNull();
    expect(stripDisabledTools(obj, taskToolFilter(["web_fetch"]))).toBeNull();
    expect(obj.tools).toHaveLength(1);
  });
});
