import { createClient, type SupabaseClient } from "@supabase/supabase-js";

import { log } from "../log.js";
import type { AgentEnv } from "../env.js";
import { agentDataClientFromEnv } from "../agent-data/client.js";
import { ScopedMessaging } from "../agent-data/messaging.js";
import type { TurnTimingRecord } from "./turn-timing.js";
import { turnRead } from "./turn-reads.js";
import type {
  InsertToolCallRow,
  ToolCallDB,
  UpdateToolCallRow,
} from "./tool-telemetry.js";
import {
  DEFAULT_RULES_CAP,
  parseTurnRuleSet,
  type TurnRuleSet,
  type TurnRulesRequest,
} from "./turn-rules.js";

/**
 * Storage bucket the console uploads chat attachments into (see
 * knoxville-ai-console migration 0009_messages.sql). Distinct from the
 * `agent-data` bucket used for agent config/memory blobs.
 */
const CHAT_ATTACHMENTS_BUCKET = "chat-attachments";

/**
 * Thin Supabase client for the messaging layer.
 *
 * Two backends, chosen at boot (agent-data/client.ts resolveDataAccess):
 *   - the console's agent data API, scoped on the server to this agent's own
 *     conversations (ScopedMessaging, agent-data/messaging.ts), whenever the
 *     console provides it;
 *   - otherwise the service-role key, which bypasses RLS.
 * Either way every method assumes the caller has already validated the bearer
 * JWT and run an org-membership / agent-connection check.
 *
 * Port of app/messaging/supabase_db.py from the original (Python)
 * agent-core. Only the methods the shim actually uses are ported here;
 * keep the names aligned so future ports can copy more in if needed.
 */

export interface Conversation {
  id: string;
  org_id: string;
  agent_uid: string;
  user_id: string | null;
  title: string | null;
  archived_at: string | null;
  kind: string | null;
  /** Set when a cross-org drive-thru binding authorized this call (console
   *  migration 0046). Non-null is what permits an agent principal from another
   *  org to reach this conversation (see crossOrgAgentAllowed). */
  drive_through_connection_id: string | null;
  /** Set when a delegation connection (agent_connections) authorized this call.
   *  Such a connection crosses orgs only when the caller is in the platform's
   *  own org, and non-null permits that caller too (see crossOrgAgentAllowed).
   *  Absent on rows read before this column was selected. */
  delegation_connection_id?: string | null;
}

export interface MessageRow {
  id: string;
  role: "user" | "assistant" | "system" | "tool";
  content: string;
  status: string;
  system_generated: boolean;
  sender_kind: string | null;
  sender_id: string | null;
  created_at: string;
}

export interface AttachmentRow {
  id: string;
  message_id: string;
  storage_path: string;
  mime_type: string;
  size_bytes: number;
  width: number | null;
  height: number | null;
  original_name: string | null;
}

export interface InsertMessageOptions {
  conversationId: string;
  role: "user" | "assistant" | "system" | "tool";
  content?: string;
  status?: string;
  parentMessageId?: string | null;
  systemGenerated?: boolean;
  senderKind?: string;
  senderId?: string | null;
}

export interface UpdateMessageOptions {
  content?: string;
  status?: string;
  completedAt?: string;
  tokenUsage?: Record<string, unknown>;
}

export interface InsertAttachmentRow {
  message_id: string;
  conversation_id: string;
  storage_path: string;
  mime_type: string;
  size_bytes: number;
  original_name?: string;
  width?: number;
  height?: number;
}

/**
 * Something this agent knows about a calling agent or org. Since console 0322
 * it is a memory whose subject is the caller (`agent:<uid>` / `org:<id>`):
 * `key` is its title, `note` its text, and it carries where it was learned
 * (`origin_kind` / `origin_trust`). Before 0322 it is an
 * `agent_caller_preferences` row (0037), without subject or origin.
 */
export interface CallerPreferenceRow {
  note: string;
  key: string | null;
  relationship?: string | null;
  tags: string[] | null;
  salience: number | null;
  pinned: boolean | null;
  last_interaction_at: string | null;
  subject?: string | null;
  subject_label?: string | null;
  /** The kind of session it was learned in (member, routine, phone, agent, ...). */
  origin_kind?: string | null;
  origin_trust?: string | null;
}

/** A durable learned memory row, from `agent_memories` (console migration
 *  0036). Only the fields the per-turn recent-memory injection needs. */
export interface AgentMemoryRow {
  title: string | null;
  body: string;
  /** `fact` or `event` (console 0322; older rows may carry the old kind names). */
  kind: string | null;
  tags: string[] | null;
  /** Who or what it is about (`customer:acme`, `org:<id>`, ...), from 0322. */
  subject?: string | null;
  subject_label?: string | null;
}

/**
 * PostgREST `or` filter for memories the prompt may carry: no provenance
 * recorded (saved before console 0266, or a lesson), saved from a trusted
 * session, or confirmed by a person (decide_lesson stamps `decided_at`).
 */
export const TRUSTED_MEMORY_FILTER =
  "origin_trust.is.null,origin_trust.eq.trusted,decided_at.not.is.null";

/**
 * The tag on the event memory the console saves when a task or routine run
 * finishes (0322, outcome-memory.ts). The recent list leaves those to recall,
 * like the console's own `memories.recent`: a busy routine would otherwise
 * fill the list by itself.
 */
export const OUTCOME_MEMORY_TAG = "outcome";

/** True for the error a pre-0266 database gives for the `origin_trust` filter. */
export function isMissingProvenanceColumn(error: { code?: string; message?: string }): boolean {
  return isMissingColumn(error, /origin_trust/);
}

/** True for the error a pre-0322 database gives for a memory's `subject` columns. */
export function isMissingSubjectColumn(error: { code?: string; message?: string }): boolean {
  return isMissingColumn(error, /subject/);
}

function isMissingColumn(error: { code?: string; message?: string }, column: RegExp): boolean {
  return (
    (error.code === "42703" || error.code === "PGRST204" || /column/i.test(error.message ?? "")) &&
    column.test(error.message ?? "")
  );
}

/** True for "no such function" from PostgREST (PGRST202) or Postgres (42883). */
export function isMissingFunction(error: { code?: string; message?: string }): boolean {
  return (
    error.code === "PGRST202" ||
    error.code === "42883" ||
    /could not find the function/i.test(error.message ?? "")
  );
}

/** What the agent knows about a caller lives in memory, by subject (console 0322). */
const CALLER_MEMORY_COLUMNS =
  "id,title,body,tags,subject,subject_label,origin_kind,origin_trust,salience,pinned,expires_at,updated_at";

interface CallerMemoryRow {
  id: string;
  title: string | null;
  body: string;
  tags: string[] | null;
  subject: string;
  subject_label: string | null;
  origin_kind: string | null;
  origin_trust: string | null;
  salience: number | null;
  pinned: boolean | null;
  expires_at: string | null;
  updated_at: string | null;
}

/** The subjects a caller's memories are filed under: its agent first, then its org. */
function callerSubjects(q: CallerContextQuery): string[] {
  return [
    q.callerAgentUid ? `agent:${q.callerAgentUid}` : null,
    q.callerOrgId ? `org:${q.callerOrgId}` : null,
  ].filter((s): s is string => Boolean(s));
}

/**
 * Caller memories as caller-context rows, the way the console's
 * `caller_preferences.list` op builds them: unexpired only, the caller agent's
 * own before its org's (each in relevance order), one per title (or text).
 */
function callerRowsFromMemories(rows: CallerMemoryRow[], subjects: string[], limit: number): CallerPreferenceRow[] {
  const now = Date.now();
  const live = rows
    .filter((r) => !r.expires_at || Date.parse(r.expires_at) > now)
    .sort((a, b) => subjects.indexOf(a.subject) - subjects.indexOf(b.subject));
  const seen = new Set<string>();
  const out: CallerPreferenceRow[] = [];
  for (const r of live) {
    const id = (r.title ?? r.body).toLowerCase();
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({
      key: r.title,
      note: r.body,
      tags: r.tags ?? [],
      subject: r.subject,
      subject_label: r.subject_label,
      origin_kind: r.origin_kind,
      origin_trust: r.origin_trust,
      salience: r.salience,
      pinned: r.pinned,
      last_interaction_at: r.updated_at,
    });
  }
  return out.slice(0, limit);
}

export interface CallerContextQuery {
  targetAgentUid: string;
  callerAgentUid?: string | null;
  callerOrgId?: string | null;
  limit?: number;
}

export class MessagingDB implements ToolCallDB {
  private readonly legacy: SupabaseClient | null;
  private readonly scoped: ScopedMessaging | null;
  /** False once an insert showed `agent_tool_calls.text_offset` is missing. */
  private toolCallTextOffset = true;

  // `client` / `scoped` are injectable purely for tests (the query builder is
  // otherwise a live network call); production always constructs from env.
  /** This agent, for the rows it writes itself (turn_timings). */
  private readonly agentOrg: string;
  private readonly agentUid: string;

  constructor(env: AgentEnv, client?: SupabaseClient, scoped?: ScopedMessaging) {
    this.agentOrg = env.AGENT_ORG;
    this.agentUid = env.AGENT_UID;
    const api = client || scoped ? null : agentDataClientFromEnv(env);
    this.scoped = scoped ?? (api ? new ScopedMessaging(api) : null);
    this.legacy =
      client ??
      (this.scoped
        ? null
        : createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
            auth: { persistSession: false, autoRefreshToken: false },
          }));
  }

  private get client(): SupabaseClient {
    if (!this.legacy) throw new Error("MessagingDB: no database client on the scoped path");
    return this.legacy;
  }

  /** Whether `userId` is a member of `orgId`. Shared within a turn being
   *  prepared (turn-reads.ts): authorization and the session policy both ask. */
  userInOrg(userId: string, orgId: string): Promise<boolean> {
    return turnRead(`member:${orgId}:${userId}`, () => this.readUserInOrg(userId, orgId));
  }

  private async readUserInOrg(userId: string, orgId: string): Promise<boolean> {
    if (this.scoped) return this.scoped.userInOrg(userId, orgId);
    const { data, error } = await this.client
      .from("org_members")
      .select("user_id")
      .eq("user_id", userId)
      .eq("org_id", orgId)
      .limit(1);
    if (error) {
      log.warn("userInOrg query failed", { err: error.message });
      return false;
    }
    return (data?.length ?? 0) > 0;
  }

  /** A conversation row. Shared within a turn being prepared (turn-reads.ts). */
  getConversation(conversationId: string): Promise<Conversation | null> {
    return turnRead(`conversation:${conversationId}`, () => this.readConversation(conversationId));
  }

  private async readConversation(conversationId: string): Promise<Conversation | null> {
    if (this.scoped) return this.scoped.getConversation(conversationId);
    const { data, error } = await this.client
      .from("conversations")
      .select(
        "id,org_id,agent_uid,user_id,title,archived_at,kind,drive_through_connection_id,delegation_connection_id",
      )
      .eq("id", conversationId)
      .limit(1)
      .maybeSingle();
    if (error) {
      log.warn("getConversation query failed", { err: error.message });
      return null;
    }
    return (data as Conversation | null) ?? null;
  }

  /**
   * Title a conversation only while it has no title, so an automatic name never
   * overwrites one a person gave it — even one saved a moment ago. The check is
   * in the UPDATE itself, not a read beforehand, so a rename that lands mid-call
   * still wins. Returns whether the title was written.
   */
  async setConversationTitleIfUnset(conversationId: string, title: string): Promise<boolean> {
    if (this.scoped) return this.scoped.setConversationTitleIfUnset(conversationId, title);
    const { data, error } = await this.client
      .from("conversations")
      .update({ title })
      .eq("id", conversationId)
      .is("title", null)
      .select("id");
    if (error) {
      log.warn("setConversationTitleIfUnset failed", { err: error.message });
      return false;
    }
    return (data?.length ?? 0) > 0;
  }

  async listMessages(conversationId: string, limit = 500): Promise<MessageRow[]> {
    if (this.scoped) return this.scoped.listMessages(conversationId, limit);
    // Take the NEWEST `limit` messages, then restore chronological order for the
    // model. This used to be `created_at ASC LIMIT 500`, which returns the
    // OLDEST 500 — so once a conversation passed 500 rows it silently dropped
    // its recent tail, INCLUDING the just-inserted current turn (the caller
    // reloads history expecting that row to be present). Fetch descending +
    // reverse so the window is anchored to "now", not to the conversation's
    // ancient past.
    //
    // Secondary order on `id` makes the window deterministic when several rows
    // share a `created_at` (millisecond ties are common on a fast turn): without
    // it, ASC and DESC could disagree on which rows fall inside the limit and in
    // what order, which would also perturb the prompt prefix cache breakpoint.
    const { data, error } = await this.client
      .from("messages")
      .select(
        "id,role,content,status,system_generated,sender_kind,sender_id,created_at",
      )
      .eq("conversation_id", conversationId)
      .order("created_at", { ascending: false })
      .order("id", { ascending: false })
      .limit(limit);
    if (error) {
      log.warn("listMessages query failed", { err: error.message });
      return [];
    }
    // DESC → [newest … oldest]; reverse back to chronological [oldest … newest].
    return ((data ?? []) as MessageRow[]).reverse();
  }

  /**
   * Read what THIS agent knows about a caller (an agent and/or its org): its
   * memories whose subject is the caller (console 0322) — `agent:<uid>` before
   * `org:<id>` — that are active, unsuperseded and unexpired, most relevant
   * first, one per title. Each keeps where it was learned (origin_kind /
   * origin_trust), which the dynamic context shows beside it.
   *
   * If that query fails (a database before 0322 has no `subject` column), the
   * caller's `agent_caller_preferences` rows are read instead, as before.
   * Fail-open: [] when neither can be read, so a turn never breaks because
   * caller memory isn't available.
   */
  async getCallerContext(q: CallerContextQuery): Promise<CallerPreferenceRow[]> {
    if (this.scoped) return this.scoped.getCallerContext(q);
    const limit = q.limit ?? 8;
    const subjects = callerSubjects(q);
    if (subjects.length === 0) return [];
    try {
      const { data, error } = await this.client
        .from("agent_memories")
        .select(CALLER_MEMORY_COLUMNS)
        .eq("agent_uid", q.targetAgentUid)
        .eq("status", "active")
        .is("superseded_by", null)
        .in("subject", subjects)
        .order("pinned", { ascending: false })
        .order("salience", { ascending: false })
        .order("updated_at", { ascending: false })
        .limit(limit * 3);
      if (!error) return callerRowsFromMemories((data ?? []) as CallerMemoryRow[], subjects, limit);
      log.info("caller memories unavailable; reading agent_caller_preferences", { err: error.message });
    } catch (err) {
      log.warn("getCallerContext threw", { err: String(err) });
      return [];
    }
    return this.legacyCallerPreferences(q, limit);
  }

  /**
   * The caller's rows in `agent_caller_preferences` (console 0037), for a
   * database before 0322. Agent-specific rows and org-level rows (where
   * `caller_agent_uid is null`) are both returned and merged, most-relevant
   * first. All identifiers go through parameterized `.eq()`/`.is()` filters (no
   * PostgREST filter-string interpolation). Fail-open: `[]` on any error.
   */
  private async legacyCallerPreferences(q: CallerContextQuery, limit: number): Promise<CallerPreferenceRow[]> {
    const sel =
      "note,key,relationship,tags,salience,pinned,last_interaction_at";
    const rows: CallerPreferenceRow[] = [];
    try {
      if (q.callerAgentUid) {
        const { data, error } = await this.client
          .from("agent_caller_preferences")
          .select(sel)
          .eq("target_agent_uid", q.targetAgentUid)
          .eq("caller_agent_uid", q.callerAgentUid)
          .order("pinned", { ascending: false })
          .order("salience", { ascending: false })
          .order("last_interaction_at", { ascending: false })
          .limit(limit);
        if (error) {
          log.warn("getCallerContext (agent) failed", { err: error.message });
          return [];
        }
        rows.push(...((data ?? []) as CallerPreferenceRow[]));
      }
      if (q.callerOrgId) {
        const { data, error } = await this.client
          .from("agent_caller_preferences")
          .select(sel)
          .eq("target_agent_uid", q.targetAgentUid)
          .eq("caller_org_id", q.callerOrgId)
          .is("caller_agent_uid", null)
          .order("pinned", { ascending: false })
          .order("salience", { ascending: false })
          .limit(limit);
        if (!error) rows.push(...((data ?? []) as CallerPreferenceRow[]));
      }
    } catch (err) {
      log.warn("getCallerContext threw", { err: String(err) });
      return [];
    }
    // De-dupe by (key ?? note); keep first (most-relevant) occurrence.
    const seen = new Set<string>();
    const deduped: CallerPreferenceRow[] = [];
    for (const r of rows) {
      const id = r.key ?? r.note;
      if (seen.has(id)) continue;
      seen.add(id);
      deduped.push(r);
    }
    return deduped.slice(0, limit);
  }

  /**
   * The agent's most recently written durable memories, for the per-turn
   * recent-memory section of the dynamic context — the live view of what the
   * agent saved lately. Not conversation-scoped: recency is keyed on the agent,
   * newest first. Fail-open like getCallerContext (an error yields no
   * memories, never a broken turn).
   *
   * Only memories in force AND of trusted origin are returned:
   *   - `status = 'active'` (console 0125/0130).
   *   - provenance (console 0266, SEC-027; 0322): a memory saved from a session
   *     the console did not judge trusted (`origin_trust` untrusted / unknown)
   *     never rides along in a prompt unless a person confirmed it
   *     (`decided_at`); the agent reaches it through `recall`, labelled with
   *     its source. Rows from before 0266 have no provenance (null) and pass.
   * Each row carries its subject (console 0322) when the database has one.
   * A database that predates 0322 has no `subject` columns, and one that
   * predates 0266 no `origin_trust`; the query is then retried without them —
   * such a database holds no rows they would filter or label. (Remove the
   * retries once every console database is past 0322.)
   */
  async getRecentMemories(
    agentUid: string,
    limit = 5,
  ): Promise<AgentMemoryRow[]> {
    if (this.scoped) return this.scoped.getRecentMemories(agentUid, limit);
    // The same rows as the console's `memories.recent`: twice the limit is
    // fetched so expired memories can be dropped here and still fill the list.
    const query = (withProvenance: boolean, withSubject: boolean) => {
      const columns: string = withSubject
        ? "title,body,kind,tags,subject,subject_label,expires_at"
        : "title,body,kind,tags,expires_at";
      let q = this.client
        .from("agent_memories")
        .select(columns)
        .eq("agent_uid", agentUid)
        .is("superseded_by", null)
        .eq("status", "active");
      if (withProvenance) q = q.or(TRUSTED_MEMORY_FILTER);
      return q
        .not("tags", "cs", `{${OUTCOME_MEMORY_TAG}}`)
        .order("created_at", { ascending: false })
        .limit(limit * 2);
    };
    try {
      let withProvenance = true;
      let withSubject = true;
      for (;;) {
        const { data, error } = await query(withProvenance, withSubject);
        if (!error) {
          const now = Date.now();
          return ((data ?? []) as unknown as Array<AgentMemoryRow & { expires_at?: string | null }>)
            .filter((m) => !m.expires_at || Date.parse(m.expires_at) > now)
            .slice(0, limit);
        }
        if (withSubject && isMissingSubjectColumn(error)) {
          withSubject = false;
        } else if (withProvenance && isMissingProvenanceColumn(error)) {
          withProvenance = false;
        } else {
          log.warn("getRecentMemories failed", { err: error.message });
          return [];
        }
      }
    } catch (err) {
      log.warn("getRecentMemories threw", { err: String(err) });
      return [];
    }
  }

  /**
   * The team's rules for one turn (console 0321, see turn-rules.ts):
   * `rules_for_turn`, which also records which rule-set version the session
   * ran with. Unlike the other methods this THROWS when the set can't be read,
   * so TurnRules can fall back to the last good one.
   *
   * A database before 0321 has no `rules_for_turn`. The turn then gets the
   * lessons in force there, as rule-set version 0: active, unsuperseded
   * instruction memories with no scope tags that a person decided on or wrote
   * (`source = 'operator'`) — what check_lessons served for every item, which
   * 0321 moves into agent_rules. Tag-scoped lessons stay with check_rules.
   */
  async rulesForTurn(agentUid: string, req: TurnRulesRequest): Promise<TurnRuleSet> {
    if (this.scoped) return this.scoped.rulesForTurn(req);
    const { data, error } = await this.client.rpc("rules_for_turn", {
      p_agent_uid: agentUid,
      p_conversation_id: req.conversationId ?? null,
      p_task_id: req.taskId ?? null,
      p_knox_session: req.knoxSession ?? null,
      p_routine_id: req.routineId ?? null,
      p_record: req.record ?? true,
    });
    if (!error) {
      return parseTurnRuleSet(data ?? { version: 0, routine_id: null, rules: [], cap: DEFAULT_RULES_CAP });
    }
    if (isMissingFunction(error)) return this.legacyLessonRules(agentUid);
    throw new Error(`rules_for_turn: ${error.message}`);
  }

  private async legacyLessonRules(agentUid: string): Promise<TurnRuleSet> {
    const { data, error } = await this.client
      .from("agent_memories")
      .select("id,title,body")
      .eq("agent_uid", agentUid)
      .eq("kind", "instruction")
      .eq("status", "active")
      .is("superseded_by", null)
      .eq("tags", "{}")
      .or("decided_at.not.is.null,source.eq.operator")
      // Oldest first, ties broken on id, so the rendered set is byte-stable.
      .order("created_at", { ascending: true })
      .order("id", { ascending: true })
      .limit(2 * DEFAULT_RULES_CAP);
    if (error) throw new Error(`confirmed lessons: ${error.message}`);
    const rows = (data ?? []) as Array<{ id: string; title: string | null; body: string | null }>;
    return {
      version: 0,
      routineId: null,
      rules: rows
        .filter((r) => (r.body ?? "").trim())
        .map((r) => ({ id: r.id, title: r.title ?? "", body: r.body ?? "", scope: "everywhere" as const })),
      cap: DEFAULT_RULES_CAP,
    };
  }

  async insertMessage(opts: InsertMessageOptions): Promise<string | null> {
    if (this.scoped) return this.scoped.insertMessage(opts);
    const row: Record<string, unknown> = {
      conversation_id: opts.conversationId,
      role: opts.role,
      content: opts.content ?? "",
      status: opts.status ?? "complete",
      system_generated: opts.systemGenerated ?? false,
      sender_kind: opts.senderKind ?? "user",
    };
    if (opts.senderId) row.sender_id = opts.senderId;
    if (opts.parentMessageId) row.parent_message_id = opts.parentMessageId;
    const { data, error } = await this.client
      .from("messages")
      .insert(row)
      .select("id")
      .single();
    if (error) {
      log.error("insertMessage failed", { err: error.message });
      return null;
    }
    return (data as { id: string }).id;
  }

  async updateMessage(
    messageId: string,
    opts: UpdateMessageOptions,
  ): Promise<boolean> {
    if (this.scoped) return this.scoped.updateMessage(messageId, opts);
    const payload: Record<string, unknown> = {};
    if (opts.content !== undefined) payload.content = opts.content;
    if (opts.status !== undefined) payload.status = opts.status;
    if (opts.completedAt !== undefined) payload.completed_at = opts.completedAt;
    if (opts.tokenUsage !== undefined) payload.token_usage = opts.tokenUsage;
    if (Object.keys(payload).length === 0) return true;
    const { error } = await this.client
      .from("messages")
      .update(payload)
      .eq("id", messageId);
    if (error) {
      log.error("updateMessage failed", { err: error.message });
      return false;
    }
    return true;
  }

  /**
   * Save a still-streaming reply's text (turn-live.ts). Filtered on
   * `status = 'streaming'` so a save that lands after the row was finalized —
   * or interrupted — is a no-op rather than overwriting the final content.
   */
  async saveStreamingContent(messageId: string, content: string): Promise<boolean> {
    if (this.scoped) return this.scoped.saveStreamingContent(messageId, content);
    const { error } = await this.client
      .from("messages")
      .update({ content })
      .eq("id", messageId)
      .eq("status", "streaming");
    if (error) {
      log.warn("saveStreamingContent failed", { err: error.message });
      return false;
    }
    return true;
  }

  /**
   * Close out this agent's assistant rows still `streaming` (or queued as
   * `pending`) from a previous process. A turn lives in this process only; when
   * the container restarts mid-turn nothing else will ever finish its row, and
   * every client would show it as "still replying" forever. Called once at
   * boot, before the shim accepts requests, so no live turn of this process can
   * match. The row keeps whatever text was saved while it streamed. Returns how
   * many rows were closed (0 on error — this must never block boot).
   */
  async failOrphanedTurns(agentUid: string): Promise<number> {
    if (this.scoped) return this.scoped.failOrphanedTurns(agentUid);
    const { data, error } = await this.client
      .from("messages")
      .update({ status: "interrupted", completed_at: new Date().toISOString() })
      .eq("role", "assistant")
      .in("status", ["streaming", "pending"])
      .eq("sender_kind", "agent")
      .eq("sender_id", agentUid)
      .select("id");
    if (error) {
      log.warn("failOrphanedTurns failed", { err: error.message });
      return 0;
    }
    return (data ?? []).length;
  }

  /**
   * Have the platform fail the tasks a previous process of this container died
   * holding (see task-journal.ts), exactly as their own `failed` reports would
   * have. Only through the agent data API: failing a task is the console's job
   * (session, routine run, work claims, caller wake-up), which a direct row
   * update would skip, so on the database-key path this does nothing and the
   * platform's reaper fails them. Returns the ids failed, or null when the call
   * could not be made.
   */
  async failOrphanedTasks(taskIds: string[], reason: string): Promise<string[] | null> {
    if (taskIds.length === 0) return [];
    if (this.scoped) return this.scoped.failOrphanedTasks(taskIds, reason);
    log.warn("orphaned tasks left to the platform's reaper (no agent data API)", { tasks: taskIds.length });
    return null;
  }

  async insertAttachments(
    rows: InsertAttachmentRow[],
  ): Promise<AttachmentRow[]> {
    if (this.scoped) return this.scoped.insertAttachments(rows);
    if (rows.length === 0) return [];
    const { data, error } = await this.client
      .from("message_attachments")
      .insert(rows)
      .select(
        "id,message_id,storage_path,mime_type,size_bytes,width,height,original_name",
      );
    if (error) {
      log.error("insertAttachments failed", { err: error.message });
      return [];
    }
    return (data ?? []) as AttachmentRow[];
  }

  /**
   * Download a chat attachment's raw bytes from the `chat-attachments`
   * bucket and return them base64-encoded, ready to splice into an OpenAI
   * `image_url` data URL. `storagePath` is the bucket-relative key stored on
   * the message_attachments row (e.g.
   * `orgs/{org}/conversations/{conv}/{rand}.png`).
   *
   * Returns null on any failure (missing object, transport error) so the
   * caller can degrade gracefully to text-only rather than failing the turn.
   */
  async downloadAttachmentBase64(storagePath: string): Promise<string | null> {
    if (this.scoped) return this.scoped.downloadAttachmentBase64(storagePath);
    const { data, error } = await this.client.storage
      .from(CHAT_ATTACHMENTS_BUCKET)
      .download(storagePath);
    if (error || !data) {
      log.warn("attachment download failed", {
        storage_path: storagePath,
        error: error?.message,
      });
      return null;
    }
    try {
      const buf = Buffer.from(await data.arrayBuffer());
      return buf.toString("base64");
    } catch (err) {
      log.warn("attachment decode failed", {
        storage_path: storagePath,
        err: String(err),
      });
      return null;
    }
  }

  async listAttachmentsForMessages(
    messageIds: string[],
  ): Promise<AttachmentRow[]> {
    if (this.scoped) return this.scoped.listAttachmentsForMessages(messageIds);
    if (messageIds.length === 0) return [];
    const { data, error } = await this.client
      .from("message_attachments")
      .select(
        "id,message_id,storage_path,mime_type,size_bytes,width,height,original_name",
      )
      .in("message_id", messageIds);
    if (error) {
      log.warn("listAttachmentsForMessages query failed", { err: error.message });
      return [];
    }
    return (data ?? []) as AttachmentRow[];
  }

  /**
   * Insert one row into `agent_tool_calls` (console migration 0120), the audit +
   * billing ledger for tool use. Written directly by the shim (service role) as
   * the `knox-tool-telemetry` plugin reports each call over loopback — the same
   * direct-write path the shim uses for `messages`. The console renders these
   * rows live in the session over Supabase realtime.
   *
   * `args_preview` is already redacted + size-bounded by the plugin before it
   * reaches the shim; it is stored verbatim as JSONB. Returns the new row id, or
   * null on failure (logged, never thrown — telemetry must not break a turn).
   */
  async insertToolCall(row: InsertToolCallRow): Promise<string | null> {
    if (this.scoped) return this.scoped.insertToolCall(row);
    const insert: Record<string, unknown> = {
      org_id: row.orgId,
      agent_uid: row.agentUid,
      seq: row.seq,
      tool_name: row.toolName,
      status: "called",
    };
    if (row.conversationId) insert.conversation_id = row.conversationId;
    if (row.messageId) insert.message_id = row.messageId;
    if (row.taskId) insert.task_id = row.taskId;
    if (row.server) insert.server = row.server;
    if (row.toolCallId) insert.tool_call_id = row.toolCallId;
    if (row.argsPreview !== undefined && row.argsPreview !== null) {
      insert.args_preview = row.argsPreview;
    }
    if (typeof row.textOffset === "number" && this.toolCallTextOffset) {
      insert.text_offset = row.textOffset;
    }
    let { data, error } = await this.client
      .from("agent_tool_calls")
      .insert(insert)
      .select("id")
      .single();
    // A database without the column (console migration 0306 not applied yet):
    // keep the call, drop the offset, and stop sending it for this process.
    if (error && "text_offset" in insert && /text_offset/.test(error.message)) {
      this.toolCallTextOffset = false;
      delete insert.text_offset;
      ({ data, error } = await this.client
        .from("agent_tool_calls")
        .insert(insert)
        .select("id")
        .single());
    }
    if (error) {
      log.warn("insertToolCall failed", { err: error.message });
      return null;
    }
    return (data as { id: string }).id;
  }

  /** False once the database showed it has no `turn_timings` table (console 0333). */
  private turnTimingsSupported = true;

  /**
   * The vessel's latency marks for one turn into `turn_timings` (console
   * migration 0333). Writes only the vessel's columns; the console and the
   * browser fill theirs. Never throws.
   */
  async recordTurnTiming(record: TurnTimingRecord): Promise<void> {
    if (this.scoped) return this.scoped.recordTurnTiming(record);
    if (!this.turnTimingsSupported) return;
    const { error } = await this.client.from("turn_timings").upsert(
      {
        message_id: record.messageId,
        conversation_id: record.conversationId,
        org_id: this.agentOrg,
        agent_uid: this.agentUid,
        vessel_started_at: record.startedAt,
        vessel_marks: record.marks,
        vessel_detail: record.detail,
      },
      { onConflict: "message_id" },
    );
    if (!error) return;
    if (/turn_timings/.test(error.message) && /does not exist|schema cache/.test(error.message)) {
      this.turnTimingsSupported = false;
      log.info("database has no turn_timings table yet; not sending turn timings");
      return;
    }
    log.debug("turn timing not recorded", { err: error.message });
  }

  /** Enrich a tool-call row with its outcome (status / error / duration) once the
   *  `after_tool_call` hook reports it. Best-effort. */
  async updateToolCall(id: string, patch: UpdateToolCallRow): Promise<boolean> {
    if (this.scoped) return this.scoped.updateToolCall(id, patch);
    const payload: Record<string, unknown> = {};
    if (patch.status !== undefined) payload.status = patch.status;
    if (patch.error !== undefined) payload.error = patch.error;
    if (patch.durationMs !== undefined) payload.duration_ms = patch.durationMs;
    if (patch.completedAt !== undefined) payload.completed_at = patch.completedAt;
    if (Object.keys(payload).length === 0) return true;
    const { error } = await this.client
      .from("agent_tool_calls")
      .update(payload)
      .eq("id", id);
    if (error) {
      log.warn("updateToolCall failed", { err: error.message });
      return false;
    }
    return true;
  }
}
