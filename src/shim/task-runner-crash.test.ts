import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

// openclaw's chat-completions endpoint. "finish" answers a whole run; "hang"
// keeps the stream open until the test kills it, as the gateway dying does.
const gateway = vi.hoisted(() => ({
  mode: "hang" as "hang" | "finish",
  open: [] as Array<ReadableStreamDefaultController<Uint8Array>>,
}));
vi.mock("./openclaw-gateway-fetch.js", () => ({
  fetchOpenclawStream: vi.fn(async () => {
    const enc = new TextEncoder();
    const frame = (o: unknown) => enc.encode(`data: ${JSON.stringify(o)}\n\n`);
    const mode = gateway.mode;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(frame({ choices: [{ delta: { content: "Checking the open POs.\n" } }] }));
        if (mode === "finish") {
          controller.enqueue(
            frame({ choices: [{ delta: { content: "===TASK RESULT===\nAll 12 POs reconciled." }, finish_reason: "stop" }] }),
          );
          controller.enqueue(enc.encode("data: [DONE]\n\n"));
          controller.close();
        } else {
          gateway.open.push(controller);
        }
      },
    });
    return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
  }),
}));

import { DelegatedCredentialStore } from "./delegated-credentials.js";
import { TaskJournal } from "./task-journal.js";
import { TaskRunner, type TaskSpec } from "./task-runner.js";
import type { AgentEnv } from "../env.js";
import type { MessagingDB } from "./supabase-db.js";
import type { MemoryCheckpoint } from "../provision/agent-memory.js";

const REASON =
  "The agent's runtime ran out of memory and restarted while this task was running, so the run was lost before it finished.";

interface Report {
  taskId: string;
  path: string;
  body: Record<string, unknown>;
}

/** The console's task callback API: records every report, answers like the real one. */
function fakeConsole() {
  const reports: Report[] = [];
  const cancelRequested = new Set<string>();
  const fetchImpl = vi.fn(async (url: string | URL, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    const taskId = path.split("/")[3]!;
    reports.push({ taskId, path, body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
    return new Response(
      JSON.stringify({ ok: true, status: "running", cancel_requested: cancelRequested.has(taskId) }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  });
  /** The terminal report each task made, by id. */
  const terminal = () =>
    Object.fromEntries(
      reports
        .filter((r) => typeof r.body.status === "string")
        .map((r) => [r.taskId, { status: r.body.status, error: r.body.error, summary: r.body.summary }]),
    );
  return { reports, cancelRequested, fetchImpl: fetchImpl as unknown as typeof fetch, terminal };
}

function spec(id: string): TaskSpec {
  return {
    taskId: id,
    instructions: `reconcile ${id}`,
    title: null,
    conversationId: null,
    callbackUrl: `https://console.test/api/tasks/${id}`,
    callbackToken: "tok",
    deadlineAt: null,
    delegated: false,
    sharesCredentials: false,
    model: null,
  };
}

function makeRunner(console_: ReturnType<typeof fakeConsole>, crashSettleMs = 50) {
  const journal = TaskJournal.forStateDir(mkdtempSync(join(tmpdir(), "knox-crash-")));
  const runner = new TaskRunner({
    env: {
      AGENT_UID: "0123456789abcdef",
      AGENT_ORG: "org-1",
      OPENCLAW_STATE_DIR: "/tmp/knox-crash",
      OPENCLAW_GATEWAY_PORT: 18789,
      OPENCLAW_GATEWAY_TOKEN: "token-token-token",
      LLM_PROVIDER: "openrouter",
      LLM_MODEL: "test/model",
      AGENT_MAX_CONCURRENT_TASKS: 1,
      AGENT_MAX_QUEUED_TASKS: 5,
      AGENT_TASK_HEARTBEAT_SECONDS: 30,
      AGENT_DELEGATED_TASK_MODE: "parallel",
    } as unknown as AgentEnv,
    db: {} as MessagingDB,
    memory: { checkpoint: async () => undefined } as unknown as MemoryCheckpoint,
    delegatedCreds: new DelegatedCredentialStore(),
    usage: { begin: () => {}, drain: () => null } as never,
    toolCalls: { begin: () => {}, end: () => ({ count: 0, errorCount: 0 }) } as never,
    journal,
    fetchImpl: console_.fetchImpl,
    crashSettleMs,
  });
  return { runner, journal };
}

async function until(check: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 500; i++) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 2));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** The gateway process dies: every open stream breaks, as undici reports it. */
function killGateway(): void {
  for (const c of gateway.open.splice(0)) c.error(new TypeError("terminated"));
}

afterEach(() => {
  killGateway();
  gateway.mode = "hang";
  vi.useRealTimers();
});

describe("tasks the gateway takes down with it", () => {
  it("fail at once, running and queued alike, with the reason rather than 'terminated'", async () => {
    const c = fakeConsole();
    const { runner, journal } = makeRunner(c);
    runner.accept(spec("run-a"));
    runner.accept(spec("queued-b")); // one lane: waits behind run-a
    expect(journal.size).toBe(2);
    await until(() => gateway.open.length === 1, "run-a's stream");

    const failing = runner.failInFlight(REASON);
    killGateway();
    expect(await failing).toBe(2);

    expect(c.terminal()).toEqual({
      "run-a": { status: "failed", error: REASON, summary: expect.anything() },
      "queued-b": { status: "failed", error: REASON, summary: null },
    });
    expect(journal.size).toBe(0);
    // Nothing more starts, and the route answers 503 rather than accept.
    expect(runner.accepting).toBe(false);
    expect(runner.accept(spec("late-c"))).toBe(false);
  });

  it("a run whose connection drops just before the exit is seen still reports why", async () => {
    const c = fakeConsole();
    const { runner } = makeRunner(c, 1_000);
    runner.accept(spec("run-a"));
    await until(() => gateway.open.length === 1, "run-a's stream");

    killGateway();
    await new Promise((r) => setTimeout(r, 20));
    await runner.failInFlight(REASON);

    expect(c.terminal()["run-a"]).toMatchObject({ status: "failed", error: REASON });
  });

  it("a dropped connection with no crash behind it reports its own error", async () => {
    const c = fakeConsole();
    const { runner, journal } = makeRunner(c, 20);
    runner.accept(spec("run-a"));
    await until(() => gateway.open.length === 1, "run-a's stream");

    killGateway();
    await until(() => "run-a" in c.terminal(), "run-a's report");

    expect(c.terminal()["run-a"]).toMatchObject({ status: "failed", error: "terminated" });
    expect(runner.accepting).toBe(true);
    await until(() => journal.size === 0, "the journal entry to clear");
  });

  it("a run that finished keeps its result, even if the gateway dies right after", async () => {
    const c = fakeConsole();
    gateway.mode = "finish";
    const { runner } = makeRunner(c);
    runner.accept(spec("run-a"));
    await until(() => "run-a" in c.terminal(), "run-a's report");
    expect(await runner.failInFlight(REASON)).toBe(0);

    expect(c.terminal()["run-a"]).toMatchObject({ status: "complete", summary: "All 12 POs reconciled." });
  });
});

describe("queued tasks", () => {
  it("heartbeat while they wait for a lane, and a cancel reaches them there", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const c = fakeConsole();
    const { runner } = makeRunner(c);
    runner.accept(spec("run-a"));
    runner.accept(spec("queued-b"));
    await until(() => gateway.open.length === 1, "run-a's stream");

    vi.advanceTimersByTime(30_000);
    await until(() => c.reports.some((r) => r.taskId === "queued-b"), "queued-b's heartbeat");
    expect(c.reports.find((r) => r.taskId === "queued-b")?.body).toEqual({});
    expect("queued-b" in c.terminal()).toBe(false);

    c.cancelRequested.add("queued-b");
    vi.advanceTimersByTime(30_000);
    await until(() => "queued-b" in c.terminal(), "queued-b's cancel");
    expect(c.terminal()["queued-b"]).toMatchObject({ status: "cancelled", error: "Cancelled before it started." });
    expect(runner.queuedCount).toBe(0);
  });
});
