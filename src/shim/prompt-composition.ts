/**
 * What a model call's prompt is made of, by size, as the cost proxy forwards
 * it. Sizes only: section headings, tool names and character counts, never
 * the text itself.
 *
 *   - system: the system/developer messages, split at their `#` / `##`
 *     headings (SOUL.md's CHARTER / IDENTITY / PLAYBOOK, openclaw's own
 *     sections, the team's rules, the dynamic context);
 *   - tools: every tool definition (name, description, JSON schema), grouped
 *     by connector, i.e. the name's prefix before `__` (`odoo__…`,
 *     `knoxville_platform__…`), with openclaw's own tools as one group;
 *   - messages: the conversation so far, by role.
 *
 * Characters, not tokens: the provider's tokenizer isn't here. A call's
 * `prompt_tokens` times a part's share of `total_chars` estimates its tokens.
 */

export interface PromptComposition {
  total_chars: number;
  system: { chars: number; sections: Array<{ heading: string; chars: number }> };
  messages: { count: number; user: number; assistant: number; tool: number };
  tools: {
    count: number;
    chars: number;
    groups: Array<{ group: string; tools: number; chars: number }>;
    largest: Array<{ name: string; chars: number }>;
  };
}

/** Kept small enough to ride along on a turn's timing record. */
const MAX_SECTIONS = 20;
const MAX_LARGEST_TOOLS = 10;
const MAX_HEADING_CHARS = 60;
const BUILT_IN_GROUP = "openclaw (built-in)";

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) =>
      part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string"
        ? (part as { text: string }).text
        : "",
    )
    .join("\n");
}

/** Split text at `#` / `##` headings into sized sections (text before the first is "(preamble)"). */
export function sizeSections(text: string): Array<{ heading: string; chars: number }> {
  const sections: Array<{ heading: string; chars: number }> = [];
  let heading = "(preamble)";
  let size = 0;
  for (const line of text.split("\n")) {
    const m = /^(#{1,2})\s+(.+?)\s*$/.exec(line);
    if (m) {
      if (size > 0 || sections.length > 0) sections.push({ heading, chars: size });
      heading = `${m[1]} ${m[2]}`.slice(0, MAX_HEADING_CHARS);
      size = line.length + 1;
    } else {
      size += line.length + 1;
    }
  }
  sections.push({ heading, chars: size });
  return sections.filter((s) => s.chars > 0);
}

function toolName(tool: unknown): string {
  if (!tool || typeof tool !== "object") return "(unnamed)";
  const t = tool as { name?: unknown; function?: { name?: unknown } };
  if (typeof t.function?.name === "string") return t.function.name;
  return typeof t.name === "string" ? t.name : "(unnamed)";
}

export function describePrompt(body: Record<string, unknown>): PromptComposition {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const tools = Array.isArray(body.tools) ? body.tools : [];

  let systemChars = 0;
  const sections: Array<{ heading: string; chars: number }> = [];
  const byRole = { count: 0, user: 0, assistant: 0, tool: 0 };
  for (const m of messages) {
    if (!m || typeof m !== "object") continue;
    const role = (m as { role?: unknown }).role;
    const content = (m as { content?: unknown }).content;
    if (role === "system" || role === "developer") {
      const text = textOf(content);
      systemChars += text.length;
      sections.push(...sizeSections(text));
      continue;
    }
    byRole.count += 1;
    // A message's whole JSON: tool calls and their arguments count too.
    const size = JSON.stringify(m).length;
    if (role === "user") byRole.user += size;
    else if (role === "assistant") byRole.assistant += size;
    else byRole.tool += size;
  }

  const groups = new Map<string, { tools: number; chars: number }>();
  const sized: Array<{ name: string; chars: number }> = [];
  let toolChars = 0;
  for (const tool of tools) {
    const name = toolName(tool);
    const chars = JSON.stringify(tool).length;
    toolChars += chars;
    sized.push({ name, chars });
    const group = name.includes("__") ? name.slice(0, name.indexOf("__")) : BUILT_IN_GROUP;
    const g = groups.get(group) ?? { tools: 0, chars: 0 };
    g.tools += 1;
    g.chars += chars;
    groups.set(group, g);
  }

  const topSections = [...sections].sort((a, b) => b.chars - a.chars).slice(0, MAX_SECTIONS);
  return {
    total_chars: systemChars + byRole.user + byRole.assistant + byRole.tool + toolChars,
    system: { chars: systemChars, sections: topSections },
    messages: byRole,
    tools: {
      count: tools.length,
      chars: toolChars,
      groups: [...groups.entries()]
        .map(([group, g]) => ({ group, tools: g.tools, chars: g.chars }))
        .sort((a, b) => b.chars - a.chars),
      largest: sized.sort((a, b) => b.chars - a.chars).slice(0, MAX_LARGEST_TOOLS),
    },
  };
}
