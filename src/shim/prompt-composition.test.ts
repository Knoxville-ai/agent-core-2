import { describe, expect, it } from "vitest";

import { describePrompt, sizeSections } from "./prompt-composition.js";

const tool = (name: string, description: string) => ({
  type: "function",
  function: { name, description, parameters: { type: "object", properties: {} } },
});

describe("describePrompt", () => {
  const body = {
    model: "x",
    messages: [
      { role: "system", content: "# RULES FROM YOUR TEAM\nrule one\n# CHARTER\nbe helpful\nmore\n## Tools\nuse them" },
      { role: "user", content: "How many pieces shipped today" },
      { role: "assistant", content: "", tool_calls: [{ id: "c1", function: { name: "odoo__queue_dashboard", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "c1", content: "2237" },
      { role: "system", content: "# DYNAMIC CONTEXT\nknowledge" },
    ],
    tools: [
      tool("exec", "Run a shell command"),
      tool("odoo__queue_dashboard", "Queue dashboard ".repeat(20)),
      tool("odoo__sales_get_order", "Get an order"),
      tool("knoxville_platform__get_feedback", "Feedback"),
    ],
  };

  it("sizes the system prompt by heading, the tools by connector and the history by role", () => {
    const c = describePrompt(body);
    expect(c.system.sections.map((s) => s.heading).sort()).toEqual(
      ["# CHARTER", "# DYNAMIC CONTEXT", "# RULES FROM YOUR TEAM", "## Tools"].sort(),
    );
    expect(c.system.chars).toBe(body.messages[0]!.content.length + body.messages[4]!.content.length);
    expect(c.messages.count).toBe(3);
    expect(c.messages.user).toBe(JSON.stringify(body.messages[1]).length);
    expect(c.messages.tool).toBe(JSON.stringify(body.messages[3]).length);
    expect(c.tools.count).toBe(4);
    expect(c.tools.groups[0]).toMatchObject({ group: "odoo", tools: 2 });
    expect(c.tools.groups.map((g) => g.group).sort()).toEqual(["knoxville_platform", "odoo", "openclaw (built-in)"]);
    expect(c.tools.largest[0]!.name).toBe("odoo__queue_dashboard");
    expect(c.total_chars).toBe(c.system.chars + c.messages.user + c.messages.assistant + c.messages.tool + c.tools.chars);
  });

  it("records no text, only headings, names and sizes", () => {
    const text = JSON.stringify(describePrompt(body));
    for (const secret of ["be helpful", "How many pieces", "2237", "Queue dashboard", "knowledge"]) {
      expect(text).not.toContain(secret);
    }
  });

  it("copes with a body that has no messages or tools", () => {
    expect(describePrompt({}).total_chars).toBe(0);
  });
});

describe("sizeSections", () => {
  it("keeps text before the first heading as the preamble, and ignores ### and deeper", () => {
    const sections = sizeSections("intro\n# One\na\n### detail\nb\n## Two\nc");
    expect(sections.map((s) => s.heading)).toEqual(["(preamble)", "# One", "## Two"]);
    expect(sections.reduce((n, s) => n + s.chars, 0)).toBe("intro\n# One\na\n### detail\nb\n## Two\nc".length + 1);
  });
});
