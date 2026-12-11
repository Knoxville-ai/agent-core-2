import { AsyncLocalStorage } from "node:async_hooks";
import { performance } from "node:perf_hooks";

import { log } from "../log.js";
import type { ModelCallTiming } from "./usage-telemetry.js";

/**
 * Where the time goes in one chat turn, inside this container.
 *
 * A `TurnTimer` records named marks (ms since the request arrived) as
 * `handleSendMessage` reaches each stage, in order:
 *
 *   received → authorized → user_row_saved → assistant_row_saved → accepted
 *   (202 / SSE start) → lock_acquired → history_loaded → prompt_built →
 *   context_built → rules_loaded → model_request_sent → model_headers →
 *   first_delta → first_visible_token → stream_done → row_finalized → done
 *
 * and, through AsyncLocalStorage, every agent data API call the turn makes
 * (agent-data/client.ts reports each one): how many, how long, and how much of
 * that the console itself spent (its Server-Timing header) versus the network
 * and cold starts in between. The calls made before the model was called are
 * kept apart, since they are what delays the first token.
 *
 * At the end the turn logs one `turn timing` line and hands the record to the
 * console (`turn_timings.record`, console migration 0333), where the browser's
 * and the console's own marks for the same reply join it. Telemetry only:
 * nothing here can fail or slow a turn.
 */

/** One agent data operation's calls within a turn. */
export interface DataCallStats {
  count: number;
  total_ms: number;
  max_ms: number;
  /** Time the console reported spending (Server-Timing `total`), when it did. */
  server_ms: number;
}

export interface TurnTimingRecord {
  messageId: string;
  conversationId: string;
  startedAt: string;
  marks: Record<string, number>;
  detail: Record<string, unknown>;
}

export type TurnTimingSink = (record: TurnTimingRecord) => Promise<unknown>;

const turnContext = new AsyncLocalStorage<TurnTimer>();

/** The timer of the turn this code runs on behalf of, if any. */
export function currentTurnTimer(): TurnTimer | undefined {
  return turnContext.getStore();
}

/** Run `fn` with `timer` as the current turn's (data calls made inside are counted). */
export function runWithTurnTimer<T>(timer: TurnTimer, fn: () => Promise<T>): Promise<T> {
  return turnContext.run(timer, fn);
}

/** Report one agent data call to the current turn, if there is one. */
export function noteDataCall(op: string, ms: number, serverMs: number | null): void {
  currentTurnTimer()?.noteDataCall(op, ms, serverMs);
}

const round1 = (ms: number): number => Math.round(ms * 10) / 10;

export class TurnTimer {
  readonly startedAt = new Date();
  readonly marks: Record<string, number> = {};
  readonly detail: Record<string, unknown> = {};
  private readonly t0: number;
  private readonly dataCalls = new Map<string, DataCallStats>();
  private dataBeforeModel: { count: number; ms: number } | null = null;

  constructor(private readonly now: () => number = () => performance.now()) {
    this.t0 = now();
  }

  elapsed(): number {
    return round1(this.now() - this.t0);
  }

  /** Record `name` the first time it is reached; later calls keep the first. */
  mark(name: string): void {
    if (!(name in this.marks)) this.marks[name] = this.elapsed();
    if (name === "model_request_sent" && !this.dataBeforeModel) {
      const totals = this.dataTotals();
      this.dataBeforeModel = { count: totals.count, ms: totals.ms };
    }
  }

  has(name: string): boolean {
    return name in this.marks;
  }

  set(key: string, value: unknown): void {
    this.detail[key] = value;
  }

  noteDataCall(op: string, ms: number, serverMs: number | null): void {
    const s = this.dataCalls.get(op) ?? { count: 0, total_ms: 0, max_ms: 0, server_ms: 0 };
    s.count += 1;
    s.total_ms = round1(s.total_ms + ms);
    s.max_ms = round1(Math.max(s.max_ms, ms));
    if (serverMs !== null) s.server_ms = round1(s.server_ms + serverMs);
    this.dataCalls.set(op, s);
  }

  private dataTotals(): { count: number; ms: number; serverMs: number } {
    let count = 0;
    let ms = 0;
    let serverMs = 0;
    for (const s of this.dataCalls.values()) {
      count += s.count;
      ms += s.total_ms;
      serverMs += s.server_ms;
    }
    return { count, ms: round1(ms), serverMs: round1(serverMs) };
  }

  /** The record for the console, with the data-call and model-call summaries folded in. */
  toRecord(messageId: string, conversationId: string, modelCalls?: ModelCallTiming[]): TurnTimingRecord {
    const totals = this.dataTotals();
    const detail: Record<string, unknown> = {
      ...this.detail,
      data_calls: totals.count,
      data_ms: totals.ms,
      data_server_ms: totals.serverMs,
      data_calls_before_model: this.dataBeforeModel?.count ?? null,
      data_ms_before_model: this.dataBeforeModel?.ms ?? null,
      data_ops: Object.fromEntries(this.dataCalls),
    };
    if (modelCalls && modelCalls.length > 0) {
      // A long agentic loop is summarized, not listed in full. The prompt's
      // make-up is kept once, from the first call: later calls carry the same
      // system prompt and tools plus the turn's own tool results.
      const [first] = modelCalls;
      if (first?.composition) detail.prompt_composition = first.composition;
      detail.model_call_timings = modelCalls.slice(0, 20).map(({ composition: _c, ...call }) => call);
    }
    fitDetail(detail);
    return {
      messageId,
      conversationId,
      startedAt: this.startedAt.toISOString(),
      marks: { ...this.marks },
      detail,
    };
  }
}

/** The console refuses a detail over 16,000 characters (turn_timings.record);
 *  stay under it with room to spare. */
export const MAX_DETAIL_CHARS = 15_000;

/**
 * Trim a turn's detail until it fits: later model calls first (the first few
 * say the most), then the prompt's smaller sections and tools. A record that
 * is too big would be refused whole.
 */
export function fitDetail(detail: Record<string, unknown>): void {
  const size = () => JSON.stringify(detail).length;
  const calls = detail.model_call_timings as unknown[] | undefined;
  while (size() > MAX_DETAIL_CHARS && calls && calls.length > 5) calls.pop();
  const composition = detail.prompt_composition as
    | { system?: { sections?: unknown[] }; tools?: { largest?: unknown[]; groups?: unknown[] } }
    | undefined;
  for (const list of [composition?.system?.sections, composition?.tools?.largest, composition?.tools?.groups]) {
    while (size() > MAX_DETAIL_CHARS && list && list.length > 3) list.pop();
  }
  if (size() > MAX_DETAIL_CHARS) delete detail.prompt_composition;
  while (size() > MAX_DETAIL_CHARS && calls && calls.length > 0) calls.pop();
}

/** ms between two marks, or null when either is missing. */
export function between(marks: Record<string, number>, from: string, to: string): number | null {
  const a = marks[from];
  const b = marks[to];
  return typeof a === "number" && typeof b === "number" ? round1(b - a) : null;
}

/** One log line per turn with the segments worth watching. */
export function logTurnTiming(record: TurnTimingRecord): void {
  const m = record.marks;
  const d = record.detail;
  log.info("turn timing", {
    conversation_id: record.conversationId,
    message_id: record.messageId,
    status: d.status ?? null,
    model: d.model ?? null,
    accept_ms: m.accepted ?? null,
    queue_ms: between(m, "accepted", "lock_acquired"),
    prep_ms: between(m, "lock_acquired", "model_request_sent"),
    model_to_first_token_ms: between(m, "model_request_sent", "first_visible_token"),
    first_token_ms: m.first_visible_token ?? null,
    total_ms: m.done ?? null,
    data_calls_before_model: d.data_calls_before_model ?? null,
    data_ms_before_model: d.data_ms_before_model ?? null,
    model_calls: d.model_calls ?? null,
    tool_calls_before_text: d.tool_calls_before_text ?? null,
  });
}

/** Log the turn and hand it to the sink without ever throwing or blocking. */
export function reportTurnTiming(record: TurnTimingRecord, sink: TurnTimingSink | undefined): void {
  try {
    logTurnTiming(record);
  } catch {
    /* telemetry only */
  }
  if (!sink) return;
  void Promise.resolve()
    .then(() => sink(record))
    .catch((err: unknown) => log.debug("turn timing not recorded", { err: String(err) }));
}
