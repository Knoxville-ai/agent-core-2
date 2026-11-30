import { describe, expect, it } from "vitest";

import { hasOpenItems, normalizeOpenItems, OPEN_ITEMS_MARKER, splitOpenItems } from "./open-items.js";

describe("splitOpenItems", () => {
  it("returns the answer unchanged when there is no block", () => {
    expect(splitOpenItems("Done.")).toEqual({ answer: "Done.", openItems: null });
  });

  it("splits the block off and parses it", () => {
    const out = splitOpenItems(
      `Entered the order.\n\n${OPEN_ITEMS_MARKER}\n{"assumptions": ["a"], "questions": ["q?"]}`,
    );
    expect(out.answer).toBe("Entered the order.");
    expect(out.openItems).toEqual({ assumptions: ["a"], questions: [{ question: "q?" }] });
    expect(out.error).toBeUndefined();
  });

  it("accepts a fenced json block and a loosely written marker", () => {
    const out = splitOpenItems(
      'Done.\n== open items ==\n```json\n{"assumptions": [], "questions": [{"question": "Brand?"}]}\n```',
    );
    expect(out.answer).toBe("Done.");
    expect(out.openItems?.questions).toEqual([{ question: "Brand?" }]);
  });

  it("uses the last block when there are two", () => {
    const out = splitOpenItems(
      `x\n${OPEN_ITEMS_MARKER}\n{"assumptions": ["old"]}\ny\n${OPEN_ITEMS_MARKER}\n{"assumptions": ["new"]}`,
    );
    expect(out.openItems?.assumptions).toEqual(["new"]);
  });

  it("does not match the marker mentioned mid-sentence", () => {
    const text = `Remember to end with ${OPEN_ITEMS_MARKER} next time.`;
    expect(splitOpenItems(text)).toEqual({ answer: text, openItems: null });
  });

  it("leaves the answer whole and reports why when the block is not JSON", () => {
    const text = `Done.\n${OPEN_ITEMS_MARKER}\nnot json`;
    const out = splitOpenItems(text);
    expect(out.answer).toBe(text);
    expect(out.openItems).toBeNull();
    expect(out.error).toMatch(/not valid JSON/);
  });

  it("treats an empty block as nothing open", () => {
    const out = splitOpenItems(`Done.\n${OPEN_ITEMS_MARKER}\n`);
    expect(out.answer).toBe("Done.");
    expect(hasOpenItems(out.openItems)).toBe(false);
  });
});

describe("normalizeOpenItems", () => {
  it("drops junk and caps sizes", () => {
    const out = normalizeOpenItems({
      assumptions: ["ok", "", 3, null, "x".repeat(5000)],
      questions: [
        { question: "  real?  ", options: ["a", "", 1, "b"], recommendation: " a ", blocks: "" },
        { options: ["no question"] },
        "bare?",
      ],
    });
    expect(out).toEqual({
      assumptions: ["ok", "x".repeat(1000)],
      questions: [
        { question: "real?", options: ["a", "b"], recommendation: "a" },
        { question: "bare?" },
      ],
    });
  });

  it("rejects a non-object", () => {
    expect(normalizeOpenItems([1, 2])).toBe("the block is not a JSON object");
  });
});
