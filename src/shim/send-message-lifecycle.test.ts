import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// openclaw's chat-completions stream, driven by the test one chunk at a time.
const gateway = vi.hoisted(() => ({
  calls: [] as Array<{ messages: Array<{ role: string; content: unknown }> }>,
  headers: [] as Array<Record<string, string>>,
  streams: [] as Array<ReadableStreamDefaultController<Uint8Array>>,
}));
vi.mock("./openclaw-gateway-fetch.js", () => ({
  fetchOpenclawStream: vi.fn(async (_url: string, init: RequestInit) => {
    gateway.calls.push(JSON.parse(String(init.body)));
    gateway.headers.push({ ...(init.headers as Record<string, string>) });
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        gateway.streams.push(controller);
      },
    });
    return new Response(body, {
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
    });
  }),
}));

import { CancelRegistry } from "./cancel-registry.js";
import { handleSendMessage, type MessagesDeps } from "./routes-messages.js";
import { ToolCallHub, type InsertToolCallRow } from "./tool-telemetry.js";
import { TurnLocks, type TurnEvent, type TurnPublisher } from "./turn-live.js";
import { renderTurnRules, TurnRules, type TurnRuleSet } from "./turn-rules.js";
import type { TurnTimingRecord } from "./turn-timing.js";
import type { AgentEnv } from "../env.js";
import type { Principal } from "./auth.js";
import type { Conversation, MessageRow, MessagingDB } from "./supabase-db.js";

const ORG = "bacon-company";
const AGENT = "560bd7e31e229d1d";
const person: Principal = { kind: "user", userId: "u1", email: null, role: null };
const enc = new TextEncoder();

function say(i: number, text: string): void {
  gateway.streams[i]!.enqueue(
    enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`),
  );
}
function fail(i: number, error: Record<string, unknown>): void {
  gateway.streams[i]!.enqueue(enc.encode(`data: ${JSON.stringify({ error })}\n\n`));
}
function usage(i: number): void {
  gateway.streams[i]!.enqueue(
    enc.encode(
      `data: ${JSON.stringify({ model: "openclaw/default", choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } })}\n\n`,
    ),
  );
}
function finish(i: number): void {
  gateway.streams[i]!.enqueue(enc.encode("data: [DONE]\n\n"));
  gateway.streams[i]!.close();
}

/** Wait until `pred` holds, yielding to the event loop between checks. */
async function until(pred: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`timed out waiting for ${what}`);
}

function conversation(): Conversation {
  return {
    id: "c1",
    org_id: ORG,
    agent_uid: AGENT,
    user_id: "u1",
    title: "Already named",
    archived_at: null,
    kind: "user_agent",
    drive_through_connection_id: null,
  };
}

/** The MessagingDB surface a text turn touches, in memory. */
function fakeDb() {
  const rows: MessageRow[] = [];
  const saves: Array<{ id: string; content: string }> = [];
  const usages = new Map<string, Record<string, unknown> | undefined>();
  const db = {
    async getConversation() {
      return conversation();
    },
    async userInOrg() {
      return true;
    },
    async insertMessage(o: { role: MessageRow["role"]; content?: string; status?: string }) {
      const id = `m${rows.length + 1}`;
      rows.push({
        id,
        role: o.role,
        content: o.content ?? "",
        status: o.status ?? "complete",
        system_generated: false,
        sender_kind: null,
        sender_id: null,
        created_at: new Date().toISOString(),
      });
      return id;
    },
    async updateMessage(
      id: string,
      o: { content?: string; status?: string; tokenUsage?: Record<string, unknown> },
    ) {
      const row = rows.find((r) => r.id === id)!;
      if ("tokenUsage" in o) usages.set(id, o.tokenUsage);
      if (o.content !== undefined) row.content = o.content;
      if (o.status !== undefined) row.status = o.status;
      return true;
    },
    async saveStreamingContent(id: string, content: string) {
      const row = rows.find((r) => r.id === id)!;
      if (row.status !== "streaming") return true;
      row.content = content;
      saves.push({ id, content });
      return true;
    },
    async listMessages() {
      return rows.map((r) => ({ ...r }));
    },
    async listAttachmentsForMessages() {
      return [];
    },
    async getRecentMemories() {
      return [];
    },
    async getCallerContext() {
      return [];
    },
  } as unknown as MessagingDB;
  return { db, rows, saves, usages };
}

function fakeReq(body: unknown, headers: Record<string, string> = {}): IncomingMessage {
  const req = new Readable({ read() {}, emitClose: false, autoDestroy: false });
  req.push(JSON.stringify(body));
  req.push(null);
  return Object.assign(req, { headers }) as unknown as IncomingMessage;
}

function fakeRes() {
  const emitter = new EventEmitter();
  const writes: string[] = [];
  let status = 0;
  let ended: string | undefined;
  const res = Object.assign(emitter, {
    writeHead: (s: number) => {
      status = s;
      return res;
    },
    write: (chunk: string) => {
      writes.push(chunk);
      return true;
    },
    end: (chunk?: string) => {
      ended = chunk;
    },
  }) as unknown as ServerResponse;
  const frames = () =>
    writes
      .filter((w) => w.startsWith("data: "))
      .map((w) => JSON.parse(w.slice("data: ".length)) as Record<string, unknown>);
  return {
    res,
    frames,
    status: () => status,
    body: () => (ended ? (JSON.parse(ended) as Record<string, unknown>) : null),
    disconnect: () => emitter.emit("close"),
  };
}

describe("handleSendMessage turn lifecycle", () => {
  let stateDir: string;
  let env: AgentEnv;
  let published: TurnEvent[];
  let cancels: CancelRegistry;
  let turns: TurnLocks;

  beforeEach(() => {
    gateway.calls.length = 0;
    gateway.headers.length = 0;
    gateway.streams.length = 0;
    published = [];
    cancels = new CancelRegistry();
    turns = new TurnLocks();
    stateDir = mkdtempSync(join(tmpdir(), "knox-turn-lifecycle-"));
    env = {
      AGENT_ORG: ORG,
      AGENT_UID: AGENT,
      LLM_PROVIDER: "openrouter",
      LLM_MODEL: "qwen/qwen3.7-plus",
      OPENCLAW_STATE_DIR: stateDir,
      OPENCLAW_GATEWAY_PORT: 18789,
      OPENCLAW_GATEWAY_TOKEN: "gateway-token-0123456789",
      AGENT_AUTO_TITLE: false,
    } as AgentEnv;
  });

  afterEach(() => {
    rmSync(stateDir, { recursive: true, force: true });
  });

  function deps(db: MessagingDB): MessagesDeps {
    const publisher: TurnPublisher = {
      async publish(_topic, events) {
        published.push(...events);
      },
    };
    return {
      env,
      db,
      cancels,
      memory: { checkpoint: async () => {} },
      delegatedCreds: { set: () => 0, clear: () => {} },
      usage: { begin: () => {}, drain: () => null },
      toolCalls: { begin: () => {}, end: () => ({ count: 0, errorCount: 0 }) },
      turns,
      publisher,
    } as unknown as MessagesDeps;
  }

  it("marks each stage of the turn, in order, and hands the record to the sink", async () => {
    const { db, rows } = fakeDb();
    const records: TurnTimingRecord[] = [];
    const turn = handleSendMessage("c1", person, fakeReq({ content: "hi" }), fakeRes().res, {
      ...deps(db),
      timings: async (record) => {
        records.push(record);
      },
    });
    await until(() => gateway.streams.length === 1, "gateway call");
    say(0, "Hello.");
    finish(0);
    await turn;
    await until(() => records.length === 1, "timing record");

    const [record] = records;
    const reply = rows.find((row) => row.role === "assistant")!;
    expect(record!.messageId).toBe(reply.id);
    expect(record!.conversationId).toBe("c1");
    const order = [
      "received",
      "authorized",
      "user_row_saved",
      "assistant_row_saved",
      "accepted",
      "lock_acquired",
      "history_loaded",
      "prompt_built",
      "context_built",
      "rules_loaded",
      "model_request_sent",
      "model_headers",
      "first_delta",
      "first_visible_token",
      "stream_done",
      "row_finalized",
      "done",
    ];
    expect(Object.keys(record!.marks).sort((a, b) => record!.marks[a]! - record!.marks[b]! || order.indexOf(a) - order.indexOf(b))).toEqual(order);
    expect(record!.detail).toMatchObject({
      status: "complete",
      model: "qwen/qwen3.7-plus",
      session_model: false,
      tool_calls_before_text: 0,
      history_messages: 1,
    });
  });

  it("prepares the turn's reads side by side, and marks the row streaming before calling the model", async () => {
    const { db, rows } = fakeDb();
    const events: string[] = [];
    const slow = <A extends unknown[], R>(name: string, fn: (...args: A) => Promise<R>) =>
      async (...args: A): Promise<R> => {
        events.push(`${name}:start`);
        await new Promise((r) => setTimeout(r, 15));
        const out = await fn(...args);
        events.push(`${name}:end`);
        return out;
      };
    const base = db as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    const update = base.updateMessage!.bind(db);
    base.updateMessage = async (...args: unknown[]) =>
      (args[1] as { status?: string }).status === "streaming"
        ? slow("streaming", update)(...args)
        : update(...args);
    base.listMessages = slow("history", base.listMessages!.bind(db));
    base.getRecentMemories = slow("memories", base.getRecentMemories!.bind(db));

    const turn = handleSendMessage("c1", person, fakeReq({ content: "hi" }), fakeRes().res, deps(db));
    await until(() => gateway.streams.length === 1, "gateway call");
    // The model is called only once the row says the reply is streaming.
    expect(rows.find((r) => r.role === "assistant")!.status).toBe("streaming");
    say(0, "Hi.");
    finish(0);
    await turn;

    // They overlapped: the history read began before the status update ended,
    // and the memories were asked for before the history read ended.
    expect(events.indexOf("history:start")).toBeLessThan(events.indexOf("streaming:end"));
    expect(events.indexOf("memories:start")).toBeLessThan(events.indexOf("history:end"));
  });

  it("keeps the turn running after the client disconnects", async () => {
    const { db, rows } = fakeDb();
    const r = fakeRes();
    const turn = handleSendMessage("c1", person, fakeReq({ content: "hi" }), r.res, deps(db));
    await until(() => gateway.streams.length === 1, "gateway call");
    say(0, "Hello ");
    await until(() => r.frames().some((f) => f.type === "token"), "first token");
    r.disconnect();
    say(0, "after you left.");
    finish(0);
    await turn;

    const reply = rows.find((row) => row.role === "assistant")!;
    expect(reply).toMatchObject({ status: "complete", content: "Hello after you left." });
    // Nothing was written to the socket after it closed.
    expect(r.frames().map((f) => f.type)).toEqual(["start", "token"]);
    expect(published.at(-1)).toMatchObject({ type: "done", status: "complete" });
  });

  it("places each tool call in the reply and starts the text after it on a new paragraph", async () => {
    const { db, rows } = fakeDb();
    const inserts: InsertToolCallRow[] = [];
    const toolCalls = new ToolCallHub({
      db: {
        insertToolCall: async (row) => {
          inserts.push(row);
          return `t${inserts.length}`;
        },
        updateToolCall: async () => true,
      },
      orgId: ORG,
      agentUid: AGENT,
      enabled: true,
    });
    const r = fakeRes();
    const turn = handleSendMessage("c1", person, fakeReq({ content: "hi" }), r.res, {
      ...deps(db),
      toolCalls,
    });
    await until(() => gateway.streams.length === 1, "gateway call");
    say(0, "Let me check.");
    await until(() => r.frames().some((f) => f.type === "token"), "first token");
    await toolCalls.recordStart({ sessionKey: "webchat:c1", toolName: "exec" });
    say(0, "Found 3.");
    finish(0);
    await turn;

    expect(inserts[0]).toMatchObject({ messageId: "m2", textOffset: "Let me check.".length });
    const reply = rows.find((row) => row.role === "assistant")!;
    expect(reply.content).toBe("Let me check.\n\nFound 3.");
    // Broadcast offsets stay in the row's coordinates, separator included.
    expect(published.filter((e) => e.type === "token").map((e) => (e as { delta: string }).delta).join("")).toBe(
      "Let me check.\n\nFound 3.",
    );
  });

  it("answers 202 with the ids under Prefer: respond-async and finishes the turn detached", async () => {
    const { db, rows } = fakeDb();
    const r = fakeRes();
    const turn = handleSendMessage(
      "c1",
      person,
      fakeReq({ content: "hi" }, { prefer: "respond-async" }),
      r.res,
      deps(db),
    );
    await until(() => r.status() === 202, "202");
    expect(r.body()).toEqual({ ok: true, user_message_id: "m1", assistant_message_id: "m2" });
    expect(r.frames()).toEqual([]);

    await until(() => gateway.streams.length === 1, "gateway call");
    say(0, "Done.");
    finish(0);
    await turn;
    expect(rows[1]).toMatchObject({ id: "m2", status: "complete", content: "Done." });
    expect(published.map((e) => e.type)).toEqual(["start", "token", "done"]);
    expect(published[1]).toEqual({ type: "token", message_id: "m2", offset: 0, delta: "Done." });
  });

  it("saves the reply into the row while it streams", async () => {
    const { db, saves } = fakeDb();
    const r = fakeRes();
    const turn = handleSendMessage("c1", person, fakeReq({ content: "hi" }), r.res, deps(db));
    await until(() => gateway.streams.length === 1, "gateway call");
    say(0, "Partial");
    await until(() => saves.length > 0, "a streaming save");
    expect(saves[0]).toEqual({ id: "m2", content: "Partial" });
    finish(0);
    await turn;
  }, 10_000);

  it("queues a second turn behind the first and builds it on the finished reply", async () => {
    const { db, rows } = fakeDb();
    const first = handleSendMessage("c1", person, fakeReq({ content: "one" }), fakeRes().res, deps(db));
    await until(() => gateway.streams.length === 1, "first gateway call");

    const r2 = fakeRes();
    const second = handleSendMessage("c1", person, fakeReq({ content: "two" }), r2.res, deps(db));
    // The queued turn hears its ids right away, its row sits `pending`, and it
    // has not called the model.
    await until(() => r2.frames().some((f) => f.type === "start"), "second start");
    expect(r2.frames()[0]).toMatchObject({ user_message_id: "m3", assistant_message_id: "m4" });
    expect(rows.find((row) => row.id === "m4")!.status).toBe("pending");
    expect(gateway.calls).toHaveLength(1);

    say(0, "First reply.");
    finish(0);
    await first;
    await until(() => gateway.streams.length === 2, "second gateway call");
    const prompt = gateway.calls[1]!.messages.map((m) => [m.role, m.content]);
    expect(prompt).toContainEqual(["assistant", "First reply."]);
    expect(prompt.at(-1)).toEqual(["user", "two"]);
    say(1, "Second reply.");
    finish(1);
    await second;
    expect(rows.find((row) => row.id === "m4")).toMatchObject({
      status: "complete",
      content: "Second reply.",
    });
  });

  it("an interrupt while queued finalizes the row without calling the model", async () => {
    const { db, rows } = fakeDb();
    const first = handleSendMessage("c1", person, fakeReq({ content: "one" }), fakeRes().res, deps(db));
    await until(() => gateway.streams.length === 1, "first gateway call");
    const r2 = fakeRes();
    const second = handleSendMessage("c1", person, fakeReq({ content: "two" }), r2.res, deps(db));
    await until(() => r2.frames().some((f) => f.type === "start"), "second start");
    expect(cancels.signal("m4")).toBe(true);

    finish(0);
    await first;
    await second;
    expect(gateway.calls).toHaveLength(1);
    expect(rows.find((row) => row.id === "m4")!.status).toBe("interrupted");
    expect(r2.frames().at(-1)).toMatchObject({ type: "done", status: "interrupted" });
  });

  it("saves a provider failure as an explained error, not a blank reply", async () => {
    const { db, rows } = fakeDb();
    const r = fakeRes();
    const turn = handleSendMessage("c1", person, fakeReq({ content: "hi" }), r.res, deps(db));
    await until(() => gateway.streams.length === 1, "gateway call");
    // What openclaw sends when the provider rejects the key: one error frame,
    // then [DONE] — no text, no usage.
    fail(0, { message: "Incorrect API key provided: sk-ab***yz.", type: "authentication_error" });
    finish(0);
    await turn;

    const reply = rows.find((row) => row.role === "assistant")!;
    expect(reply.status).toBe("error");
    expect(reply.content).toContain("rejected its API key");
    expect(reply.content).toContain("Incorrect API key provided");
    expect(reply.content).toContain("openrouter · qwen/qwen3.7-plus");
    expect(r.frames().at(-1)).toMatchObject({ type: "error" });
    expect(published.at(-1)).toMatchObject({ type: "done", status: "error" });
  });

  it("marks a turn that ends without any text as an error", async () => {
    const { db, rows } = fakeDb();
    const turn = handleSendMessage("c1", person, fakeReq({ content: "hi" }), fakeRes().res, deps(db));
    await until(() => gateway.streams.length === 1, "gateway call");
    finish(0);
    await turn;

    const reply = rows.find((row) => row.role === "assistant")!;
    expect(reply.status).toBe("error");
    expect(reply.content).toContain("finished without writing anything");
  });

  it("keeps partial text when the stream fails after it started replying", async () => {
    const { db, rows } = fakeDb();
    const turn = handleSendMessage("c1", person, fakeReq({ content: "hi" }), fakeRes().res, deps(db));
    await until(() => gateway.streams.length === 1, "gateway call");
    say(0, "Half an answer");
    fail(0, { message: "upstream provider overloaded", type: "api_error" });
    finish(0);
    await turn;

    expect(rows.find((row) => row.role === "assistant")).toMatchObject({
      status: "error",
      content: "Half an answer",
    });
  });

  it("leaves a failed turn's explanation out of the next prompt", async () => {
    const { db } = fakeDb();
    const first = handleSendMessage("c1", person, fakeReq({ content: "one" }), fakeRes().res, deps(db));
    await until(() => gateway.streams.length === 1, "first gateway call");
    fail(0, { message: "Incorrect API key provided", type: "authentication_error" });
    finish(0);
    await first;

    const second = handleSendMessage("c1", person, fakeReq({ content: "two" }), fakeRes().res, deps(db));
    await until(() => gateway.streams.length === 2, "second gateway call");
    const prompt = gateway.calls[1]!.messages.map((m) => [m.role, m.content]);
    expect(prompt.filter(([role]) => role === "assistant")).toEqual([]);
    expect(prompt.at(-1)).toEqual(["user", "two"]);
    say(1, "Back now.");
    finish(1);
    await second;
  });

  describe("the team's rules", () => {
    const CONV = "0f1e2d3c-4b5a-4697-8877-665544332211";
    const SET: TurnRuleSet = {
      version: 12,
      routineId: null,
      rules: [{ id: "r1", title: "Language", body: "Answer in French.", scope: "everywhere" }],
      cap: 50,
    };

    /** A db whose agent has a recent memory, so every turn has a dynamic context. */
    function dbWithMemory() {
      const fake = fakeDb();
      (fake.db as unknown as { getRecentMemories: () => Promise<unknown[]> }).getRecentMemories = async () => [
        { title: "Invoices", body: "Sam prefers PDF invoices.", kind: "fact" },
      ];
      return fake;
    }

    async function turn(d: MessagesDeps, content: string, i: number): Promise<Array<{ role: string; content: unknown }>> {
      const t = handleSendMessage(CONV, person, fakeReq({ content }), fakeRes().res, d);
      await until(() => gateway.streams.length === i + 1, `gateway call ${i}`);
      say(i, "Oui.");
      finish(i);
      await t;
      return gateway.calls[i]!.messages;
    }

    it("go first in every turn, ahead of the history and the dynamic context, with stable bytes", async () => {
      const { db } = dbWithMemory();
      const source = { rulesForTurn: vi.fn(async () => SET) };
      const d = { ...deps(db), rules: new TurnRules({ agentUid: AGENT, source }) };

      const first = await turn(d, "one", 0);
      const second = await turn(d, "two", 1);

      for (const messages of [first, second]) {
        expect(messages[0]).toEqual({ role: "system", content: renderTurnRules(SET) });
        expect(messages.filter((m) => String(m.content).startsWith("# RULES FROM YOUR TEAM"))).toHaveLength(1);
        // The volatile dynamic context stays at the end.
        expect(String(messages.at(-1)!.content)).toMatch(/^# DYNAMIC CONTEXT/);
      }
      // Same rule set → same leading bytes, turn after turn (prompt cache).
      expect(second[0]).toEqual(first[0]);
      expect(second.slice(0, first.length - 1)).toEqual(first.slice(0, -1));
      expect(source.rulesForTurn).toHaveBeenCalledWith(AGENT, {
        conversationId: CONV,
        taskId: null,
        knoxSession: `webchat:${CONV}`,
        routineId: null,
        record: true,
      });
    });

    it("stay first when the dynamic context is set to lead", async () => {
      env.AGENT_DYNAMIC_CONTEXT_POSITION = "lead";
      const { db } = dbWithMemory();
      const d = { ...deps(db), rules: new TurnRules({ agentUid: AGENT, source: { rulesForTurn: async () => SET } }) };

      const messages = await turn(d, "one", 0);

      expect(messages[0]).toEqual({ role: "system", content: renderTurnRules(SET) });
      expect(String(messages[1]!.content)).toMatch(/^# DYNAMIC CONTEXT/);
      expect(messages.at(-1)).toEqual({ role: "user", content: "one" });
    });

    it("the turn runs without them when no rule set could ever be loaded", async () => {
      const { db } = fakeDb();
      const failing = {
        rulesForTurn: async (): Promise<TurnRuleSet> => {
          throw new Error("unknown op: rules.for_turn");
        },
      };
      const d = { ...deps(db), rules: new TurnRules({ agentUid: AGENT, source: failing }) };

      const messages = await turn(d, "one", 0);

      expect(messages).toEqual([{ role: "user", content: "one" }]);
    });
  });
  describe("session model (console 0330)", () => {
    const opus = {
      id: "anthropic/claude-opus-4",
      provider: "openrouter",
      base_url: null,
      multimodal: null,
      file_input: null,
    };

    async function runTurn(principal: Principal, body: Record<string, unknown>) {
      const { db, rows, usages } = fakeDb();
      const r = fakeRes();
      const turn = handleSendMessage("c1", principal, fakeReq(body), r.res, deps(db));
      await until(() => gateway.streams.length === 1, "gateway call");
      say(0, "Done.");
      usage(0);
      finish(0);
      await turn;
      const reply = rows.find((row) => row.role === "assistant" && row.content === "Done.")!;
      return { headers: gateway.headers[0]!, tokenUsage: usages.get(reply.id) };
    }

    it("runs a person's turn on the session's model and prices it there", async () => {
      const { headers, tokenUsage } = await runTurn(person, { content: "hi", model: opus });
      expect(headers["x-openclaw-model"]).toBe("openrouter/anthropic/claude-opus-4");
      expect(tokenUsage).toMatchObject({
        provider: "openrouter",
        model: "anthropic/claude-opus-4",
        session_model: true,
      });
    });

    it("runs on the agent's own model when the body has none", async () => {
      const { headers, tokenUsage } = await runTurn(person, { content: "hi" });
      expect(headers["x-openclaw-model"]).toBeUndefined();
      expect(tokenUsage).toMatchObject({ model: "openclaw/default" });
      expect(tokenUsage).not.toHaveProperty("session_model");
    });

    it("ignores a model on another provider", async () => {
      const { headers } = await runTurn(person, { content: "hi", model: { ...opus, provider: "anthropic" } });
      expect(headers["x-openclaw-model"]).toBeUndefined();
    });

    it("ignores a model an agent caller sends", async () => {
      const caller: Principal = { kind: "agent", agentUid: "a2", targetUid: AGENT, orgId: ORG } as Principal;
      const { headers } = await runTurn(caller, { content: "hi", model: opus });
      expect(headers["x-openclaw-model"]).toBeUndefined();
    });
  });
});
