import { describe, expect, it, vi } from "vitest";

// openclaw's chat-completions endpoint: records each request and answers with a
// finished reply.
const gateway = vi.hoisted(() => ({
  calls: [] as Array<{ messages: Array<{ role: string; content: unknown }> }>,
}));
vi.mock("./openclaw-gateway-fetch.js", () => ({
  fetchOpenclawStream: vi.fn(async (_url: string, init: RequestInit) => {
    gateway.calls.push(JSON.parse(String(init.body)));
    const enc = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: "Done." } }] })}\n\n`));
        controller.enqueue(enc.encode("data: [DONE]\n\n"));
        controller.close();
      },
    });
    return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
  }),
}));

import { DelegatedCredentialStore } from "./delegated-credentials.js";
import { TaskRunner, type TaskSpec } from "./task-runner.js";
import { renderTurnRules, TurnRules, type TurnRuleSet } from "./turn-rules.js";
import type { AgentEnv } from "../env.js";
import type { MessageRow, MessagingDB } from "./supabase-db.js";
import type { MemoryCheckpoint } from "../provision/agent-memory.js";

const AGENT = "0123456789abcdef";
const TASK = "5e4d3c2b-1a09-4f8e-9d7c-6b5a49382716";
const CONV = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d";
const ROUTINE = "c0ffee00-1111-4222-8333-444455556666";

const SET: TurnRuleSet = {
  version: 3,
  routineId: ROUTINE,
  rules: [
    { id: "r1", title: "", body: "Never email a customer on a weekend.", scope: "everywhere" },
    { id: "r2", title: "Vendors", body: "Skip vendors on hold.", scope: "routine" },
  ],
  cap: 50,
};

function spec(conversationId: string | null): TaskSpec {
  return {
    taskId: TASK,
    instructions: "Chase the overdue invoices.",
    title: null,
    conversationId,
    callbackUrl: `https://console.test/api/tasks/${TASK}`,
    callbackToken: "tok",
    deadlineAt: null,
    delegated: false,
    sharesCredentials: false,
    model: null,
  };
}

/** A conversation that already has one earlier exchange. */
function fakeDb(): MessagingDB {
  const rows: MessageRow[] = [
    { id: "h1", role: "user", content: "Earlier question", status: "complete", system_generated: false, sender_kind: null, sender_id: null, created_at: "2026-01-01T00:00:00Z" },
    { id: "h2", role: "assistant", content: "Earlier answer", status: "complete", system_generated: false, sender_kind: null, sender_id: null, created_at: "2026-01-01T00:00:01Z" },
  ];
  return {
    async insertMessage(o: { role: MessageRow["role"]; content?: string; status?: string }) {
      const id = `m${rows.length + 1}`;
      rows.push({ id, role: o.role, content: o.content ?? "", status: o.status ?? "complete", system_generated: false, sender_kind: null, sender_id: null, created_at: new Date().toISOString() });
      return id;
    },
    async listMessages() {
      return rows.filter((r) => r.status === "complete").map((r) => ({ ...r }));
    },
    async listAttachmentsForMessages() {
      return [];
    },
    async updateMessage() {
      return true;
    },
  } as unknown as MessagingDB;
}

async function runTurn(conversationId: string | null, rules: TurnRules | undefined) {
  gateway.calls.length = 0;
  const runner = new TaskRunner({
    env: {
      AGENT_UID: AGENT,
      AGENT_ORG: "org-1",
      OPENCLAW_STATE_DIR: "/tmp/knox-task-rules",
      OPENCLAW_GATEWAY_PORT: 18789,
      OPENCLAW_GATEWAY_TOKEN: "token-token-token",
      LLM_PROVIDER: "openrouter",
      LLM_MODEL: "test/model",
    } as unknown as AgentEnv,
    db: fakeDb(),
    memory: { checkpoint: async () => undefined } as unknown as MemoryCheckpoint,
    delegatedCreds: new DelegatedCredentialStore(),
    usage: { begin: () => {}, drain: () => null } as never,
    toolCalls: { begin: () => {}, end: () => ({ count: 0, errorCount: 0 }) } as never,
    ...(rules ? { rules } : {}),
  });
  const result = await (
    runner as unknown as {
      runTurn: (t: unknown, key: string, reporter: unknown) => Promise<{ text: string; error: string | null }>;
    }
  ).runTurn({ spec: spec(conversationId), abort: new AbortController() }, `task:${TASK}`, {
    progress: async () => {},
  });
  expect(result.error).toBeNull();
  return gateway.calls[0]!.messages;
}

describe("task and routine turns carry the team's rules", () => {
  it("first, ahead of the history, asked for with the task, conversation and session", async () => {
    const source = { rulesForTurn: vi.fn(async () => SET) };
    const messages = await runTurn(CONV, new TurnRules({ agentUid: AGENT, source }));

    expect(messages[0]).toEqual({ role: "system", content: renderTurnRules(SET) });
    expect(String(messages[0]!.content)).toContain("- **Vendors**: Skip vendors on hold. _(applies to this routine)_");
    expect(messages[1]).toEqual({ role: "user", content: "Earlier question" });
    expect(String(messages.at(-1)!.content)).toContain("Chase the overdue invoices.");
    // The routine is the console's to resolve from the task.
    expect(source.rulesForTurn).toHaveBeenCalledWith(AGENT, {
      conversationId: CONV,
      taskId: TASK,
      knoxSession: `task:${TASK}`,
      routineId: null,
      record: true,
    });
  });

  it("first in a task that has no conversation too", async () => {
    const messages = await runTurn(null, new TurnRules({ agentUid: AGENT, source: { rulesForTurn: async () => SET } }));
    expect(messages.map((m) => m.role)).toEqual(["system", "user"]);
    expect(messages[0]!.content).toBe(renderTurnRules(SET));
  });

  it("no section without a rules service, or when none could ever be loaded", async () => {
    expect((await runTurn(null, undefined)).map((m) => m.role)).toEqual(["user"]);
    const failing = new TurnRules({
      agentUid: AGENT,
      source: {
        rulesForTurn: async () => {
          throw new Error("PGRST202");
        },
      },
    });
    expect((await runTurn(null, failing)).map((m) => m.role)).toEqual(["user"]);
  });
});
