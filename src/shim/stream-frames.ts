/**
 * When a model call's streamed answer actually starts, read off its SSE frames.
 *
 * A call's first byte is not its first token: OpenRouter answers a streamed
 * call at once and then sends `: OPENROUTER PROCESSING` comment lines while the
 * provider reads the prompt, so the first byte lands with the headers whatever
 * the model is doing. Turn timings recorded that first byte as the call's time
 * to first token, which made long prompts look cheap. This reads the frames as
 * the cost proxy forwards them and notes, in ms from the request:
 *
 *   - `first_frame_ms`: the first `data:` frame (the model has started);
 *   - `first_text_ms`: the first delta with visible text;
 *   - `first_reasoning_ms`: the first reasoning delta, for a model that thinks
 *     before it answers (its reasoning is not shown to anyone);
 *   - `first_tool_ms`: the first tool-call delta.
 *
 * and the reasoning token count from the usage frame, when the provider sends
 * one. Observation only: it never changes or delays what is forwarded, and a
 * frame it can't parse is skipped.
 */

export interface StreamFrameTimes {
  first_frame_ms: number | null;
  first_text_ms: number | null;
  first_reasoning_ms: number | null;
  first_tool_ms: number | null;
  reasoning_tokens?: number;
}

/** Frames buffered while waiting for a line's end; a frame is never this big. */
const MAX_PENDING_CHARS = 1_000_000;

export class StreamFrameClock {
  readonly times: StreamFrameTimes = {
    first_frame_ms: null,
    first_text_ms: null,
    first_reasoning_ms: null,
    first_tool_ms: null,
  };
  private pending = "";
  private readonly decoder = new TextDecoder();

  constructor(private readonly elapsed: () => number) {}

  push(chunk: Uint8Array): void {
    this.pending += this.decoder.decode(chunk, { stream: true });
    let cut: number;
    while ((cut = this.pending.indexOf("\n")) >= 0) {
      const line = this.pending.slice(0, cut).trim();
      this.pending = this.pending.slice(cut + 1);
      if (line.startsWith("data:")) this.frame(line.slice(5).trim());
    }
    if (this.pending.length > MAX_PENDING_CHARS) this.pending = "";
  }

  private frame(body: string): void {
    if (!body || body === "[DONE]") return;
    const at = this.elapsed();
    if (this.times.first_frame_ms === null) this.times.first_frame_ms = at;
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== "object") return;
    const obj = parsed as {
      choices?: Array<{ delta?: Record<string, unknown> }>;
      usage?: { completion_tokens_details?: { reasoning_tokens?: unknown } };
    };
    const delta = obj.choices?.[0]?.delta;
    if (delta) {
      if (this.times.first_text_ms === null && typeof delta.content === "string" && delta.content.length > 0) {
        this.times.first_text_ms = at;
      }
      if (this.times.first_reasoning_ms === null && hasReasoning(delta)) this.times.first_reasoning_ms = at;
      if (this.times.first_tool_ms === null && Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) {
        this.times.first_tool_ms = at;
      }
    }
    const reasoningTokens = obj.usage?.completion_tokens_details?.reasoning_tokens;
    if (typeof reasoningTokens === "number" && Number.isFinite(reasoningTokens)) {
      this.times.reasoning_tokens = reasoningTokens;
    }
  }
}

/** OpenRouter's `reasoning` text, or `reasoning_details` entries. */
function hasReasoning(delta: Record<string, unknown>): boolean {
  if (typeof delta.reasoning === "string" && delta.reasoning.length > 0) return true;
  if (typeof delta.reasoning_content === "string" && delta.reasoning_content.length > 0) return true;
  return Array.isArray(delta.reasoning_details) && delta.reasoning_details.length > 0;
}
