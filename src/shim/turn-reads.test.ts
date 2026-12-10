import { describe, expect, it, vi } from "vitest";

import type { AgentEnv } from "../env.js";
import type { ScopedMessaging } from "../agent-data/messaging.js";
import { MessagingDB } from "./supabase-db.js";
import { TurnReads, runWithTurnReads, turnRead } from "./turn-reads.js";

describe("TurnReads", () => {
  it("asks once per key while open, and afresh once closed", async () => {
    const reads = new TurnReads();
    const read = vi.fn(async () => "row");
    await Promise.all([reads.memo("a", read), reads.memo("a", read)]);
    await reads.memo("a", read);
    expect(read).toHaveBeenCalledTimes(1);
    await reads.memo("b", read);
    expect(read).toHaveBeenCalledTimes(2);
    reads.close();
    await reads.memo("a", read);
    expect(read).toHaveBeenCalledTimes(3);
  });

  it("doesn't keep a failed read", async () => {
    const reads = new TurnReads();
    const read = vi.fn().mockRejectedValueOnce(new Error("blip")).mockResolvedValue("row");
    await expect(reads.memo("a", read)).rejects.toThrow("blip");
    await expect(reads.memo("a", read)).resolves.toBe("row");
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("shares nothing outside a turn, or between two turns", async () => {
    const read = vi.fn(async () => "row");
    await turnRead("a", read);
    await turnRead("a", read);
    expect(read).toHaveBeenCalledTimes(2);
    read.mockClear();
    await Promise.all([
      runWithTurnReads(new TurnReads(), () => turnRead("a", read)),
      runWithTurnReads(new TurnReads(), () => turnRead("a", read)),
    ]);
    expect(read).toHaveBeenCalledTimes(2);
  });
});

describe("MessagingDB within a turn being prepared", () => {
  const env = { AGENT_ORG: "org-1", AGENT_UID: "0123456789abcdef" } as AgentEnv;

  it("asks the platform for the conversation and the membership once each", async () => {
    const scoped = {
      getConversation: vi.fn(async (id: string) => ({ id, org_id: "org-1", agent_uid: "0123456789abcdef", user_id: "u1" })),
      userInOrg: vi.fn(async () => true),
    } as unknown as ScopedMessaging;
    const db = new MessagingDB(env, undefined, scoped);
    const reads = new TurnReads();
    await runWithTurnReads(reads, async () => {
      // Authorization, the caller note and the session policy each ask.
      await Promise.all([db.getConversation("c1"), db.userInOrg("u1", "org-1")]);
      await db.userInOrg("u1", "org-1");
      await Promise.all([db.getConversation("c1"), db.userInOrg("u1", "org-1")]);
      // A different person is a different question.
      await db.userInOrg("u2", "org-1");
      expect(scoped.getConversation).toHaveBeenCalledTimes(1);
      expect(scoped.userInOrg).toHaveBeenCalledTimes(2);
      // Once the model is called, reads go to the platform again.
      reads.close();
      await db.getConversation("c1");
      expect(scoped.getConversation).toHaveBeenCalledTimes(2);
    });
  });
});
