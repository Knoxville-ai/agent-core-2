import { describe, expect, it } from "vitest";

import { StreamFrameClock } from "./stream-frames.js";

const enc = new TextEncoder();
const frame = (obj: unknown) => `data: ${JSON.stringify(obj)}\n\n`;

describe("StreamFrameClock", () => {
  it("ignores keep-alive comments and notes when each kind of delta starts", () => {
    let now = 0;
    const clock = new StreamFrameClock(() => now);
    clock.push(enc.encode(": OPENROUTER PROCESSING\n\n"));
    now = 3000;
    clock.push(enc.encode(frame({ choices: [{ delta: { role: "assistant", content: "" } }] })));
    now = 3100;
    clock.push(enc.encode(frame({ choices: [{ delta: { reasoning: "Let me think" } }] })));
    now = 4200;
    clock.push(enc.encode(frame({ choices: [{ delta: { content: "Hello" } }] })));
    now = 4300;
    clock.push(enc.encode(frame({ choices: [{ delta: { content: " there" } }] })));
    now = 4400;
    clock.push(enc.encode(frame({ choices: [], usage: { completion_tokens_details: { reasoning_tokens: 812 } } })));
    clock.push(enc.encode("data: [DONE]\n\n"));
    expect(clock.times).toEqual({
      first_frame_ms: 3000,
      first_text_ms: 4200,
      first_reasoning_ms: 3100,
      first_tool_ms: null,
      reasoning_tokens: 812,
    });
  });

  it("reads a frame split across chunks, and tool-call deltas", () => {
    let now = 0;
    const clock = new StreamFrameClock(() => now);
    const text = frame({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: "x" } }] } }] });
    now = 500;
    clock.push(enc.encode(text.slice(0, 20)));
    now = 600;
    clock.push(enc.encode(text.slice(20)));
    expect(clock.times.first_frame_ms).toBe(600);
    expect(clock.times.first_tool_ms).toBe(600);
    expect(clock.times.first_text_ms).toBeNull();
  });

  it("skips a frame it can't parse", () => {
    const clock = new StreamFrameClock(() => 7);
    clock.push(enc.encode("data: {not json\n\n"));
    expect(clock.times.first_frame_ms).toBe(7);
    expect(clock.times.first_text_ms).toBeNull();
  });
});
