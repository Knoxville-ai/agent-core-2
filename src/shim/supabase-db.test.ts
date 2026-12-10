import { describe, expect, it } from "vitest";

import { MessagingDB } from "./supabase-db.js";
import type { AgentEnv } from "../env.js";
import type { MessageRow } from "./supabase-db.js";

/**
 * Minimal fake of the PostgREST query builder for the ONE shape listMessages
 * uses: from().select().eq().order().order().limit() → { data, error }.
 *
 * It applies the recorded orders + limit to a seeded row set so the test
 * verifies the ACTUAL windowing (newest N, chronological), not just that some
 * order() calls were made.
 */
function fakeClient(rows: MessageRow[]) {
  const calls: { orders: Array<{ col: string; ascending: boolean }>; limit?: number } = {
    orders: [],
  };
  const builder: Record<string, unknown> = {
    select: () => builder,
    eq: () => builder,
    order: (col: string, opts: { ascending: boolean }) => {
      calls.orders.push({ col, ascending: opts.ascending });
      return builder;
    },
    limit: (n: number) => {
      calls.limit = n;
      // Apply the recorded sort (col by col, in call order) then the limit,
      // mirroring PostgREST semantics closely enough to exercise the fix.
      const sorted = [...rows].sort((a, b) => {
        for (const { col, ascending } of calls.orders) {
          const av = String((a as unknown as Record<string, unknown>)[col]);
          const bv = String((b as unknown as Record<string, unknown>)[col]);
          if (av !== bv) return (av < bv ? -1 : 1) * (ascending ? 1 : -1);
        }
        return 0;
      });
      return Promise.resolve({ data: sorted.slice(0, n), error: null });
    },
  };
  const client = { from: () => builder } as unknown;
  return { client, calls };
}

const env = { SUPABASE_URL: "http://x", SUPABASE_SERVICE_ROLE_KEY: "k" } as AgentEnv;

function msg(id: string, createdAt: string): MessageRow {
  return {
    id,
    role: "user",
    content: id,
    status: "complete",
    system_generated: false,
    sender_kind: "user",
    sender_id: "u",
    created_at: createdAt,
  };
}

describe("MessagingDB.listMessages windowing", () => {
  it("returns the NEWEST `limit` rows, in chronological order", async () => {
    // 6 messages, ask for 3. The bug returned the oldest 3 (m1,m2,m3); the fix
    // returns the newest 3 in chronological order (m4,m5,m6).
    const rows = [
      msg("m1", "2026-01-01T00:00:01Z"),
      msg("m2", "2026-01-01T00:00:02Z"),
      msg("m3", "2026-01-01T00:00:03Z"),
      msg("m4", "2026-01-01T00:00:04Z"),
      msg("m5", "2026-01-01T00:00:05Z"),
      msg("m6", "2026-01-01T00:00:06Z"),
    ];
    const { client } = fakeClient(rows);
    const db = new MessagingDB(env, client as never);
    const out = await db.listMessages("conv", 3);
    expect(out.map((r) => r.id)).toEqual(["m4", "m5", "m6"]);
  });

  it("includes the just-inserted newest row even past the limit", async () => {
    // The regression: the current turn (newest) must always be in the window.
    const rows = Array.from({ length: 10 }, (_, i) =>
      msg(`m${i}`, `2026-01-01T00:00:${String(i).padStart(2, "0")}Z`),
    );
    const current = msg("CURRENT", "2026-01-01T00:00:99Z");
    const { client } = fakeClient([...rows, current]);
    const db = new MessagingDB(env, client as never);
    const out = await db.listMessages("conv", 5);
    expect(out.at(-1)?.id).toBe("CURRENT");
    expect(out).toHaveLength(5);
  });

  it("breaks created_at ties deterministically on id", async () => {
    // All same created_at → the id secondary order decides the window + order.
    const rows = [
      msg("a", "2026-01-01T00:00:00Z"),
      msg("b", "2026-01-01T00:00:00Z"),
      msg("c", "2026-01-01T00:00:00Z"),
    ];
    const { client, calls } = fakeClient(rows);
    const db = new MessagingDB(env, client as never);
    const out = await db.listMessages("conv", 2);
    // Newest-2 by (created_at desc, id desc) = {c, b}; reversed to chronological.
    expect(out.map((r) => r.id)).toEqual(["b", "c"]);
    // And the query actually asked for both orders, descending.
    expect(calls.orders).toEqual([
      { col: "created_at", ascending: false },
      { col: "id", ascending: false },
    ]);
  });

  it("returns [] on a query error rather than throwing", async () => {
    const client = {
      from: () => ({
        select: () => ({
          eq: () => ({
            order: () => ({
              order: () => ({
                limit: () => Promise.resolve({ data: null, error: { message: "boom" } }),
              }),
            }),
          }),
        }),
      }),
    } as unknown;
    const db = new MessagingDB(env, client as never);
    expect(await db.listMessages("conv")).toEqual([]);
  });
});

describe("MessagingDB.setConversationTitleIfUnset", () => {
  /** Records the update chain; answers with `rows` (the rows the UPDATE matched). */
  function titleClient(result: { data: unknown; error: { message: string } | null }) {
    const calls: Array<[string, ...unknown[]]> = [];
    const builder: Record<string, unknown> = {
      update: (patch: unknown) => {
        calls.push(["update", patch]);
        return builder;
      },
      eq: (col: string, value: unknown) => {
        calls.push(["eq", col, value]);
        return builder;
      },
      is: (col: string, value: unknown) => {
        calls.push(["is", col, value]);
        return builder;
      },
      select: (cols: string) => {
        calls.push(["select", cols]);
        return Promise.resolve(result);
      },
    };
    const client = {
      from: (table: string) => {
        calls.push(["from", table]);
        return builder;
      },
    } as unknown;
    return { client, calls };
  }

  it("writes the title only where it is still null, in the UPDATE itself", async () => {
    const { client, calls } = titleClient({ data: [{ id: "c1" }], error: null });
    const db = new MessagingDB(env, client as never);
    expect(await db.setConversationTitleIfUnset("c1", "Reconcile June invoices")).toBe(true);
    expect(calls).toEqual([
      ["from", "conversations"],
      ["update", { title: "Reconcile June invoices" }],
      ["eq", "id", "c1"],
      ["is", "title", null],
      ["select", "id"],
    ]);
  });

  it("reports false when the conversation already had a title (nothing matched)", async () => {
    const { client } = titleClient({ data: [], error: null });
    const db = new MessagingDB(env, client as never);
    expect(await db.setConversationTitleIfUnset("c1", "X")).toBe(false);
  });

  it("reports false on a query error rather than throwing", async () => {
    const { client } = titleClient({ data: null, error: { message: "boom" } });
    const db = new MessagingDB(env, client as never);
    expect(await db.setConversationTitleIfUnset("c1", "X")).toBe(false);
  });
});

describe("MessagingDB.getRecentMemories (status + provenance)", () => {
  type Call = { method: string; args: unknown[] };
  /** Records every builder call per query; `results` answers each query in turn. */
  function memoryClient(results: Array<{ data: unknown; error: { code?: string; message: string } | null }>) {
    const queries: Call[][] = [];
    const client = {
      from: (table: string) => {
        const calls: Call[] = [{ method: "from", args: [table] }];
        queries.push(calls);
        const builder: Record<string, unknown> = {};
        for (const m of ["select", "eq", "is", "or", "not", "order"]) {
          builder[m] = (...args: unknown[]) => {
            calls.push({ method: m, args });
            return builder;
          };
        }
        builder.limit = (...args: unknown[]) => {
          calls.push({ method: "limit", args });
          return Promise.resolve(results.shift() ?? { data: [], error: null });
        };
        return builder;
      },
    };
    return { client, queries };
  }

  it("selects only active, non-superseded memories of trusted or confirmed origin", async () => {
    const rows = [{ title: "t", body: "b", kind: "fact", tags: [] }];
    const { client, queries } = memoryClient([{ data: rows, error: null }]);
    const out = await new MessagingDB(env, client as never).getRecentMemories("agent-1");
    expect(out).toEqual(rows);
    expect(queries).toHaveLength(1);
    const calls = queries[0]!;
    expect(calls).toContainEqual({ method: "eq", args: ["agent_uid", "agent-1"] });
    expect(calls).toContainEqual({ method: "eq", args: ["status", "active"] });
    expect(calls).toContainEqual({ method: "is", args: ["superseded_by", null] });
    const or = calls.find((c) => c.method === "or");
    expect(or?.args[0]).toBe("origin_trust.is.null,origin_trust.eq.trusted,decided_at.not.is.null");
    // Untrusted / unknown origins are not admitted by any branch of the filter.
    expect(String(or?.args[0])).not.toMatch(/untrusted|unknown/);
  });

  it("leaves finished work's outcome memories and expired memories to recall", async () => {
    const day = 86_400_000;
    const rows = [
      { title: "Gone", body: "expired", kind: "fact", tags: [], expires_at: new Date(Date.now() - day).toISOString() },
      { title: "A", body: "a", kind: "fact", tags: [], expires_at: null },
      { title: "B", body: "b", kind: "event", tags: [], expires_at: new Date(Date.now() + day).toISOString() },
      { title: "C", body: "c", kind: "fact", tags: [] },
    ];
    const { client, queries } = memoryClient([{ data: rows, error: null }]);
    const out = await new MessagingDB(env, client as never).getRecentMemories("agent-1", 2);
    expect(out.map((m) => m.title)).toEqual(["A", "B"]);
    const calls = queries[0]!;
    // The same exclusion as the console's memories.recent (0322).
    expect(calls).toContainEqual({ method: "not", args: ["tags", "cs", "{outcome}"] });
    // Twice the limit, so dropping expired rows still fills the list.
    expect(calls).toContainEqual({ method: "limit", args: [4] });
    expect(calls).toContainEqual({ method: "select", args: ["title,body,kind,tags,subject,subject_label,expires_at"] });
  });

  it("retries without the provenance filter on a database that predates the column", async () => {
    const rows = [{ title: null, body: "b", kind: null, tags: null }];
    const { client, queries } = memoryClient([
      { data: null, error: { code: "42703", message: "column agent_memories.origin_trust does not exist" } },
      { data: rows, error: null },
    ]);
    const out = await new MessagingDB(env, client as never).getRecentMemories("agent-1");
    expect(out).toEqual(rows);
    expect(queries).toHaveLength(2);
    expect(queries[1]!.some((c) => c.method === "or")).toBe(false);
    expect(queries[1]).toContainEqual({ method: "eq", args: ["status", "active"] });
  });

  it("returns nothing (no unfiltered retry) on any other error", async () => {
    const { client, queries } = memoryClient([{ data: null, error: { code: "57014", message: "statement timeout" } }]);
    expect(await new MessagingDB(env, client as never).getRecentMemories("agent-1")).toEqual([]);
    expect(queries).toHaveLength(1);
  });

  it("asks for each memory's subject, and goes without it on a database before 0322", async () => {
    const rows = [{ title: "Visit", body: "Met Dana on site.", kind: "event", tags: [] }];
    const { client, queries } = memoryClient([
      { data: null, error: { code: "42703", message: "column agent_memories.subject does not exist" } },
      { data: rows, error: null },
    ]);
    const out = await new MessagingDB(env, client as never).getRecentMemories("agent-1");
    expect(out).toEqual(rows);
    expect(queries).toHaveLength(2);
    expect(queries[0]).toContainEqual({
      method: "select",
      args: ["title,body,kind,tags,subject,subject_label,expires_at"],
    });
    expect(queries[1]).toContainEqual({ method: "select", args: ["title,body,kind,tags,expires_at"] });
    // Dropping the subject never drops the provenance filter.
    expect(queries[1]!.find((c) => c.method === "or")?.args[0]).toBe(
      "origin_trust.is.null,origin_trust.eq.trusted,decided_at.not.is.null",
    );
  });
});

type Recorded = { method: string; args: unknown[] };
type Answer = { data: unknown; error: { code?: string; message: string } | null };

/**
 * A PostgREST client that records every builder call per query (`from` or
 * `rpc`) and answers each query, in turn, from `results`.
 */
function recordingClient(results: Answer[]) {
  const queries: Recorded[][] = [];
  const next = () => Promise.resolve(results.shift() ?? { data: [], error: null });
  const client = {
    from: (table: string) => {
      const calls: Recorded[] = [{ method: "from", args: [table] }];
      queries.push(calls);
      const builder: Record<string, unknown> = {};
      for (const m of ["select", "eq", "is", "or", "in", "order"]) {
        builder[m] = (...args: unknown[]) => {
          calls.push({ method: m, args });
          return builder;
        };
      }
      builder.limit = (...args: unknown[]) => {
        calls.push({ method: "limit", args });
        return next();
      };
      return builder;
    },
    rpc: (fn: string, args: unknown) => {
      queries.push([{ method: "rpc", args: [fn, args] }]);
      return next();
    },
  };
  return { client, queries };
}

describe("MessagingDB.getCallerContext (memories about the caller, 0322)", () => {
  const future = new Date(Date.now() + 86_400_000).toISOString();
  const past = new Date(Date.now() - 86_400_000).toISOString();
  function memory(over: Record<string, unknown>) {
    return {
      id: "m",
      title: null,
      body: "b",
      tags: [],
      subject: "org:globex",
      subject_label: "Globex",
      origin_kind: "agent",
      origin_trust: "untrusted",
      salience: 40,
      pinned: false,
      expires_at: null,
      updated_at: "2026-11-01T00:00:00Z",
      ...over,
    };
  }

  it("reads the caller's memories by subject: the caller agent's before its org's, unexpired, one per title", async () => {
    const { client, queries } = recordingClient([
      {
        data: [
          memory({ id: "1", title: "Invoices", body: "Globex wants PDF invoices.", pinned: true }),
          memory({ id: "2", title: "Contact", body: "Ask for Dana.", subject: "agent:caller-1", subject_label: "Globex buyer", origin_kind: "member", origin_trust: "trusted" }),
          memory({ id: "3", title: "Old terms", body: "Net-60.", expires_at: past }),
          memory({ id: "4", title: "invoices", body: "A duplicate title.", subject: "org:globex" }),
          memory({ id: "5", title: null, body: "Ships from Ohio.", expires_at: future }),
        ],
        error: null,
      },
    ]);
    const out = await new MessagingDB(env, client as never).getCallerContext({
      targetAgentUid: "self",
      callerAgentUid: "caller-1",
      callerOrgId: "globex",
      limit: 8,
    });
    expect(out).toEqual([
      {
        key: "Contact",
        note: "Ask for Dana.",
        tags: [],
        subject: "agent:caller-1",
        subject_label: "Globex buyer",
        origin_kind: "member",
        origin_trust: "trusted",
        salience: 40,
        pinned: false,
        last_interaction_at: "2026-11-01T00:00:00Z",
      },
      expect.objectContaining({ key: "Invoices", note: "Globex wants PDF invoices.", origin_kind: "agent", pinned: true }),
      expect.objectContaining({ key: null, note: "Ships from Ohio." }),
    ]);
    expect(queries).toHaveLength(1);
    const calls = queries[0]!;
    expect(calls[0]).toEqual({ method: "from", args: ["agent_memories"] });
    expect(calls).toContainEqual({ method: "eq", args: ["agent_uid", "self"] });
    expect(calls).toContainEqual({ method: "eq", args: ["status", "active"] });
    expect(calls).toContainEqual({ method: "is", args: ["superseded_by", null] });
    expect(calls).toContainEqual({ method: "in", args: ["subject", ["agent:caller-1", "org:globex"]] });
    expect(calls.filter((c) => c.method === "order").map((c) => c.args[0])).toEqual(["pinned", "salience", "updated_at"]);
    expect(calls.at(-1)).toEqual({ method: "limit", args: [24] });
  });

  it("an org-only caller is looked up by its org", async () => {
    const { client, queries } = recordingClient([{ data: [], error: null }]);
    await new MessagingDB(env, client as never).getCallerContext({ targetAgentUid: "self", callerOrgId: "globex" });
    expect(queries[0]).toContainEqual({ method: "in", args: ["subject", ["org:globex"]] });
  });

  it("falls back to agent_caller_preferences on a database before 0322", async () => {
    const pref = { note: "Prefers email.", key: "Channel", relationship: null, tags: [], salience: 1, pinned: false, last_interaction_at: null };
    const { client, queries } = recordingClient([
      { data: null, error: { code: "42703", message: "column agent_memories.subject does not exist" } },
      { data: [pref], error: null },
      { data: [], error: null },
    ]);
    const out = await new MessagingDB(env, client as never).getCallerContext({
      targetAgentUid: "self",
      callerAgentUid: "caller-1",
      callerOrgId: "globex",
    });
    expect(out).toEqual([pref]);
    expect(queries.map((q) => q[0]!.args[0])).toEqual(["agent_memories", "agent_caller_preferences", "agent_caller_preferences"]);
    expect(queries[1]).toContainEqual({ method: "eq", args: ["caller_agent_uid", "caller-1"] });
    expect(queries[2]).toContainEqual({ method: "eq", args: ["caller_org_id", "globex"] });
  });

  it("asks nothing without a caller", async () => {
    const { client, queries } = recordingClient([]);
    expect(await new MessagingDB(env, client as never).getCallerContext({ targetAgentUid: "self" })).toEqual([]);
    expect(queries).toHaveLength(0);
  });
});

describe("MessagingDB.rulesForTurn (console 0321)", () => {
  const CONV = "11111111-2222-4333-8444-555555555555";

  it("calls rules_for_turn with the turn's session and reads its rule set", async () => {
    const { client, queries } = recordingClient([
      {
        data: {
          version: 12,
          routine_id: null,
          rules: [{ id: "r1", title: "Invoices", body: "Send invoices as PDF.", scope: "everywhere" }],
          cap: 50,
        },
        error: null,
      },
    ]);
    const out = await new MessagingDB(env, client as never).rulesForTurn("self", {
      conversationId: CONV,
      knoxSession: `webchat:${CONV}`,
    });
    expect(out).toEqual({
      version: 12,
      routineId: null,
      rules: [{ id: "r1", title: "Invoices", body: "Send invoices as PDF.", scope: "everywhere" }],
      cap: 50,
    });
    expect(queries[0]).toEqual([
      {
        method: "rpc",
        args: [
          "rules_for_turn",
          {
            p_agent_uid: "self",
            p_conversation_id: CONV,
            p_task_id: null,
            p_knox_session: `webchat:${CONV}`,
            p_routine_id: null,
            p_record: true,
          },
        ],
      },
    ]);
  });

  it("an empty answer is rule-set version 0", async () => {
    const { client } = recordingClient([{ data: null, error: null }]);
    expect(await new MessagingDB(env, client as never).rulesForTurn("self", {})).toEqual({
      version: 0,
      routineId: null,
      rules: [],
      cap: 50,
    });
  });

  it("before 0321 (no such function), serves the confirmed lessons as version 0", async () => {
    const { client, queries } = recordingClient([
      { data: null, error: { code: "PGRST202", message: "Could not find the function public.rules_for_turn" } },
      {
        data: [
          { id: "l1", title: "Invoices", body: "Send invoices as PDF." },
          { id: "l2", title: null, body: "  " },
          { id: "l3", title: null, body: "Copy Dana on refunds." },
        ],
        error: null,
      },
    ]);
    const out = await new MessagingDB(env, client as never).rulesForTurn("self", { conversationId: CONV });
    expect(out).toEqual({
      version: 0,
      routineId: null,
      rules: [
        { id: "l1", title: "Invoices", body: "Send invoices as PDF.", scope: "everywhere" },
        { id: "l3", title: "", body: "Copy Dana on refunds.", scope: "everywhere" },
      ],
      cap: 50,
    });
    const calls = queries[1]!;
    expect(calls[0]).toEqual({ method: "from", args: ["agent_memories"] });
    expect(calls).toContainEqual({ method: "eq", args: ["agent_uid", "self"] });
    expect(calls).toContainEqual({ method: "eq", args: ["kind", "instruction"] });
    expect(calls).toContainEqual({ method: "eq", args: ["status", "active"] });
    expect(calls).toContainEqual({ method: "is", args: ["superseded_by", null] });
    expect(calls).toContainEqual({ method: "eq", args: ["tags", "{}"] });
    expect(calls).toContainEqual({ method: "or", args: ["decided_at.not.is.null,source.eq.operator"] });
    expect(calls.filter((c) => c.method === "order")).toEqual([
      { method: "order", args: ["created_at", { ascending: true }] },
      { method: "order", args: ["id", { ascending: true }] },
    ]);
  });

  it("the Postgres flavour of a missing function (42883) falls back too", async () => {
    const { client, queries } = recordingClient([
      { data: null, error: { code: "42883", message: "function rules_for_turn(text) does not exist" } },
      { data: [], error: null },
    ]);
    expect((await new MessagingDB(env, client as never).rulesForTurn("self", {})).version).toBe(0);
    expect(queries).toHaveLength(2);
  });

  it("throws on any other failure, so the caller reuses its last good set", async () => {
    const timeout = recordingClient([{ data: null, error: { code: "57014", message: "statement timeout" } }]);
    await expect(new MessagingDB(env, timeout.client as never).rulesForTurn("self", {})).rejects.toThrow(
      /statement timeout/,
    );
    expect(timeout.queries).toHaveLength(1);
    const legacyDown = recordingClient([
      { data: null, error: { code: "PGRST202", message: "Could not find the function" } },
      { data: null, error: { message: "boom" } },
    ]);
    await expect(new MessagingDB(env, legacyDown.client as never).rulesForTurn("self", {})).rejects.toThrow(/boom/);
  });
});

describe("MessagingDB.insertToolCall text offset", () => {
  /** insert().select().single() → the queued results, recording each insert. */
  function insertClient(results: Array<{ data: unknown; error: { message: string } | null }>) {
    const inserts: Array<Record<string, unknown>> = [];
    const builder: Record<string, unknown> = {
      insert: (row: Record<string, unknown>) => {
        inserts.push({ ...row });
        return builder;
      },
      select: () => builder,
      single: () => Promise.resolve(results.shift()),
    };
    return { client: { from: () => builder } as unknown, inserts };
  }
  const row = {
    orgId: "o",
    agentUid: "a",
    conversationId: "c",
    messageId: "m",
    taskId: null,
    seq: 0,
    toolName: "exec",
    server: null,
    toolCallId: null,
    argsPreview: null,
    textOffset: 27,
  };

  it("writes the offset", async () => {
    const { client, inserts } = insertClient([{ data: { id: "t1" }, error: null }]);
    expect(await new MessagingDB(env, client as never).insertToolCall(row)).toBe("t1");
    expect(inserts[0]).toMatchObject({ message_id: "m", text_offset: 27 });
  });

  it("keeps the call on a database without the column, and stops sending it", async () => {
    const { client, inserts } = insertClient([
      { data: null, error: { message: "Could not find the 'text_offset' column of 'agent_tool_calls' in the schema cache" } },
      { data: { id: "t1" }, error: null },
      { data: { id: "t2" }, error: null },
    ]);
    const db = new MessagingDB(env, client as never);
    expect(await db.insertToolCall(row)).toBe("t1");
    expect(await db.insertToolCall(row)).toBe("t2");
    expect(inserts.map((r) => "text_offset" in r)).toEqual([true, false, false]);
  });

  it("does not retry on any other error", async () => {
    const { client, inserts } = insertClient([{ data: null, error: { message: "statement timeout" } }]);
    expect(await new MessagingDB(env, client as never).insertToolCall(row)).toBeNull();
    expect(inserts).toHaveLength(1);
  });
});
